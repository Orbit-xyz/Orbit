// #501: cancelling in the dashboard closes the customer's vault on-chain.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import {
  Account, Address, Contract, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, xdr,
} from '@stellar/stellar-sdk';
import app from '../index.js';
import { makeApiKey } from './helpers.js';
import { createFakeSupabase } from './fakeSupabase.js';

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const merchant = Keypair.random();
const customer = Keypair.random();
const merchantId = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const subId = '4a7f2e18-6c51-41b9-9cf3-90d1bf379b32';
const siblingId = '5b8f2e18-6c51-41b9-9cf3-90d1bf379b33';

const vaultScVal = () => xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('interval_seconds'), val: nativeToScVal(2592000n, { type: 'u64' }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('last_pull_timestamp'), val: nativeToScVal(0n, { type: 'u64' }) }),
]);

// The on-chain vault exists until a merchant_cancel_vault transaction lands
const createChain = () => {
  const chain = {
    vaultOpen: true,
    outcome: 'SUCCESS',
    sent: [],
    getAccount: vi.fn(async (address) => new Account(address, '10')),
    prepareTransaction: vi.fn(async (tx) => tx),
    simulateTransaction: vi.fn(async () => ({
      result: { retval: chain.vaultOpen ? vaultScVal() : xdr.ScVal.scvVoid() },
    })),
    sendTransaction: vi.fn(async (tx) => {
      chain.sent.push(tx);
      if (chain.outcome === 'SUCCESS') chain.vaultOpen = false;
      return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') };
    }),
    getTransaction: vi.fn(async () => ({ status: chain.outcome })),
  };
  return chain;
};

const subscription = (id, overrides = {}) => ({
  id,
  plan_id: 'plan-pro',
  status: 'active',
  customer_wallet_address: customer.publicKey(),
  next_billing_date: '2026-12-01T00:00:00.000Z',
  plans: { merchant_id: merchantId, name: 'Pro', usdc_amount: 1000, interval_seconds: 2592000,
    merchants: { id: merchantId, wallet_address: merchant.publicKey() } },
  ...overrides,
});

const signed = (transactionXdr, keypair = merchant) => {
  const tx = TransactionBuilder.fromXDR(transactionXdr, Networks.TESTNET);
  tx.sign(keypair);
  return tx.toXDR();
};

