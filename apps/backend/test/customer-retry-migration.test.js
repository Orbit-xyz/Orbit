import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';

// #490: rearm_recurring_pull_cycle re-opens only a failed cycle, rate-limits
// customer retries per cycle and never touches a settled or in-flight cycle.
const dir = path.resolve(__dirname, '../migrations');
const section = (file, name) => {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    const [up, down] = source.split('-- migrate:down');
    return name === 'up' ? up.split('-- migrate:up')[1] : down;
};

const VAULT = 'a'.repeat(64);
const CYCLE = '2026-12-01T00:00:00.000Z';
const SUB = '00000000-0000-4000-8000-000000000003';

describe('rearm_recurring_pull_cycle (#490)', () => {
    let db;
    const rearm = async ({ hash = null, clear = false, interval = 900 } = {}) =>
        (await db.query('SELECT * FROM rearm_recurring_pull_cycle($1, $2, $3, $4, $5, $6)', [VAULT, CYCLE, SUB, hash, clear, interval])).rows[0];
    const execution = async () =>
        (await db.query('SELECT * FROM recurring_pull_executions WHERE vault_id = $1', [VAULT])).rows[0];
    const setExecution = (fields) => {
        const keys = Object.keys(fields);
        return db.query(
            `UPDATE recurring_pull_executions SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE vault_id = $${keys.length + 1}`,
            [...keys.map((k) => fields[k]), VAULT],
        );
    };

    beforeEach(async () => {
        db = new PGlite();
        await db.exec(`
            CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
            CREATE TABLE subscriptions (id UUID PRIMARY KEY, status VARCHAR(50), next_billing_date TIMESTAMPTZ,
                retry_count INTEGER, dunning_status VARCHAR(50), next_dunning_retry_at TIMESTAMPTZ, last_failure JSONB);
            INSERT INTO subscriptions (id, status) VALUES ('${SUB}', 'past_due');
        `);
        await db.exec(section('20261119223000_recurring_pull_executions.sql', 'up'));
        await db.exec(section('20261220000000_customer_payment_retry.sql', 'up'));
    });
    afterEach(async () => { await db.close(); });

    it('re-arms a failed cycle once, then rate-limits further requests', async () => {
        await db.query(`INSERT INTO recurring_pull_executions (vault_id, billing_cycle, subscription_id, state, attempt_count)
            VALUES ($1, $2, $3, 'failed', 4)`, [VAULT, CYCLE, SUB]);
        expect(await rearm()).toMatchObject({ outcome: 'rearmed' });
        expect(await execution()).toMatchObject({ state: 'retry', attempt_count: 0 });

        // The worker claims it, and it fails again.
        const claim = await db.query('SELECT * FROM claim_recurring_pull_cycle($1, $2, $3, $4, $5)',
            [VAULT, CYCLE, SUB, '00000000-0000-4000-8000-000000000004', 60]);
        expect(claim.rows[0]).toMatchObject({ claimed: true, attempt_count: 1 });
        await setExecution({ state: 'failed', lease_token: null });

        const limited = await rearm();
        expect(limited.outcome).toBe('rate_limited');
        expect(limited.retry_after_seconds).toBeGreaterThan(800);

        await setExecution({ customer_retry_requested_at: '2020-01-01T00:00:00Z' });
        expect((await rearm()).outcome).toBe('rearmed');
    });

    it('never re-arms a settled or in-flight cycle', async () => {
        await db.query(`INSERT INTO recurring_pull_executions (vault_id, billing_cycle, subscription_id, state)
            VALUES ($1, $2, $3, 'settled')`, [VAULT, CYCLE, SUB]);
        expect((await rearm()).outcome).toBe('conflict');
        await setExecution({ state: 'processing' });
        expect((await rearm()).outcome).toBe('conflict');
        expect((await execution()).state).toBe('processing');
    });

    it('keeps or clears the stored transaction hash only when it is the one inspected', async () => {
        await db.query(`INSERT INTO recurring_pull_executions (vault_id, billing_cycle, subscription_id, state, transaction_hash)
            VALUES ($1, $2, $3, 'failed', 'landed')`, [VAULT, CYCLE, SUB]);
        expect((await rearm({ hash: 'other' })).outcome).toBe('conflict');
        expect((await rearm({ hash: 'landed' })).outcome).toBe('rearmed');
        expect((await execution()).transaction_hash).toBe('landed');

        await setExecution({ state: 'failed', customer_retry_requested_at: '2020-01-01T00:00:00Z' });
        expect((await rearm({ hash: 'landed', clear: true })).outcome).toBe('rearmed');
        expect((await execution()).transaction_hash).toBeNull();
    });

    it('starts a cycle the worker never attempted', async () => {
        expect((await rearm()).outcome).toBe('rearmed');
        expect(await execution()).toMatchObject({ state: 'retry', attempt_count: 0 });
    });

    it('reverts cleanly', async () => {
        await db.exec(section('20261220000000_customer_payment_retry.sql', 'down'));
        const { rows } = await db.query(`SELECT column_name FROM information_schema.columns
            WHERE table_name = 'recurring_pull_executions' AND column_name = 'customer_retry_requested_at'`);
        expect(rows).toHaveLength(0);
    });
});
