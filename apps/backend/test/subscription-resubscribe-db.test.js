// #499 against real PostgreSQL (PGlite): schema.sql, then the resubscribe migration.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { migrateUp, migrateDown } from '../migrate.js';

const MIGRATION = '20261220000001_subscription_resubscribe.sql';
const WALLET = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

describe('one open subscription per plan and wallet (#499)', () => {
  let db;
  let dir;
  let planId;

  const insertSub = (status = 'active') => db.query(
    `INSERT INTO subscriptions (plan_id, customer_wallet_address, next_billing_date, status)
     VALUES ($1, $2, NOW(), $3) RETURNING id`, [planId, WALLET, status]);
  const redeem = () => db.query(
    "SELECT * FROM redeem_coupon_subscription($1, $2, '{}'::jsonb, 'SAVE10', NULL)", [planId, WALLET]);

  beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  }, 60000);
  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await db.exec(fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-499-'));
    fs.copyFileSync(path.resolve(__dirname, '../migrations', MIGRATION), path.join(dir, MIGRATION));
    await migrateUp(db, { dir });

    const merchant = await db.query("INSERT INTO merchants (wallet_address, name) VALUES ('GMERCHANT', 'M') RETURNING id");
    const plan = await db.query(
      "INSERT INTO plans (merchant_id, name, usdc_amount, interval_seconds) VALUES ($1, 'Pro', 1000000000, 2592000) RETURNING id",
      [merchant.rows[0].id]);
    planId = plan.rows[0].id;
    await db.query(
      `INSERT INTO coupons (merchant_id, code, discount_type, discount_value, duration_months, active)
       VALUES ($1, 'SAVE10', 'percent', 10, 3, TRUE)`, [merchant.rows[0].id]);
  }, 60000);

  it('lets a customer subscribe again after cancelling and keeps the old row', async () => {
    const first = (await insertSub()).rows[0].id;
    await db.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = $1", [first]);

    const second = (await insertSub()).rows[0].id;

    const rows = (await db.query('SELECT id, status FROM subscriptions ORDER BY created_at, id')).rows;
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === first).status).toBe('cancelled');
    expect(rows.find((r) => r.id === second).status).toBe('active');
  });

  it('lets a customer subscribe again with a coupon after cancelling', async () => {
    const first = (await insertSub()).rows[0].id;
    await db.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = $1", [first]);

    const { rows } = await redeem();

    // #498: reserved until the vault is verified; the redemption counts on activation
    expect(rows[0].status).toBe('pending_vault');
    expect((await db.query('SELECT redemptions_count FROM coupons')).rows[0].redemptions_count).toBe(0);
    const activated = (await db.query('SELECT activate_coupon_subscription($1) AS r', [rows[0].id])).rows[0].r;
    expect(activated).toMatchObject({ activated: true, subscription: { status: 'pending_promo' } });
    expect((await db.query('SELECT redemptions_count FROM coupons')).rows[0].redemptions_count).toBe(1);
  });

  it('still refuses a second open subscription, also through a coupon, without spending the coupon', async () => {
    await insertSub();

    await expect(insertSub()).rejects.toMatchObject({ code: '23505' });
    await expect(redeem()).rejects.toMatchObject({ code: '23505' });
    // A past_due subscription holds the plan too
    await db.query("UPDATE subscriptions SET status = 'past_due'");
    await expect(insertSub()).rejects.toMatchObject({ code: '23505' });

    expect((await db.query('SELECT redemptions_count FROM coupons')).rows[0].redemptions_count).toBe(0);
    expect((await db.query("SELECT count(*)::int AS n FROM subscriptions WHERE status <> 'cancelled'")).rows[0].n).toBe(1);
  });

  it('creates only one open subscription from two parallel requests', async () => {
    const results = await Promise.allSettled([insertSub(), insertSub()]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ code: '23505' });
  });

  it('keeps payments attached to the cancelled subscription', async () => {
    const first = (await insertSub()).rows[0].id;
    await db.query(
      `INSERT INTO payment_transactions (merchant_id, subscription_id, plan_id, customer_wallet_address, amount_usdc_units, tx_hash, settled_at)
       SELECT p.merchant_id, $1, p.id, $3, 1000000000, 'hash-1', NOW() FROM plans p WHERE p.id = $2`, [first, planId, WALLET]);
    await db.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = $1", [first]);
    const second = (await insertSub()).rows[0].id;

    const payments = (await db.query('SELECT subscription_id FROM payment_transactions')).rows;
    expect(payments).toEqual([{ subscription_id: first }]);
    expect(second).not.toBe(first);
    expect((await db.query('SELECT status FROM subscriptions WHERE id = $1', [first])).rows[0].status).toBe('cancelled');
  });

  it('reverts to the old constraint when no wallet has subscribed twice', async () => {
    await insertSub();
    await migrateDown(db, { dir });
    await expect(insertSub('cancelled')).rejects.toMatchObject({ code: '23505' });
  });
});
