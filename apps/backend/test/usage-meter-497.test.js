import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';

const require = createRequire(import.meta.url);
const { MemoryUsageBuffer, RedisUsageBuffer, rollupUsage, registerUsageRoutes, checkOccurredAt } = require('../usage-meter.js');
const { businessRegistry } = require('../health-metrics.js');

// commit_usage_window from schema.sql, called the way supabase.rpc would
const pgliteSupabase = (db) => ({
    rpc: async (name, p) => {
        if (name !== 'commit_usage_window') throw new Error(`unexpected rpc ${name}`);
        try {
            const { rows } = await db.query('SELECT commit_usage_window($1,$2,$3,$4,$5,$6,$7) AS ok', [
                p.p_window_key, p.p_merchant_id, p.p_subscription_id, p.p_metric, p.p_window_start, p.p_quantity, p.p_event_count,
            ]);
            return { data: rows[0].ok, error: null };
        } catch (error) {
            return { data: null, error };
        }
    },
});

let db;
let merchantId;
let subscriptionId;

beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
}, 60000);
afterAll(async () => db?.close());
beforeEach(async () => {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await db.exec(fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
    merchantId = (await db.query("INSERT INTO merchants (wallet_address,name) VALUES ('GMERCHANT','M') RETURNING id")).rows[0].id;
    const planId = (await db.query("INSERT INTO plans (merchant_id,name,usdc_amount,interval_seconds) VALUES ($1,'Metered',1,2592000) RETURNING id", [merchantId])).rows[0].id;
    subscriptionId = (await db.query("INSERT INTO subscriptions (plan_id,customer_wallet_address,next_billing_date) VALUES ($1,'GSUB',NOW()) RETURNING id", [planId])).rows[0].id;
}, 60000);

const total = async () => Number((await db.query('SELECT COALESCE(SUM(quantity),0)::text AS q FROM usage_rollups')).rows[0].q);
const event = (key, quantity, occurredAt) => ({
    merchantId, subscriptionId, metric: 'api_calls', quantity, idempotencyKey: key, occurredAt,
});

// The same scenarios against the in-memory buffer and, when available, real Redis
const buffers = [['memory', async () => ({ buffer: new MemoryUsageBuffer(), close: async () => {} })]];
if (process.env.REDIS_TEST_URL) {
    buffers.push(['redis', async () => {
        const { default: Redis } = await import('ioredis');
        const client = new Redis(process.env.REDIS_TEST_URL);
        const prefix = `orbit:usage:test:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
        const buffer = new RedisUsageBuffer(client, { prefix });
        return {
            buffer,
            client,
            close: async () => {
                const keys = await client.keys(`${prefix}*`);
                if (keys.length) await client.del(...keys);
                await client.quit();
            },
        };
    }]);
}

describe.each(buffers)('usage rollup with the %s buffer (#497)', (_name, open) => {
    let ctx;
    let supabase;
    beforeEach(async () => { ctx = await open(); supabase = pgliteSupabase(db); });
    afterEach(async () => ctx.close());

    it('saves events that arrive after their window was saved', async () => {
        const { buffer } = ctx;
        expect((await buffer.ingest(event('event-on-time', 10, '2026-10-18T10:01:00Z'))).accepted).toBe(true);
        expect(await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') })).toEqual({ scanned: 1, committed: 1, duplicates: 0 });

        expect((await buffer.ingest(event('event-late-1', 5, '2026-10-18T10:02:00Z'))).accepted).toBe(true);
        expect(await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:11:00Z') })).toEqual({ scanned: 1, committed: 1, duplicates: 0 });

        expect(await total()).toBe(15);
        expect(await buffer.closedWindows('2026-10-18T11:00:00Z')).toHaveLength(0);
    });

    it('counts the same event once', async () => {
        const { buffer } = ctx;
        await buffer.ingest(event('event-dup-1', 7, '2026-10-18T10:01:00Z'));
        expect((await buffer.ingest(event('event-dup-1', 7, '2026-10-18T10:01:00Z'))).accepted).toBe(false);
        await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') });
        // Resent after its window was saved: still a duplicate
        expect((await buffer.ingest(event('event-dup-1', 7, '2026-10-18T10:01:00Z'))).accepted).toBe(false);
        await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:11:00Z') });
        expect(await total()).toBe(7);
    });

    it('does not change the total after a crash between saving and removing a batch', async () => {
        const { buffer } = ctx;
        await buffer.ingest(event('event-crash-1', 9, '2026-10-18T10:01:00Z'));
        const acknowledge = buffer.acknowledge.bind(buffer);
        buffer.acknowledge = vi.fn().mockRejectedValueOnce(new Error('process stopped')).mockImplementation(acknowledge);

        await expect(rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') })).rejects.toThrow('process stopped');
        expect(await total()).toBe(9);

        // The next rollup replays the saved batch: recognised, removed, not added again
        expect(await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') })).toEqual({ scanned: 1, committed: 0, duplicates: 1 });
        expect(await total()).toBe(9);
        expect(await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') })).toEqual({ scanned: 0, committed: 0, duplicates: 0 });
    });

    it('keeps a claimed batch when saving fails and saves it on the next run', async () => {
        const { buffer } = ctx;
        await buffer.ingest(event('event-dbfail', 4, '2026-10-18T10:01:00Z'));
        const failing = { rpc: vi.fn().mockResolvedValueOnce({ data: null, error: new Error('db down') }) };
        await expect(rollupUsage({ buffer, supabase: failing, now: new Date('2026-10-18T10:06:00Z') })).rejects.toThrow('db down');
        expect(await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') })).toMatchObject({ committed: 1 });
        expect(await total()).toBe(4);
    });

    it('keeps an event that arrives while its window is being saved', async () => {
        const { buffer } = ctx;
        await buffer.ingest(event('event-race-1', 3, '2026-10-18T10:01:00Z'));
        // The late event lands between claiming the window and removing the batch
        const commit = supabase.rpc;
        supabase.rpc = async (...args) => {
            await buffer.ingest(event('event-race-2', 2, '2026-10-18T10:01:30Z'));
            supabase.rpc = commit;
            return commit(...args);
        };
        await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') });
        await rollupUsage({ buffer, supabase, now: new Date('2026-10-18T10:06:00Z') });
        expect(await total()).toBe(5);
    });
});

describe('usage event time limits and metrics (#497)', () => {
    const NOW = Date.parse('2026-10-18T12:00:00Z');
    const makeApp = (buffer) => {
        const app = express();
        app.use(express.json());
        const auth = (req, _res, next) => { req.merchant = { id: merchantId }; next(); };
        const supabase = {
            from: () => {
                const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { id: subscriptionId }, error: null }) };
                return q;
            },
        };
        registerUsageRoutes(app, { getSupabase: () => supabase, authenticateMerchant: auth, getBuffer: () => buffer, now: () => NOW });
        return app;
    };
    const metric = async (name, labels = {}) => {
        const values = (await businessRegistry.getSingleMetric(name).get()).values;
        const match = values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val));
        return match?.value ?? 0;
    };
    const post = (app, body) => request(app).post('/usage-records').send({
        subscription_id: subscriptionId, metric: 'api_calls', quantity: 1, idempotency_key: `key-${Math.random()}`, ...body,
    });

    it('rejects events that are too old or in the future with a 400', async () => {
        const app = makeApp(new MemoryUsageBuffer());
        const before = await metric('orbit_usage_events_rejected_total', { reason: 'too_old' });
        const old = await post(app, { occurred_at: new Date(NOW - 25 * 3600_000).toISOString() });
        expect(old.status).toBe(400);
        expect(old.body.code).toBe('too_old');
        expect(await metric('orbit_usage_events_rejected_total', { reason: 'too_old' })).toBe(before + 1);

        const future = await post(app, { occurred_at: new Date(NOW + 10 * 60_000).toISOString() });
        expect(future.status).toBe(400);
        expect(future.body.code).toBe('in_future');

        const garbage = await post(app, { occurred_at: 'yesterday-ish' });
        expect(garbage.status).toBe(400);
        expect(garbage.body.code).toBe('invalid_occurred_at');
    });

    it('accepts late events inside the limit and counts them', async () => {
        const app = makeApp(new MemoryUsageBuffer());
        const before = await metric('orbit_usage_events_late_total');
        const late = await post(app, { occurred_at: new Date(NOW - 3 * 3600_000).toISOString() });
        expect(late.status).toBe(202);
        expect(late.body).toMatchObject({ accepted: true, late: true });
        expect(await metric('orbit_usage_events_late_total')).toBe(before + 1);

        const onTime = await post(app, {});
        expect(onTime.body).toMatchObject({ accepted: true, late: false });
        const skewed = await post(app, { occurred_at: new Date(NOW + 60_000).toISOString() });
        expect(skewed.status).toBe(202);
    });

    it('checks the configured limits', () => {
        expect(checkOccurredAt('2026-10-18T11:00:00Z', { now: NOW, maxAgeMs: 30 * 60_000 })).toBe('too_old');
        expect(checkOccurredAt('2026-10-18T11:45:00Z', { now: NOW, maxAgeMs: 30 * 60_000 })).toBeNull();
    });
});