describe('merchant cancellation closes the vault on-chain (#501)', () => {
  let db;
  let chain;
  let apiKey;
  let fetchImpl;
  const savedEnv = {};

  const post = (path, body = {}) => request(app).post(path).set('Authorization', apiKey.header).send(body);
  const cancel = (body = { reason: 'Merchant cancelled' }) => post(`/subscriptions/${subId}/cancel`, body);
  const submit = (body) => post(`/subscriptions/${subId}/cancel/submit`, body);
  const abort = () => post(`/subscriptions/${subId}/cancel/abort`);
  const row = (id = subId) => db.tables.subscriptions.find((s) => s.id === id);
  const webhookEvents = () => fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body).event);

  beforeEach(() => {
    for (const key of ['ORBIT_CONTRACT_ID', 'STELLAR_NETWORK_PASSPHRASE']) savedEnv[key] = process.env[key];
    process.env.ORBIT_CONTRACT_ID = CONTRACT_ID;
    process.env.STELLAR_NETWORK_PASSPHRASE = Networks.TESTNET;
    apiKey = makeApiKey({ merchantId, walletAddress: merchant.publicKey() });
    db = createFakeSupabase({
      api_keys: [apiKey.row],
      merchants: [{ id: merchantId, wallet_address: merchant.publicKey(), name: 'M' }],
      subscriptions: [subscription(subId, { status: 'past_due' })],
      webhooks: [{ id: 'wh1', merchant_id: merchantId, active: true, url: 'https://merchant.example/hook', events: ['*'], signing_secret: 'whsec_x' }],
      subscription_credentials: [{ jti: 'cred-1', subscription_id: subId }],
      credential_revocations: [],
    });
    // The API key lookup reads one row by its hash
    const from = db.from;
    db.from = (table) => (table === 'api_keys'
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: apiKey.row, error: null }) }) }),
        update: () => ({ eq: () => ({ then: (r) => r({ error: null }) }) }) }
      : from(table));
    chain = createChain();
    fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    app.locals.supabase = db;
    app.locals.sorobanServer = chain;
    app.locals.fetchImpl = fetchImpl;
    app.locals.txPollTimeoutMs = 10;
    app.locals.txPollIntervalMs = 1;
    app.locals.rateLimiters.ip.reset();
    app.locals.rateLimiters.apiKey.reset();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const key of ['supabase', 'sorobanServer', 'fetchImpl', 'txPollTimeoutMs', 'txPollIntervalMs']) delete app.locals[key];
  });

  it('returns an unsigned merchant_cancel_vault transaction and stops pulls at once', async () => {
    const res = await cancel();

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'cancelling', merchant_address: merchant.publicKey(), network_passphrase: Networks.TESTNET });
    const call = TransactionBuilder.fromXDR(res.body.transaction_xdr, Networks.TESTNET).operations[0].func.invokeContract;
    expect(call.functionName.toString()).toBe('merchant_cancel_vault');
    expect(call.args.map((arg) => Address.fromScVal(arg).toString())).toEqual([merchant.publicKey(), customer.publicKey()]);

    expect(row()).toMatchObject({ status: 'cancelling', cancellation_previous_status: 'past_due' });
    // Nothing is announced before the vault is closed
    expect(webhookEvents()).not.toContain('subscription.cancelled');
    expect(db.tables.credential_revocations).toHaveLength(0);
    // A manual pull is refused while the vault is being closed
    const pull = await post('/trigger-pull', { subscription_id: subId });
    expect(pull.status).toBe(409);
  });

  it('cancels, notifies and revokes only after get_vault confirms the vault is gone', async () => {
    const prepared = await cancel();
    const res = await submit({ signed_xdr: signed(prepared.body.transaction_xdr) });

    expect(res.status).toBe(200);
    expect(res.body.vault_closed).toBe(true);
    expect(chain.vaultOpen).toBe(false);
    expect(row()).toMatchObject({ status: 'cancelled', cancellation_reason: 'Merchant cancelled' });
    expect(row().cancellation_tx_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(webhookEvents()).toEqual(['subscription.cancelled']);
    expect(db.tables.credential_revocations).toMatchObject([{ jti: 'cred-1', reason: 'subscription_cancelled' }]);
    // A pull now fails: the subscription is cancelled and the vault no longer exists
    expect((await post('/trigger-pull', { subscription_id: subId })).status).toBe(409);
  });

  it('is safe to repeat at every step', async () => {
    const first = await cancel();
    const second = await cancel();
    expect(second.status).toBe(202);
    // The status to restore is still the one before the first request
    expect(row().cancellation_previous_status).toBe('past_due');

    const signedXdr = signed(first.body.transaction_xdr);
    expect((await submit({ signed_xdr: signedXdr })).status).toBe(200);
    expect((await submit({ signed_xdr: signedXdr })).status).toBe(200);
    expect((await cancel()).body).toMatchObject({ status: 'cancelled' });
    expect(chain.sent).toHaveLength(1);
    expect(webhookEvents()).toEqual(['subscription.cancelled']);
  });

  it('leaves the subscription unchanged when the merchant rejects the signature', async () => {
    await cancel();
    const res = await abort();

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('past_due');
    expect(row()).toMatchObject({ status: 'past_due', cancellation_previous_status: null, cancellation_requested_at: null });
    expect(chain.vaultOpen).toBe(true);
    expect(webhookEvents()).toEqual([]);
    expect(db.tables.credential_revocations).toHaveLength(0);
  });

  it('restores the subscription when the transaction fails on-chain', async () => {
    chain.outcome = 'FAILED';
    const prepared = await cancel();
    const res = await submit({ signed_xdr: signed(prepared.body.transaction_xdr) });

    expect(res.status).toBe(422);
    expect(row().status).toBe('past_due');
    expect(webhookEvents()).toEqual([]);
  });

  it('keeps waiting for an unconfirmed transaction and accepts its hash later', async () => {
    chain.outcome = 'NOT_FOUND';
    const prepared = await cancel();
    const pending = await submit({ signed_xdr: signed(prepared.body.transaction_xdr) });
    expect(pending.status).toBe(202);
    expect(row().status).toBe('cancelling');

    // The transaction lands later; an API client reports its hash
    chain.vaultOpen = false;
    chain.outcome = 'SUCCESS';
    const done = await submit({ tx_hash: pending.body.tx_hash });
    expect(done.status).toBe(200);
    expect(row().status).toBe('cancelled');
  });

  it('refuses a transaction that does not close this vault or is not signed by the merchant', async () => {
    const prepared = await cancel();
    expect((await submit({ signed_xdr: signed(prepared.body.transaction_xdr, Keypair.random()) })).status).toBe(401);

    const otherUser = new TransactionBuilder(new Account(merchant.publicKey(), '10'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(CONTRACT_ID).call('merchant_cancel_vault',
        Address.fromString(merchant.publicKey()).toScVal(), Address.fromString(Keypair.random().publicKey()).toScVal()))
      .setTimeout(30).build();
    otherUser.sign(merchant);
    expect((await submit({ signed_xdr: otherUser.toXDR() })).status).toBe(400);
    expect(row().status).toBe('cancelling');
    expect(chain.sent).toHaveLength(0);
  });

  it('keeps a vault that another plan of the same merchant still needs (#481)', async () => {
    db.tables.subscriptions.push(subscription(siblingId, { plan_id: 'plan-addon' }));
    const res = await cancel();

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ vault_closed: false, vault_kept_for: [siblingId] });
    expect(res.body.transaction_xdr).toBeUndefined();
    expect(row().status).toBe('cancelled');
    expect(row(siblingId).status).toBe('active');
    expect(chain.vaultOpen).toBe(true);
  });

  it('cancels at once when the vault is already gone', async () => {
    chain.vaultOpen = false;
    const res = await cancel();
    expect(res.status).toBe(200);
    expect(res.body.vault_closed).toBe(true);
    expect(row().status).toBe('cancelled');
    expect(chain.getAccount).not.toHaveBeenCalled();
  });

  it('does not touch the subscription when the transaction cannot be built', async () => {
    chain.getAccount.mockRejectedValueOnce(new Error('rpc down'));
    const res = await cancel();
    expect(res.status).toBe(500);
    expect(row().status).toBe('past_due');
  });

  it('does not reveal another merchant\'s subscription', async () => {
    row().plans.merchant_id = 'someone-else';
    expect((await cancel()).status).toBe(404);
  });
});
