// #487 against real PostgreSQL (PGlite): schema.sql, then the refunds migration.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { migrateUp, migrateDown } from '../migrate.js';

const MIGRATION = '20261220000400_payment_refunds.sql';
const WALLET = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const TOKEN = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

describe('payment_refunds never exceed the payment (#487)', () => {
  let db;
  let dir;
  let merchantId;
  let subscriptionId;
  let paymentId;

  const reserve = (amount, { status = 'pending', expiresIn = "INTERVAL '5 minutes'", txHash = null } = {}) => db.query(
    `INSERT INTO payment_refunds (merchant_id, payment_transaction_id, subscription_id, customer_wallet_address,
        token_contract_id, amount_usdc_units, status, tx_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() + ${expiresIn}) RETURNING id`,
    [merchantId, paymentId, subscriptionId, WALLET, TOKEN, amount, status, txHash]);

  beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  }, 60000);
  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await db.exec(fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-487-'));
    fs.copyFileSync(path.resolve(__dirname, '../migrations', MIGRATION), path.join(dir, MIGRATION));
    await migrateUp(db, { dir });

    merchantId = (await db.query("INSERT INTO merchants (wallet_address, name) VALUES ('GMERCHANT', 'M') RETURNING id")).rows[0].id;
    const planId = (await db.query(
      "INSERT INTO plans (merchant_id, name, usdc_amount, interval_seconds) VALUES ($1, 'Pro', 100000000, 2592000) RETURNING id",
      [merchantId])).rows[0].id;
    subscriptionId = (await db.query(
      "INSERT INTO subscriptions (plan_id, customer_wallet_address, next_billing_date, status) VALUES ($1, $2, NOW(), 'active') RETURNING id",
      [planId, WALLET])).rows[0].id;
    paymentId = (await db.query(
      `INSERT INTO payment_transactions (merchant_id, subscription_id, plan_id, customer_wallet_address, amount_usdc_units, tx_hash, settled_at)
       VALUES ($1, $2, $3, $4, 100000000, 'pay-hash', NOW()) RETURNING id`,
      [merchantId, subscriptionId, planId, WALLET])).rows[0].id;
  }, 60000);

  it('accepts refunds up to the payment and rejects one unit more', async () => {
    await reserve(60000000);
    await reserve(40000000);
    await expect(reserve(1)).rejects.toThrow(/refund_exceeds_payment/);
  });

  it('counts submitted and confirmed refunds, and releases failed, cancelled and expired ones', async () => {
    await reserve(50000000, { status: 'submitted', txHash: 'a' });
    await db.query(
      `UPDATE payment_refunds SET status = 'confirmed', confirmed_at = NOW() WHERE tx_hash = 'a'`);
    await expect(reserve(50000001)).rejects.toThrow(/refund_exceeds_payment/);

    const failed = (await reserve(50000000)).rows[0].id;
    await db.query("UPDATE payment_refunds SET status = 'failed' WHERE id = $1", [failed]);
    await reserve(10000000, { expiresIn: "INTERVAL '-1 minute'" });
    // Neither the failed nor the expired reservation holds any of the payment
    await reserve(50000000);
  });

  it('rejects a reservation that a parallel request already filled', async () => {
    // Both requests read the same remaining amount; the trigger locks the
    // payment row, so the second insert sees the first and is refused.
    const results = await Promise.allSettled([reserve(70000000), reserve(70000000)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason.message).toMatch(/refund_exceeds_payment/);
  });

  it('rejects a refund for another merchant\'s payment', async () => {
    const other = (await db.query("INSERT INTO merchants (wallet_address, name) VALUES ('GOTHER', 'O') RETURNING id")).rows[0].id;
    await expect(db.query(
      `INSERT INTO payment_refunds (merchant_id, payment_transaction_id, subscription_id, customer_wallet_address,
          token_contract_id, amount_usdc_units, expires_at)
       VALUES ($1, $2, $3, $4, $5, 1, NOW() + INTERVAL '5 minutes')`,
      [other, paymentId, subscriptionId, WALLET, TOKEN])).rejects.toThrow(/refund_payment_not_found/);
  });

  it('reports confirmed refunds and net revenue in merchant_analytics', async () => {
    await db.query(
      `INSERT INTO audit_logs (merchant_id, action, resource_type, changes_after)
       VALUES ($1, 'pull.execute', 'subscription', '{"amount": 100000000}')`, [merchantId]);
    await reserve(25000000, { status: 'submitted', txHash: 'r1' });
    await db.query("UPDATE payment_refunds SET status = 'confirmed', confirmed_at = NOW() WHERE tx_hash = 'r1'");
    await reserve(5000000, { status: 'submitted', txHash: 'r2' });

    const { rows } = await db.query(
      "SELECT merchant_analytics($1, NOW() - INTERVAL '1 day', NOW() + INTERVAL '1 day') AS a", [merchantId]);
    expect(rows[0].a).toMatchObject({
      settledPayments: 1, settledAmount: '100000000', refunds: 1, refundedAmount: '25000000', netAmount: '75000000',
    });
  });

  it('rolls back cleanly', async () => {
    await migrateDown(db, { dir, steps: 1 });
    const { rows } = await db.query("SELECT to_regclass('public.payment_refunds') AS t");
    expect(rows[0].t).toBeNull();
  });
});
