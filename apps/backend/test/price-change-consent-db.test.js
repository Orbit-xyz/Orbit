// #500 against real PostgreSQL (PGlite): schema.sql, then the price change consent migration.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { migrateUp, migrateDown } from '../migrate.js';

const MIGRATION = '20261220000200_price_change_consent.sql';
const WALLETS = ['GA', 'GB', 'GC'].map((p) => p.padEnd(56, 'A'));

describe('agreed price per subscription (#500)', () => {
  let db;
  let dir;
  let merchantId;
  let planId;

  const overview = async () => (await db.query(
    "SELECT merchant_analytics_overview($1, NOW() - INTERVAL '30 days', NOW() + INTERVAL '1 day') AS o", [merchantId])).rows[0].o;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  }, 60000);
  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await db.exec(fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
    const merchant = await db.query("INSERT INTO merchants (wallet_address, name) VALUES ('GMERCHANT', 'M') RETURNING id");
    merchantId = merchant.rows[0].id;
    // 30.4375-day interval: MRR equals the per-interval amount
    const plan = await db.query(
      "INSERT INTO plans (merchant_id, name, usdc_amount, interval_seconds) VALUES ($1, 'Pro', 100, 2629800) RETURNING id", [merchantId]);
    planId = plan.rows[0].id;
    for (const wallet of WALLETS.slice(0, 2)) {
      await db.query(
        "INSERT INTO subscriptions (plan_id, customer_wallet_address, next_billing_date, status) VALUES ($1, $2, NOW(), 'active')",
        [planId, wallet]);
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-500-'));
    fs.copyFileSync(path.resolve(__dirname, '../migrations', MIGRATION), path.join(dir, MIGRATION));
    await migrateUp(db, { dir });
  }, 60000);

  it('backfills the price existing subscribers signed up at', async () => {
    const rows = (await db.query('SELECT agreed_usdc_amount FROM subscriptions')).rows;
    expect(rows.map((r) => Number(r.agreed_usdc_amount))).toEqual([100, 100]);
  });

  it('computes MRR from what subscribers agreed to pay, not the plan\'s current price', async () => {
    expect((await overview()).mrr_usdc_units).toBe('200');

    // The plan price rises; one customer approves on-chain, the other does not
    await db.query('UPDATE plans SET usdc_amount = 150 WHERE id = $1', [planId]);
    await db.query('UPDATE subscriptions SET agreed_usdc_amount = 150 WHERE customer_wallet_address = $1', [WALLETS[0]]);
    await db.query(
      "INSERT INTO subscriptions (plan_id, customer_wallet_address, next_billing_date, status, agreed_usdc_amount) VALUES ($1, $2, NOW(), 'active', 150)",
      [planId, WALLETS[2]]);

    expect((await overview()).mrr_usdc_units).toBe('400'); // 150 + 100 + 150, not 3 × 150
  });

  it('stores the merchant\'s choice for customers who do not answer', async () => {
    const insert = (action) => db.query(
      `INSERT INTO plan_price_schedules (plan_id, merchant_id, effective_date, new_usdc_amount${action ? ', non_response_action' : ''})
       VALUES ($1, $2, NOW() + INTERVAL '40 days', 150${action ? ", '" + action + "'" : ''}) RETURNING non_response_action`,
      [planId, merchantId]);
    expect((await insert(null)).rows[0].non_response_action).toBe('keep_old_price');
    await db.query('DELETE FROM plan_price_schedules');
    expect((await insert('cancel')).rows[0].non_response_action).toBe('cancel');
    await db.query('DELETE FROM plan_price_schedules');
    await expect(insert('charge_anyway')).rejects.toThrow();
  });

  it('rolls back and keeps the analytics function working', async () => {
    await migrateDown(db, { dir });
    const cols = (await db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'subscriptions' AND column_name = 'agreed_usdc_amount'")).rows;
    expect(cols).toHaveLength(0);
    expect((await overview()).mrr_usdc_units).toBe('200');
  });
});
