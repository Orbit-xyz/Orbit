import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { Keypair } from '@stellar/stellar-sdk';
import { createFakeSupabase } from './fakeSupabase.js';
const require = createRequire(import.meta.url);
const { registerPlanMigrationRoutes, createMigrationToken } = require('../plan-migrations');
const secret = 'test-only-migration-route-key'.repeat(3);
const wallet = Keypair.random().publicKey();
const merchantWallet = Keypair.random().publicKey();
const recordId = '00000000-0000-4000-8000-000000000001';
const subscriptionId = '00000000-0000-4000-8000-000000000002';
const campaignId = '00000000-0000-4000-8000-000000000003';
const merchantId = '00000000-0000-4000-8000-000000000004';
const campaign = {
  id: campaignId, merchant_id: merchantId, legacy_plan_id: 'legacy', target_plan_id: 'target',
  sunset_at: '2030-01-01T00:00:00.000Z', effective_amount_units: '100000000',
  interval_seconds: '60', token_contract_id: 'CTOKEN', contract_id: 'CORBIT', merchant_wallet: merchantWallet,
  network_passphrase: 'Test SDF Network ; September 2015', status: 'active',
};
const record = { id: recordId, subscription_id: subscriptionId, campaign_id: campaignId, wallet_address: wallet,
  link_nonce: '00000000-0000-4000-8000-000000000005', status: 'pending', plan_migration_campaigns: campaign };
let db;
const token = () => createMigrationToken(record, campaign, secret);
const build = (options = {}) => {
  const app = express(); app.use(express.json());
  registerPlanMigrationRoutes(app, () => db, (req, res, next) => { req.merchant = { id: merchantId }; next(); }, {
    getSorobanServer: () => ({}), ...options,
  });
  return app;
};
beforeEach(() => {
  vi.stubEnv('PLAN_MIGRATION_LINK_SECRET', secret);
  db = createFakeSupabase({
    plan_migration_campaigns: [campaign], plan_migration_subscribers: [record],
    subscriptions: [{ id: subscriptionId, plan_id: 'legacy', customer_wallet_address: wallet, status: 'active',
      next_billing_date: '2027-01-01T00:00:00Z', plans: { merchant_id: merchantId } }],
  });
  db.rpc = vi.fn().mockResolvedValue({ data: true, error: null });
});
afterEach(() => vi.unstubAllEnvs());
describe('subscriber migration confirmation boundary (#466)', () => {
  it('does not mark a subscriber migrated when either transaction is pending', async () => {
    const app = build({ confirmedCall: async () => { throw Object.assign(new Error('not confirmed'), { status: 409 }); } });
    const response = await request(app).post('/plan-migration-links/' + token() + '/confirm')
      .send({ allowance_tx_hash: 'a'.repeat(64), vault_tx_hash: 'b'.repeat(64) });
    expect(response.status).toBe(409); expect(db.rpc).not.toHaveBeenCalled();
    expect(db.tables.plan_migration_subscribers[0].status).toBe('pending');
  });
  it('rejects a confirmed allowance for the wrong spender before persistence', async () => {
    const app = build({ confirmedCall: async (_server, _hash, expected) => ({
      args: expected.fn === 'approve' ? [wallet, 'WRONG', 1200000000n, 100] : [wallet, merchantWallet, 100000000n, 60n], ledger: 10,
    }) });
    const response = await request(app).post('/plan-migration-links/' + token() + '/confirm')
      .send({ allowance_tx_hash: 'a'.repeat(64), vault_tx_hash: 'b'.repeat(64) });
    expect(response.status).toBe(422); expect(db.rpc).not.toHaveBeenCalled();
  });
  it('persists only after both exact transactions and current vault terms are verified', async () => {
    const app = build({
      confirmedCall: async (_server, _hash, expected) => ({
        args: expected.fn === 'approve' ? [wallet, 'CORBIT', 1200000000n, 100] : [wallet, merchantWallet, 100000000n, 60n], ledger: 10,
      }),
      fetchVault: async () => ({ state: 'found', vault: { amountPerInterval: '100000000', intervalSeconds: 60, token: 'CTOKEN', lastPullTimestamp: 1700000000 } }),
    });
    const response = await request(app).post('/plan-migration-links/' + token() + '/confirm')
      .send({ allowance_tx_hash: 'a'.repeat(64), vault_tx_hash: 'b'.repeat(64) });
    expect(response.status).toBe(200); expect(response.body.status).toBe('migrated');
    expect(db.rpc).toHaveBeenCalledWith('confirm_plan_migration', expect.objectContaining({
      p_record_id: recordId, p_allowance_hash: 'a'.repeat(64), p_vault_hash: 'b'.repeat(64),
    }));
  });
  it('blocks another open subscription that shares the same vault', async () => {
    db.tables.subscriptions.push({ id: 'other', customer_wallet_address: wallet, status: 'active', plans: { merchant_id: merchantId } });
    const response = await request(build()).post('/plan-migration-links/' + token() + '/prepare').send({ step: 'vault_terms' });
    expect(response.status).toBe(409); expect(response.body.code).toBe('shared_vault');
  });
});
