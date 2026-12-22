import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Account, Address, Keypair, StrKey, TransactionBuilder, Networks, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { createFakeSupabase } from './fakeSupabase.js';

const require = createRequire(import.meta.url);
const {
  createPriceScheduleSchema,
  daysUntil,
  isWithinNoticeWindow,
  buildReauthorizationUrl,
  authorizePriceChange,
  registerPriceIndexationRoutes,
  createPriceIndexationWorker,
  createPriceChangeApprovals,
  signingWindow,
  hadFullNotice,
} = require('../price-indexation.js');

function buildApp(supabase, { authed = true, merchantId = 'merch-1', worker, approvals } = {}) {
  const app = express();
  app.use(express.json());
  const authenticateMerchant = (req, res, next) => {
    if (!authed) return res.status(401).json({ error: 'Unauthorized' });
    req.merchant = { id: merchantId };
    next();
  };
  registerPriceIndexationRoutes(app, () => supabase, authenticateMerchant, { worker, approvals });
  return app;
}

describe('price-indexation', () => {
  it('validates schedule schema, notice windows, and reauthorization URLs', () => {
    const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    expect(daysUntil(future)).toBeGreaterThanOrEqual(9);
    expect(
      isWithinNoticeWindow({
        status: 'scheduled',
        effective_date: future,
        advance_notice_days: 30,
      }),
    ).toBe(true);
    expect(
      buildReauthorizationUrl('sub-1', 'tok-123', { frontendUrl: 'https://app.orbit.xyz' }),
    ).toContain('tok-123');

    const bad = createPriceScheduleSchema.safeParse({
      effective_date: 'not-a-date',
      new_usdc_amount: -5,
    });
    expect(bad.success).toBe(false);
  });

  it('handles authorizePriceChange for missing/expired/valid tokens', async () => {
    const supabase = createFakeSupabase({
      plan_price_reauthorizations: [
        {
          id: 'r1',
          token: 'valid-tok',
          subscription_id: 'sub-1',
          schedule_id: 'sched-1',
          status: 'pending',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          plan_price_schedules: { id: 'sched-1', plan_id: 'plan-1', new_usdc_amount: 2000000 },
          subscriptions: { id: 'sub-1', status: 'active' },
        },
        {
          id: 'r2',
          token: 'expired-tok',
          subscription_id: 'sub-1',
          schedule_id: 'sched-1',
          status: 'pending',
          expires_at: new Date(Date.now() - 60_000).toISOString(),
          plan_price_schedules: { id: 'sched-1', plan_id: 'plan-1', new_usdc_amount: 2000000 },
        },
      ],
      plans: [{ id: 'plan-1', merchant_id: 'merch-1', currency: 'USDC', interval_seconds: 2592000 }],
      audit_logs: [],
    });

    const missing = await authorizePriceChange(supabase, 'nope');
    expect(missing.status).toBe(404);

    const expired = await authorizePriceChange(supabase, 'expired-tok');
    expect(expired.status).toBe(410);
  });

  it('enforces auth and validation on price schedule routes', async () => {
    const supabase = createFakeSupabase({
      plans: [{ id: 'plan-1', merchant_id: 'merch-1', usdc_amount: 1000000 }],
      plan_price_schedules: [],
      price_reauthorizations: [],
      audit_logs: [],
    });

    const unauthApp = buildApp(supabase, { authed: false });
    expect(
      (await request(unauthApp).post('/plans/plan-1/price-schedules').send({})).status,
    ).toBe(401);

    const app = buildApp(supabase);
    const badRes = await request(app)
      .post('/plans/plan-1/price-schedules')
      .send({ effective_date: 'invalid', new_usdc_amount: 0 });
    expect(badRes.status).toBe(400);

    const okRes = await request(app)
      .post('/plans/plan-1/price-schedules')
      .send({
        effective_date: new Date(Date.now() + 45 * 86400 * 1000).toISOString(),
        new_usdc_amount: 1500000,
        advance_notice_days: 30,
      });
    expect(okRes.status).toBe(201);

    const publicAuth = await request(app).post('/price-reauthorizations/missing/authorize');
    expect(publicAuth.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// #500: a new price reaches a subscriber only after they sign it on-chain
// ---------------------------------------------------------------------------
const DAY = 24 * 60 * 60 * 1000;
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN_ID = StrKey.encodeContract(Buffer.alloc(32, 9));
const MERCHANT = Keypair.random().publicKey();
const CUSTOMER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const INTERVAL = 30 * 24 * 60 * 60;
const OLD_PRICE = 10000000;
const NEW_PRICE = 12000000;

const vaultScVal = ({ amount, lastPull }) => {
  const entry = (key, val) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  return xdr.ScVal.scvMap([
    entry('amount_per_interval', nativeToScVal(BigInt(amount), { type: 'i128' })),
    entry('interval_seconds', nativeToScVal(BigInt(INTERVAL), { type: 'u64' })),
    entry('last_pull_timestamp', nativeToScVal(BigInt(lastPull), { type: 'u64' })),
    entry('token', new Address(TOKEN_ID).toScVal()),
  ]);
};

// get_vault answers from `chain`, so a test can "sign" by changing chain.amount
const createChain = ({ amount = OLD_PRICE, lastPullMs, open = true } = {}) => {
  const chain = { amount, lastPull: Math.floor(lastPullMs / 1000), open, txStatus: 'NOT_FOUND' };
  chain.server = {
    simulateTransaction: vi.fn(async () => ({
      transactionData: {},
      result: { retval: chain.open ? vaultScVal({ amount: chain.amount, lastPull: chain.lastPull }) : xdr.ScVal.scvVoid() },
    })),
    getAccount: vi.fn(async (address) => new Account(address, '100')),
    getLatestLedger: vi.fn(async () => ({ sequence: 1000 })),
    prepareTransaction: vi.fn(async (tx) => tx),
    getTransaction: vi.fn(async () => ({ status: chain.txStatus })),
  };
  return chain;
};

// The fake keeps embedded relations as copies; point them at the live rows
const withRelations = (db) => {
  const from = db.from;
  const byId = (table, id) => (db.tables[table] || []).find((row) => row.id === id);
  db.from = (table) => {
    for (const plan of db.tables.plans || []) plan.merchants = byId('merchants', plan.merchant_id);
    for (const sub of db.tables.subscriptions || []) sub.plans = byId('plans', sub.plan_id);
    for (const reauth of db.tables.plan_price_reauthorizations || []) {
      reauth.subscriptions = byId('subscriptions', reauth.subscription_id);
      reauth.plan_price_schedules = byId('plan_price_schedules', reauth.schedule_id);
    }
    return from(table);
  };
  return db;
};

describe('price changes need the subscriber\'s on-chain approval (#500)', () => {
  const saved = {};
  beforeAll(() => {
    for (const key of ['ORBIT_CONTRACT_ID', 'STELLAR_NETWORK_PASSPHRASE']) saved[key] = process.env[key];
    process.env.ORBIT_CONTRACT_ID = CONTRACT_ID;
    process.env.STELLAR_NETWORK_PASSPHRASE = Networks.TESTNET;
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let nowMs;
  let effective;
  const now = () => new Date(nowMs);

  const seed = ({ nonResponse = 'keep_old_price', email = 'ana@example.com', notifiedDaysBefore = 30 } = {}) => withRelations(createFakeSupabase({
    merchants: [{ id: 'merch-1', name: 'Acme', wallet_address: MERCHANT }, { id: 'merch-2', name: 'Other', wallet_address: OTHER }],
    plans: [
      { id: 'plan-1', merchant_id: 'merch-1', name: 'Pro', usdc_amount: OLD_PRICE, interval_seconds: INTERVAL, currency: 'USDC' },
      { id: 'plan-2', merchant_id: 'merch-2', name: 'Other plan', usdc_amount: OLD_PRICE, interval_seconds: INTERVAL, currency: 'USDC' },
    ],
    subscriptions: [{
      id: 'sub-1', plan_id: 'plan-1', status: 'active', customer_wallet_address: CUSTOMER,
      agreed_usdc_amount: OLD_PRICE, metadata: email ? { email } : {},
    }],
    plan_price_schedules: [
      {
        id: 'sched-1', plan_id: 'plan-1', merchant_id: 'merch-1', status: 'scheduled',
        effective_date: new Date(effective).toISOString(), new_usdc_amount: NEW_PRICE,
        advance_notice_days: 30, non_response_action: nonResponse,
      },
      {
        id: 'sched-2', plan_id: 'plan-2', merchant_id: 'merch-2', status: 'scheduled',
        effective_date: new Date(effective).toISOString(), new_usdc_amount: NEW_PRICE,
        advance_notice_days: 30, non_response_action: 'keep_old_price',
      },
    ],
    plan_price_reauthorizations: [],
    audit_logs: [],
    webhook_endpoints: [],
  }, { unique: { plan_price_reauthorizations: [['schedule_id', 'subscription_id']] } }));

  const mailer = () => ({ send: vi.fn(async () => ({ provider: 'test' })) });

  beforeEach(() => {
    nowMs = Date.parse('2026-03-01T00:00:00Z');
    effective = nowMs + 30 * DAY;
  });

  const notify = async (db, emailDispatcher = mailer()) => {
    const worker = createPriceIndexationWorker({ supabase: db, now, emailDispatcher, logger: { error: vi.fn() } });
    await worker.notifySchedule(db.tables.plan_price_schedules[0]);
    return { worker, emailDispatcher, reauth: db.tables.plan_price_reauthorizations[0] };
  };

  it('refuses an effective date that leaves less than the notice period', async () => {
    const db = seed();
    const res = await request(buildApp(db)).post('/plans/plan-1/price-schedules').send({
      effective_date: new Date(Date.now() + 10 * DAY).toISOString(),
      new_usdc_amount: NEW_PRICE,
      advance_notice_days: 30,
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('notice_too_short');
    expect(db.tables.plan_price_schedules).toHaveLength(2);
  });

  it('stores the merchant\'s choice for customers who do not answer', async () => {
    const db = seed();
    const res = await request(buildApp(db)).post('/plans/plan-1/price-schedules').send({
      effective_date: new Date(Date.now() + 45 * DAY).toISOString(),
      new_usdc_amount: NEW_PRICE,
      non_response_action: 'cancel',
    });
    expect(res.status).toBe(201);
    expect(res.body.price_schedule.non_response_action).toBe('cancel');
    const bad = await request(buildApp(db)).post('/plans/plan-1/price-schedules').send({
      effective_date: new Date(Date.now() + 45 * DAY).toISOString(),
      new_usdc_amount: NEW_PRICE,
      non_response_action: 'charge_anyway',
    });
    expect(bad.status).toBe(400);
  });

  it('notifies each subscriber once, by email when an address exists, with a link to the approval page', async () => {
    const db = seed();
    const { emailDispatcher, reauth } = await notify(db);

    expect(reauth).toMatchObject({ subscription_id: 'sub-1', status: 'pending' });
    expect(Date.parse(reauth.expires_at)).toBeGreaterThan(effective);
    expect(emailDispatcher.send).toHaveBeenCalledTimes(1);
    const mail = emailDispatcher.send.mock.calls[0][0];
    expect(mail.to).toBe('ana@example.com');
    expect(mail.html).toContain('1 USDC');
    expect(mail.html).toContain('1.2 USDC');
    expect(mail.html).toContain(`/price-change/${reauth.token}`);
    expect(db.tables.plan_price_schedules[0].status).toBe('notified');

    // A second run reuses the request
    await createPriceIndexationWorker({ supabase: db, now, emailDispatcher }).notifySchedule({ ...db.tables.plan_price_schedules[0], status: 'scheduled' });
    expect(db.tables.plan_price_reauthorizations).toHaveLength(1);
  });

  it('notifies a subscriber without an email address through the merchant webhook only', async () => {
    const db = seed({ email: null });
    const { emailDispatcher } = await notify(db);
    expect(emailDispatcher.send).not.toHaveBeenCalled();
    expect(db.tables.plan_price_reauthorizations).toHaveLength(1);
  });

  describe('approved request', () => {
    it('shows old and new price and the date, and is authorized only after the vault charges the new price', async () => {
      const db = seed();
      const { reauth } = await notify(db);
      // Last payment 10 days ago: the next one, at day 20, is still before the effective date
      const chain = createChain({ lastPullMs: nowMs - 10 * DAY });
      const approvals = createPriceChangeApprovals({ getSorobanServer: () => chain.server, now });
      const app = buildApp(db, { approvals });

      const page = await request(app).get(`/price-reauthorizations/${reauth.token}`);
      expect(page.status).toBe(200);
      expect(page.body).toMatchObject({
        status: 'pending',
        current_usdc_amount: String(OLD_PRICE),
        new_usdc_amount: String(NEW_PRICE),
        effective_date: new Date(effective).toISOString(),
        merchant: { name: 'Acme', wallet_address: MERCHANT },
        plan: { name: 'Pro' },
      });
      expect(page.body.signing.open).toBe(false);

      // Signing now would make the payment due before the effective date cost more
      const early = await request(app).post(`/price-reauthorizations/${reauth.token}/prepare`);
      expect(early.status).toBe(409);
      expect(early.body.code).toBe('too_early');

      // After that payment, signing opens
      chain.lastPull = Math.floor((nowMs + 20 * DAY) / 1000);
      nowMs += 21 * DAY;
      const prepared = await request(app).post(`/price-reauthorizations/${reauth.token}/prepare`);
      expect(prepared.status).toBe(200);
      expect(prepared.body.transactions.map((t) => t.purpose)).toEqual(['allowance', 'vault_terms']);
      const [allowance, terms] = prepared.body.transactions.map((t) => TransactionBuilder.fromXDR(t.transaction_xdr, Networks.TESTNET));
      expect(allowance.source).toBe(CUSTOMER);
      expect(allowance.operations[0].func.invokeContract.functionName.toString()).toBe('approve');
      const call = terms.operations[0].func.invokeContract;
      expect(call.functionName.toString()).toBe('update_vault_terms');
      expect(StrKey.encodeContract(call.contractAddress.contractId.value)).toBe(CONTRACT_ID);
      expect(Address.fromScVal(call.args[0]).toString()).toBe(CUSTOMER);
      expect(Address.fromScVal(call.args[1]).toString()).toBe(MERCHANT);
      expect(scValToNative(call.args[2])).toBe(BigInt(NEW_PRICE));
      expect(BigInt(terms.sequence)).toBe(BigInt(allowance.sequence) + 1n);

      // Not signed yet: nothing changes
      const unsigned = await request(app).post(`/price-reauthorizations/${reauth.token}/authorize`).send({});
      expect(unsigned.status).toBe(409);
      expect(unsigned.body.code).toBe('vault_not_updated');
      expect(db.tables.plan_price_reauthorizations[0].status).toBe('pending');

      // Submitted but not in a ledger yet
      const hash = 'ab'.repeat(32);
      const inflight = await request(app).post(`/price-reauthorizations/${reauth.token}/authorize`).send({ tx_hash: hash });
      expect(inflight.status).toBe(202);

      // Confirmed on-chain
      chain.amount = NEW_PRICE;
      const ok = await request(app).post(`/price-reauthorizations/${reauth.token}/authorize`).send({ tx_hash: hash });
      expect(ok.status).toBe(200);
      expect(db.tables.plan_price_reauthorizations[0]).toMatchObject({ status: 'authorized', transaction_hash: hash });
      expect(String(db.tables.subscriptions[0].agreed_usdc_amount)).toBe(String(NEW_PRICE));
      expect(db.tables.audit_logs.some((row) => row.action === 'subscription.price_change_reauthorized')).toBe(true);

      // Repeating is safe
      const again = await request(app).post(`/price-reauthorizations/${reauth.token}/authorize`).send({});
      expect(again.status).toBe(200);
    });

    it('reports a failed approval transaction and keeps the old price', async () => {
      const db = seed();
      const { reauth } = await notify(db);
      const chain = createChain({ lastPullMs: nowMs });
      chain.txStatus = 'FAILED';
      const approvals = createPriceChangeApprovals({ getSorobanServer: () => chain.server, now });
      const res = await approvals.confirm(db, reauth.token, { txHash: 'cd'.repeat(32) });
      expect(res.status).toBe(422);
      expect(db.tables.plan_price_reauthorizations[0].status).toBe('pending');
      expect(db.tables.subscriptions[0].agreed_usdc_amount).toBe(OLD_PRICE);
    });

    it('refuses to change a vault that also pays for another plan of the merchant (#481)', async () => {
      const db = seed();
      db.tables.plans.push({ id: 'plan-3', merchant_id: 'merch-1', name: 'Add-on', usdc_amount: 1, interval_seconds: INTERVAL });
      db.tables.subscriptions.push({ id: 'sub-3', plan_id: 'plan-3', status: 'active', customer_wallet_address: CUSTOMER });
      const { reauth } = await notify(db);
      nowMs = effective;
      const chain = createChain({ lastPullMs: nowMs - DAY });
      const res = await createPriceChangeApprovals({ getSorobanServer: () => chain.server, now }).prepare(db, reauth.token);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('shared_vault');
    });
  });

  describe('ignored request', () => {
    const runPastDeadline = async (db) => {
      nowMs = Date.parse(db.tables.plan_price_reauthorizations[0].expires_at) + 1000;
      return createPriceIndexationWorker({ supabase: db, now, emailDispatcher: mailer(), logger: { error: vi.fn() } }).runOnce();
    };

    it('keeps the old price when the merchant chose keep_old_price', async () => {
      const db = seed();
      await notify(db);
      const metrics = await runPastDeadline(db);

      expect(metrics.applied).toBe(2); // both merchants' schedules: the worker is not scoped
      expect(db.tables.plans[0].usdc_amount).toBe(NEW_PRICE); // new subscribers pay the new price
      expect(db.tables.subscriptions[0]).toMatchObject({ status: 'active', agreed_usdc_amount: OLD_PRICE });
      expect(db.tables.plan_price_reauthorizations[0]).toMatchObject({ status: 'expired', resolution: 'kept_old_price' });
    });

    it('stops billing and asks the merchant to close the vault when the merchant chose cancel', async () => {
      const db = seed({ nonResponse: 'cancel' });
      await notify(db);
      const metrics = await runPastDeadline(db);

      expect(metrics.cancelling).toBe(1);
      expect(db.tables.subscriptions[0]).toMatchObject({
        status: 'cancelling', cancellation_previous_status: 'active', cancellation_reason: 'price_change_not_accepted',
      });
      expect(db.tables.plan_price_reauthorizations[0].resolution).toBe('cancelled');
    });

    it('never cancels a customer who did not get the full notice', async () => {
      const db = seed({ nonResponse: 'cancel' });
      nowMs = effective - 10 * DAY; // the worker was down: notice went out 10 days before
      await notify(db);
      expect(hadFullNotice(db.tables.plan_price_schedules[0], db.tables.plan_price_reauthorizations[0].customer_notified_at)).toBe(false);
      await runPastDeadline(db);

      expect(db.tables.subscriptions[0].status).toBe('active');
      expect(db.tables.plan_price_reauthorizations[0].resolution).toBe('kept_old_price');
    });
  });

  describe('expired request', () => {
    it('can no longer be approved', async () => {
      const db = seed();
      const { reauth } = await notify(db);
      nowMs = Date.parse(reauth.expires_at) + 1000;
      const chain = createChain({ amount: NEW_PRICE, lastPullMs: nowMs - DAY });
      const approvals = createPriceChangeApprovals({ getSorobanServer: () => chain.server, now });

      expect((await approvals.prepare(db, reauth.token)).status).toBe(410);
      expect((await approvals.confirm(db, reauth.token)).status).toBe(410);
      expect((await approvals.describe(db, reauth.token)).body.status).toBe('expired');
      expect(db.tables.plan_price_reauthorizations[0].status).toBe('pending');
    });

    it('stops working when the merchant withdraws the change', async () => {
      const db = seed();
      const { reauth } = await notify(db);
      const res = await request(buildApp(db)).delete('/price-schedules/sched-1');
      expect(res.status).toBe(200);
      expect(db.tables.plan_price_reauthorizations[0]).toMatchObject({ status: 'expired', resolution: 'kept_old_price' });
      const chain = createChain({ lastPullMs: nowMs });
      expect((await createPriceChangeApprovals({ getSorobanServer: () => chain.server, now }).confirm(db, reauth.token)).status).toBe(410);
    });
  });

  it('POST /price-schedules/process handles only the caller\'s own schedules', async () => {
    const db = seed();
    const worker = createPriceIndexationWorker({ supabase: db, now, emailDispatcher: mailer(), logger: { error: vi.fn() } });
    const res = await request(buildApp(db, { merchantId: 'merch-2', worker })).post('/price-schedules/process');
    expect(res.status).toBe(200);
    expect(db.tables.plan_price_schedules.find((s) => s.id === 'sched-2').status).toBe('notified');
    expect(db.tables.plan_price_schedules.find((s) => s.id === 'sched-1').status).toBe('scheduled');
    expect(db.tables.plan_price_reauthorizations).toHaveLength(0); // merch-2 has no subscribers
  });

  it('opens signing only once the next old-price payment falls on or after the effective date', () => {
    const eff = Date.parse('2026-04-01T00:00:00Z');
    const vault = (lastMs) => ({ lastPullTimestamp: Math.floor(lastMs / 1000), intervalSeconds: INTERVAL });
    expect(signingWindow(vault(eff - 40 * DAY), eff, new Date(eff - 20 * DAY)).open).toBe(false);
    expect(signingWindow(vault(eff - 20 * DAY), eff, new Date(eff - 19 * DAY)).open).toBe(true);
    expect(signingWindow({ lastPullTimestamp: 0, intervalSeconds: INTERVAL }, eff, new Date(eff - DAY)).open).toBe(false);
    expect(signingWindow(vault(eff - 40 * DAY), eff, new Date(eff)).open).toBe(true);
  });
});
