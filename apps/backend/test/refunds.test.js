// #487: a refund is an on-chain refund_subscriber transaction, reported only
// after it is confirmed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import {
  Account, Address, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import app from '../index.js';
import { makeApiKey } from './helpers.js';
import { createFakeSupabase } from './fakeSupabase.js';

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN_ID = StrKey.encodeContract(Buffer.alloc(32, 3));
const merchant = Keypair.random();
const customer = Keypair.random();
const merchantId = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const subId = '4a7f2e18-6c51-41b9-9cf3-90d1bf379b32';
const paymentId = '6c9f2e18-6c51-41b9-9cf3-90d1bf379b34';
const PAID = 100000000n; // 10 USDC in raw units

const refundEvent = ({ amount, token = TOKEN_ID, to = customer.publicKey() }) => ({
  contractId: () => StrKey.decodeContract(CONTRACT_ID),
  body: () => ({
    v0: () => ({
      topics: () => [
        nativeToScVal('subscriber_refunded', { type: 'symbol' }),
        Address.fromString(merchant.publicKey()).toScVal(),
        Address.fromString(to).toScVal(),
      ],
      data: () => xdr.ScVal.scvVec([Address.fromString(token).toScVal(), nativeToScVal(amount, { type: 'i128' })]),
    }),
  }),
});

const callOf = (tx) => {
  const call = tx.operations[0].func.invokeContract;
  return {
    contract: StrKey.encodeContract(call.contractAddress.contractId.value),
    fn: call.functionName.toString(),
    args: call.args.map((arg) => scValToNative(arg)),
  };
};

// Token allowance and transaction outcomes, as the RPC would report them
const createChain = () => {
  const chain = {
    allowance: 0n,
    confirm: 'SUCCESS',
    eventOverride: null,
    sent: [],
    results: new Map(),
    getAccount: vi.fn(async (address) => new Account(address, '10')),
    getLatestLedger: vi.fn(async () => ({ sequence: 5000 })),
    prepareTransaction: vi.fn(async (tx) => tx),
    simulateTransaction: vi.fn(async () => ({ result: { retval: nativeToScVal(chain.allowance, { type: 'i128' }) } })),
    sendTransaction: vi.fn(async (tx) => {
      chain.sent.push(tx);
      const hash = Buffer.from(tx.hash()).toString('hex');
      const call = callOf(tx);
      if (call.fn === 'approve') {
        chain.allowance = BigInt(call.args[2]);
        chain.results.set(hash, { status: 'SUCCESS' });
      } else {
        chain.results.set(hash, {
          status: chain.confirm,
          events: { contractEventsXdr: [[chain.eventOverride || refundEvent({ amount: BigInt(call.args[3]) })]] },
        });
      }
      return { status: 'PENDING', hash };
    }),
    getTransaction: vi.fn(async (hash) => chain.results.get(hash) || { status: 'NOT_FOUND' }),
  };
  return chain;
};

const signed = (transactionXdr, keypair = merchant) => {
  const tx = TransactionBuilder.fromXDR(transactionXdr, Networks.TESTNET);
  tx.sign(keypair);
  return tx.toXDR();
};

describe('on-chain refunds (#487)', () => {
  let db;
  let chain;
  let apiKey;
  let fetchImpl;
  const savedEnv = {};

  const post = (path, body = {}) => request(app).post(path).set('Authorization', apiKey.header).send(body);
  const refund = (body = {}) => post(`/subscriptions/${subId}/refund`, body);
  const webhookEvents = () => fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body).event);
  const audit = () => (db.tables.audit_logs || []).filter((log) => log.action === 'subscription.refund');

  beforeEach(() => {
    for (const key of ['ORBIT_CONTRACT_ID', 'USDC_CONTRACT_ID', 'STELLAR_NETWORK_PASSPHRASE']) savedEnv[key] = process.env[key];
    process.env.ORBIT_CONTRACT_ID = CONTRACT_ID;
    process.env.USDC_CONTRACT_ID = TOKEN_ID;
    process.env.STELLAR_NETWORK_PASSPHRASE = Networks.TESTNET;
    apiKey = makeApiKey({ merchantId, walletAddress: merchant.publicKey() });
    db = createFakeSupabase({
      api_keys: [apiKey.row],
      merchants: [{ id: merchantId, wallet_address: merchant.publicKey(), name: 'M' }],
      subscriptions: [{
        id: subId, plan_id: 'plan-pro', status: 'active', customer_wallet_address: customer.publicKey(),
        plans: { merchant_id: merchantId, name: 'Pro', usdc_amount: 100000000, interval_seconds: 2592000,
          merchants: { id: merchantId, wallet_address: merchant.publicKey() } },
      }],
      payment_transactions: [{
        id: paymentId, merchant_id: merchantId, subscription_id: subId, plan_id: 'plan-pro',
        customer_wallet_address: customer.publicKey(), amount_usdc_units: PAID.toString(),
        status: 'settled', tx_hash: 'pay-1', settled_at: new Date(Date.now() - 15 * 86400 * 1000).toISOString(),
      }],
      payment_refunds: [],
      tax_transactions: [],
      audit_logs: [],
      webhooks: [{ id: 'wh1', merchant_id: merchantId, active: true, url: 'https://merchant.example/hook', events: ['*'], signing_secret: 'whsec_x' }],
    });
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

  it('approves the allowance, sends refund_subscriber and reports success only after confirmation', async () => {
    const first = await refund({ amount: '40000000', reason: 'Downtime' });
    expect(first.status).toBe(202);
    expect(first.body.step).toBe('approve');
    expect(first.body.refund).toMatchObject({ status: 'pending', amount_units: '40000000', payment_transaction_id: paymentId });
    const approval = callOf(TransactionBuilder.fromXDR(first.body.transaction_xdr, Networks.TESTNET));
    expect(approval).toMatchObject({ contract: TOKEN_ID, fn: 'approve' });
    expect(approval.args.slice(0, 3)).toEqual([merchant.publicKey(), CONTRACT_ID, 40000000n]);
    expect(webhookEvents()).toEqual([]);
    expect(audit()).toHaveLength(0);

    const second = await post(first.body.submit_url, { signed_xdr: signed(first.body.transaction_xdr) });
    expect(second.status).toBe(202);
    expect(second.body.step).toBe('refund');
    const refundCall = callOf(TransactionBuilder.fromXDR(second.body.transaction_xdr, Networks.TESTNET));
    expect(refundCall).toMatchObject({ contract: CONTRACT_ID, fn: 'refund_subscriber' });
    expect(refundCall.args).toEqual([merchant.publicKey(), customer.publicKey(), TOKEN_ID, 40000000n]);
    expect(webhookEvents()).toEqual([]);

    const done = await post(first.body.submit_url, { signed_xdr: signed(second.body.transaction_xdr) });
    expect(done.status).toBe(200);
    expect(done.body.refund.status).toBe('confirmed');
    expect(done.body.refund.tx_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookEvents()).toEqual(['payment.refunded']);
    const payload = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(payload).toMatchObject({ refund_amount_units: '40000000', transaction_hash: done.body.refund.tx_hash, token_contract_id: TOKEN_ID });
    expect(audit()).toHaveLength(1);
    expect(db.tables.tax_transactions).toEqual([expect.objectContaining({ amount: '-40000000', tax_type: 'refund', recipient_wallet: customer.publicKey() })]);

    // Repeating the submit does not notify twice
    const again = await post(first.body.submit_url, { tx_hash: done.body.refund.tx_hash });
    expect(again.status).toBe(200);
    expect(webhookEvents()).toEqual(['payment.refunded']);
  });

  it('skips the approval when the allowance already covers the refund', async () => {
    chain.allowance = PAID;
    const res = await refund({ amount: 1000 });
    expect(res.status).toBe(202);
    expect(res.body.step).toBe('refund');
  });

  it('defaults to what is left of the latest payment, in raw units', async () => {
    chain.allowance = PAID;
    const res = await refund();
    expect(res.body.refund.amount_units).toBe(PAID.toString());
  });

  it('calculates a prorated refund from the unused part of the cycle', async () => {
    chain.allowance = PAID;
    const res = await refund({ prorated: true });
    expect(res.status).toBe(202);
    // Paid 15 days into a 30-day cycle: about half is unused
    const units = BigInt(res.body.refund.amount_units);
    expect(units).toBeGreaterThan(49000000n);
    expect(units).toBeLessThan(51000000n);
  });

  it.each([
    [{ amount: -5 }],
    [{ amount: 'ten' }],
    [{ amount: '1.5' }],
    [{ amount: 10, prorated: true }],
    [{ amount: 10, currency: 'USD' }],
  ])('rejects an invalid request %j', async (body) => {
    const res = await refund(body);
    expect(res.status).toBe(400);
    expect(db.tables.payment_refunds).toHaveLength(0);
  });

  it('rejects refunds above what is left of the payment', async () => {
    chain.allowance = PAID;
    expect((await refund({ amount: (PAID + 1n).toString() })).status).toBe(422);
    expect((await refund({ amount: '70000000' })).status).toBe(202);
    const over = await refund({ amount: '30000001' });
    expect(over.status).toBe(422);
    expect(over.body.refundable_units).toBe('30000000');
  });

  it('releases the reservation of a cancelled refund', async () => {
    chain.allowance = PAID;
    const first = await refund();
    expect((await post(first.body.cancel_url)).status).toBe(200);
    expect((await refund()).status).toBe(202);
  });

  it('sends nothing while the transaction is unconfirmed', async () => {
    chain.allowance = PAID;
    chain.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
    const first = await refund({ amount: 1000 });
    const pending = await post(first.body.submit_url, { signed_xdr: signed(first.body.transaction_xdr) });
    expect(pending.status).toBe(202);
    expect(pending.body.refund.status).toBe('submitted');
    expect(webhookEvents()).toEqual([]);
    expect(audit()).toHaveLength(0);
  });

  it('marks a refund failed when the transaction fails on-chain', async () => {
    chain.allowance = PAID;
    chain.confirm = 'FAILED';
    const first = await refund({ amount: 1000 });
    const res = await post(first.body.submit_url, { signed_xdr: signed(first.body.transaction_xdr) });
    expect(res.status).toBe(422);
    expect(db.tables.payment_refunds[0].status).toBe('failed');
    expect(webhookEvents()).toEqual([]);
  });

  it('does not confirm when the event pays someone else', async () => {
    chain.allowance = PAID;
    chain.eventOverride = refundEvent({ amount: 1000n, to: Keypair.random().publicKey() });
    const first = await refund({ amount: 1000 });
    const res = await post(first.body.submit_url, { signed_xdr: signed(first.body.transaction_xdr) });
    expect(res.status).toBe(422);
    expect(webhookEvents()).toEqual([]);
  });

  it('rejects a transaction for a different amount or signer', async () => {
    chain.allowance = PAID;
    const first = await refund({ amount: 1000 });
    const other = await refund({ amount: 2000 });
    const wrongAmount = await post(first.body.submit_url, { signed_xdr: signed(other.body.transaction_xdr) });
    expect(wrongAmount.status).toBe(400);
    const wrongSigner = await post(first.body.submit_url, { signed_xdr: signed(first.body.transaction_xdr, Keypair.random()) });
    expect(wrongSigner.status).toBe(401);
    expect(chain.sent).toHaveLength(0);
  });

  it('lists the refunds of a subscription', async () => {
    chain.allowance = PAID;
    await refund({ amount: 1000 });
    const res = await request(app).get(`/subscriptions/${subId}/refunds`).set('Authorization', apiKey.header);
    expect(res.status).toBe(200);
    expect(res.body.refunds).toHaveLength(1);
  });
});
