import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Keypair, StrKey, Account, Address, xdr, nativeToScVal } from '@stellar/stellar-sdk';
import portal from '../customer-portal.js';
import { createRecurringPullWorker, vaultIdFor } from '../recurring-pulls.js';

// #489 / #490: past-due customers can see why a payment failed, retry it
// through the recurring pull worker, or cancel; and they can no longer set
// their own price, only switch to another plan of the same merchant.
const SESSION_SECRET = 'a-long-random-testing-key-that-is-over-32-bytes';
const alice = Keypair.random();
const ALICE = alice.publicKey();
const BOB = Keypair.random().publicKey();
const MERCHANT = Keypair.random().publicKey();
const OTHER_MERCHANT = Keypair.random().publicKey();
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN_ID = StrKey.encodeContract(Buffer.alloc(32, 9));
const SID = '00000000-0000-4000-8000-0000000000aa';
const SUB_ACTIVE = '00000000-0000-4000-8000-000000000001';
const SUB_PAST_DUE = '00000000-0000-4000-8000-000000000002';
const SUB_BOB = '00000000-0000-4000-8000-000000000003';
const PLAN_A = '00000000-0000-4000-8000-0000000000a1';
const PLAN_B = '00000000-0000-4000-8000-0000000000b1';
const PLAN_OTHER = '00000000-0000-4000-8000-0000000000c1';
const DUE = '2026-12-01T00:00:00.000Z';
const AMOUNT = 1000000000n;

const merchantRow = { id: 'm-1', name: 'Acme', wallet_address: MERCHANT };
const planA = { id: PLAN_A, merchant_id: 'm-1', name: 'Pro', usdc_amount: Number(AMOUNT), interval_seconds: 2592000, currency: 'USDC', created_at: '2026-01-01', merchants: merchantRow };
const planB = { id: PLAN_B, merchant_id: 'm-1', name: 'Lite', usdc_amount: 500000000, interval_seconds: 2592000, currency: 'USDC', created_at: '2026-01-02', merchants: merchantRow };
const planOther = { id: PLAN_OTHER, merchant_id: 'm-2', name: 'Other', usdc_amount: 1, interval_seconds: 2592000, currency: 'USDC', created_at: '2026-01-03', merchants: { id: 'm-2', name: 'Other', wallet_address: OTHER_MERCHANT } };

// Supabase fake. Embedded relations are resolved from the plans table.
function fakeDb() {
    const rows = {
        customer_portal_sessions: [{ id: SID, wallet_address: ALICE, revoked_at: null, expires_at: '2999-01-01T00:00:00Z' }],
        plans: [planA, planB, planOther],
        subscriptions: [
            { id: SUB_ACTIVE, plan_id: PLAN_A, status: 'active', customer_wallet_address: ALICE, next_billing_date: '2027-01-01T00:00:00.000Z', created_at: '2026-10-01T00:00:00Z', metadata: {} },
            {
                id: SUB_PAST_DUE, plan_id: PLAN_A, status: 'past_due', customer_wallet_address: ALICE, next_billing_date: DUE,
                created_at: '2026-10-02T00:00:00Z', retry_count: 0, next_dunning_retry_at: '2026-12-02T00:00:00.000Z',
                last_failure: { code: 'insufficient_balance', message: 'balance too low', occurred_at: '2026-12-01T00:05:00Z' }, metadata: {},
            },
            { id: SUB_BOB, plan_id: PLAN_A, status: 'past_due', customer_wallet_address: BOB, next_billing_date: DUE, created_at: '2026-10-03T00:00:00Z', metadata: {} },
            { id: '00000000-0000-4000-8000-000000000004', plan_id: PLAN_A, status: 'cancelled', customer_wallet_address: ALICE, next_billing_date: DUE, created_at: '2026-09-01T00:00:00Z', metadata: {} },
        ],
    };
    const withRelations = (table, row) => {
        if (table !== 'subscriptions') return row;
        const plan = rows.plans.find((p) => p.id === row.plan_id);
        return { ...row, plans: plan };
    };
    const from = (table) => {
        const predicates = [];
        let updates = null;
        const matching = () => rows[table].filter((row) => predicates.every((fn) => fn(row)));
        const apply = () => {
            const found = matching();
            if (updates) found.forEach((row) => Object.assign(row, updates));
            return found.map((row) => withRelations(table, row));
        };
        const query = {
            select: () => query,
            eq: (key, value) => { predicates.push((row) => row[key] === value); return query; },
            in: (key, values) => { predicates.push((row) => values.includes(row[key])); return query; },
            is: (key, value) => { predicates.push((row) => (row[key] ?? null) === value); return query; },
            gt: (key, value) => { predicates.push((row) => row[key] > value); return query; },
            order: () => query,
            range: () => query,
            update: (value) => { updates = value; return query; },
            insert: (row) => { rows[table].push(row); return Promise.resolve({ error: null }); },
            maybeSingle: async () => ({ data: apply()[0] || null, error: null }),
            then: (resolve, reject) => Promise.resolve({ data: apply(), error: null }).then(resolve, reject),
        };
        return query;
    };
    return { rows, from };
}

const vaultScVal = (amount = AMOUNT) => {
    const entry = (key, val) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
    return xdr.ScVal.scvMap([
        entry('amount_per_interval', nativeToScVal(amount, { type: 'i128' })),
        entry('interval_seconds', nativeToScVal(2592000n, { type: 'u64' })),
        entry('token', new Address(TOKEN_ID).toScVal()),
    ]);
};

// Soroban RPC fake: answers get_vault / balance / allowance simulations.
function fakeSoroban(chain) {
    const prepared = [];
    return {
        prepared,
        getAccount: async (wallet) => new Account(wallet, '100'),
        getLatestLedger: async () => ({ sequence: 1000 }),
        prepareTransaction: async (tx) => {
            const method = String(tx.operations[0].func.invokeContract.functionName);
            if (method === 'switch_vault_plan' && chain.rejectSwitch) throw new Error('HostError: plan not active');
            prepared.push(method);
            return tx;
        },
        simulateTransaction: async (tx) => {
            const method = String(tx.operations[0].func.invokeContract.functionName);
            const retval = {
                get_vault: () => (chain.vault === null ? xdr.ScVal.scvVoid() : vaultScVal(chain.vaultAmount)),
                balance: () => nativeToScVal(chain.balance, { type: 'i128' }),
                allowance: () => nativeToScVal(chain.allowance, { type: 'i128' }),
            }[method]();
            return { transactionData: {}, result: { retval } };
        },
    };
}

// Worker store over the same fake database, mirroring the SQL functions.
function workerStore(db, { clock }) {
    const executions = new Map();
    const key = (vaultId, billingCycle) => `${vaultId}|${billingCycle}`;
    const sub = (id) => db.rows.subscriptions.find((row) => row.id === id);
    return {
        executions,
        key,
        listDueSubscriptions: async () => [],
        getSubscriptionForPull: async (id) => {
            const row = sub(id);
            if (!row || !['active', 'past_due'].includes(row.status)) return null;
            const plan = db.rows.plans.find((p) => p.id === row.plan_id);
            return { ...row, plans: plan };
        },
        getCycle: async ({ vaultId, billingCycle }) => executions.get(key(vaultId, billingCycle)) ?? null,
        rearmFailedCycle: async ({ vaultId, billingCycle, subscriptionId, expectedTransactionHash, clearTransactionHash, minIntervalSeconds }) => {
            const existing = executions.get(key(vaultId, billingCycle));
            const now = clock();
            if (!existing) {
                executions.set(key(vaultId, billingCycle), { subscription_id: subscriptionId, state: 'retry', attempt_count: 0, transaction_hash: null, customer_retry_requested_at: now });
                return { outcome: 'rearmed', retryAfterSeconds: 0 };
            }
            if (existing.state !== 'failed' || (existing.transaction_hash ?? null) !== (expectedTransactionHash ?? null)) return { outcome: 'conflict', retryAfterSeconds: 0 };
            if (existing.customer_retry_requested_at && existing.customer_retry_requested_at + minIntervalSeconds * 1000 > now) {
                return { outcome: 'rate_limited', retryAfterSeconds: Math.ceil((existing.customer_retry_requested_at + minIntervalSeconds * 1000 - now) / 1000) };
            }
            Object.assign(existing, { state: 'retry', attempt_count: 0, customer_retry_requested_at: now, transaction_hash: clearTransactionHash ? null : existing.transaction_hash });
            return { outcome: 'rearmed', retryAfterSeconds: 0 };
        },
        claimCycle: async ({ vaultId, billingCycle }) => {
            const execution = executions.get(key(vaultId, billingCycle));
            if (!execution || execution.state !== 'retry') return { claimed: false, attemptCount: 0, transactionHash: null };
            execution.state = 'processing';
            if (!execution.transaction_hash) execution.attempt_count += 1;
            return { claimed: true, attemptCount: execution.attempt_count, transactionHash: execution.transaction_hash };
        },
        saveTransactionHash: async (claim, hash) => { executions.get(key(claim.vaultId, claim.billingCycle)).transaction_hash = hash; },
        retryCycle: async (claim) => { executions.get(key(claim.vaultId, claim.billingCycle)).state = 'retry'; },
        settleCycle: async (claim, { transactionHash, nextBillingDate }) => {
            Object.assign(executions.get(key(claim.vaultId, claim.billingCycle)), { state: 'settled', transaction_hash: transactionHash });
            Object.assign(sub(claim.subscriptionId), { status: 'active', next_billing_date: nextBillingDate.toISOString(), last_failure: null });
        },
        failCycle: async (claim, { transactionHash }) => {
            Object.assign(executions.get(key(claim.vaultId, claim.billingCycle)), { state: 'failed', transaction_hash: transactionHash ?? null });
        },
    };
}

let db, chain, soroban, store, relayer, worker, clockMs, app, statusOf;
const token = () => portal.signSession(ALICE, SID);
const auth = () => ({ Authorization: `Bearer ${token()}` });

function buildApp({ withWorker = true } = {}) {
    app = express();
    app.use(express.json());
    portal.registerCustomerPortalRoutes(app, () => db, () => soroban, {
        getRecurringPullWorker: () => (withWorker ? worker : null),
    });
}

beforeEach(() => {
    process.env.CUSTOMER_PORTAL_JWT_SECRET = SESSION_SECRET;
    process.env.ORBIT_CONTRACT_ID = CONTRACT_ID;
    db = fakeDb();
    chain = { vault: true, vaultAmount: AMOUNT, balance: AMOUNT * 2n, allowance: AMOUNT * 2n, rejectSwitch: false };
    soroban = fakeSoroban(chain);
    clockMs = Date.parse('2026-12-03T00:00:00Z');
    store = workerStore(db, { clock: () => clockMs });
    relayer = {
        preparePullAuthorization: vi.fn(async () => ({ authEntryXdr: 'unsigned', validUntilLedger: 900 })),
        verifyPullAuthorization: vi.fn(async () => 'verified'),
        relayPull: vi.fn(async ({ onSubmitted, confirm }) => {
            await onSubmitted({ txHash: 'new-tx' });
            const confirmation = await confirm({}, 'new-tx');
            return { status: confirmation.status, txHash: 'new-tx' };
        }),
    };
    statusOf = vi.fn(async () => 'FAILED');
    worker = createRecurringPullWorker({
        store, relayer,
        signer: { signPullAuthorization: vi.fn(async () => 'signed') },
        contractId: CONTRACT_ID,
        networkPassphrase: 'test',
        waitForTransaction: vi.fn(async () => ({ status: 'SUCCESS' })),
        settle: vi.fn(async () => {}),
        getTransactionStatus: statusOf,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        now: () => new Date(clockMs),
    });
    buildApp();
});
afterEach(() => {
    delete process.env.CUSTOMER_PORTAL_JWT_SECRET;
    delete process.env.ORBIT_CONTRACT_ID;
});

const cycleKey = () => store.key(vaultIdFor(ALICE, MERCHANT), DUE);
const failCycle = (fields = {}) => store.executions.set(cycleKey(), {
    subscription_id: SUB_PAST_DUE, state: 'failed', attempt_count: 4, transaction_hash: null, customer_retry_requested_at: null, ...fields,
});

describe('portal subscription list (#490)', () => {
    it('lists active and past-due subscriptions with the failure reason and access deadline', async () => {
        const res = await request(app).get('/customer-portal/subscriptions').set(auth());
        expect(res.status).toBe(200);
        expect(res.body.subscriptions.map((s) => s.id).sort()).toEqual([SUB_ACTIVE, SUB_PAST_DUE]);
        const pastDue = res.body.subscriptions.find((s) => s.id === SUB_PAST_DUE);
        expect(pastDue.status).toBe('past_due');
        expect(pastDue.failure).toMatchObject({ code: 'insufficient_balance', occurred_at: '2026-12-01T00:05:00Z' });
        expect(pastDue.failure.reason).toMatch(/balance/i);
        // Default workflow (#488): steps on day 1, 3, 5 and 7 after the failure. The
        // next step (day 1) is due 2026-12-02, so the final attempt runs 2026-12-08.
        expect(pastDue.access_ends_at).toBe('2026-12-08T00:00:00.000Z');
        const active = res.body.subscriptions.find((s) => s.id === SUB_ACTIVE);
        expect(active.failure).toBeNull();
        expect(active.access_ends_at).toBeNull();
    });
});

describe('portal plan changes (#489)', () => {
    it('no longer accepts a customer-chosen amount', async () => {
        const res = await request(app).post('/customer-portal/modify').set(auth())
            .send({ subscription_id: SUB_ACTIVE, amount_usdc: 0.0000001 });
        expect(res.status).toBe(404);
        expect(soroban.prepared).not.toContain('update_vault_terms');
    });

    it('offers only the same merchant\'s other plans', async () => {
        const res = await request(app).get(`/customer-portal/subscriptions/${SUB_ACTIVE}/plans`).set(auth());
        expect(res.status).toBe(200);
        expect(res.body.plans.map((p) => p.id)).toEqual([PLAN_B]);
        expect(res.body.plans[0]).toEqual({ id: PLAN_B, name: 'Lite', amount_usdc_units: '500000000', interval_seconds: 2592000, currency: 'USDC' });
    });

    it('refuses a plan of another merchant and another wallet\'s subscription', async () => {
        const foreign = await request(app).post('/customer-portal/change-plan').set(auth())
            .send({ subscription_id: SUB_ACTIVE, plan_id: PLAN_OTHER });
        expect(foreign.status).toBe(404);
        const notMine = await request(app).post('/customer-portal/change-plan').set(auth())
            .send({ subscription_id: SUB_BOB, plan_id: PLAN_B });
        expect(notMine.status).toBe(404);
        expect(soroban.prepared).toEqual([]);
    });

    it('prepares switch_vault_plan and records the pending plan change', async () => {
        const res = await request(app).post('/customer-portal/change-plan').set(auth())
            .send({ subscription_id: SUB_ACTIVE, plan_id: PLAN_B });
        expect(res.status).toBe(200);
        expect(soroban.prepared).toEqual(['switch_vault_plan']);
        expect(typeof res.body.transaction_xdr).toBe('string');
        const row = db.rows.subscriptions.find((s) => s.id === SUB_ACTIVE);
        expect(row.metadata.pending_plan_change.plan_id).toBe(PLAN_B);
        // The billed plan only changes once the reconciler sees the new terms on-chain.
        expect(row.plan_id).toBe(PLAN_A);
    });

    it('reports a plan the contract refuses without recording it', async () => {
        chain.rejectSwitch = true;
        const res = await request(app).post('/customer-portal/change-plan').set(auth())
            .send({ subscription_id: SUB_ACTIVE, plan_id: PLAN_B });
        expect(res.status).toBe(409);
        expect(db.rows.subscriptions.find((s) => s.id === SUB_ACTIVE).metadata.pending_plan_change).toBeUndefined();
    });
});

describe('portal payment retry (#490)', () => {
    it('tells the customer what is missing and offers a new approval', async () => {
        chain.balance = AMOUNT - 100n;
        chain.allowance = 0n;
        const res = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(402);
        expect(res.body).toMatchObject({
            code: 'insufficient_funds',
            required_amount: AMOUNT.toString(),
            balance_shortfall: '100',
            allowance_shortfall: AMOUNT.toString(),
            token: TOKEN_ID,
        });
        expect(res.body.approval.transaction_xdr).toEqual(expect.any(String));
        expect(res.body.approval.amount).toBe((AMOUNT * 12n).toString());
        expect(res.body.approval.expiration_ledger).toBeGreaterThan(1000);
        expect(soroban.prepared).toEqual(['approve']);
        expect(relayer.relayPull).not.toHaveBeenCalled();
    });

    it('asks only for funds when the allowance is already enough', async () => {
        chain.balance = 0n;
        const res = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(402);
        expect(res.body.allowance_shortfall).toBe('0');
        expect(res.body.approval).toBeNull();
    });

    it('requests a pull from the worker once funds are there, and the subscription becomes active', async () => {
        failCycle();
        const res = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'settled', transaction_hash: 'new-tx' });
        expect(relayer.relayPull).toHaveBeenCalledTimes(1);
        expect(db.rows.subscriptions.find((s) => s.id === SUB_PAST_DUE).status).toBe('active');
        const list = await request(app).get('/customer-portal/subscriptions').set(auth());
        expect(list.body.subscriptions.find((s) => s.id === SUB_PAST_DUE).failure).toBeNull();
    });

    it('limits how often a cycle can be retried', async () => {
        relayer.relayPull.mockImplementationOnce(async ({ onSubmitted, confirm }) => {
            await onSubmitted({ txHash: 'failed-tx' });
            return { status: 'FAILED', txHash: 'failed-tx' };
        });
        failCycle();
        const first = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(first.status).toBe(502);
        clockMs += 60 * 1000;
        const second = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(second.status).toBe(429);
        expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
        expect(relayer.relayPull).toHaveBeenCalledTimes(1);
        clockMs += 15 * 60 * 1000;
        const third = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(third.status).toBe(200);
        expect(relayer.relayPull).toHaveBeenCalledTimes(2);
    });

    it('never pulls a cycle twice when its earlier transaction actually succeeded', async () => {
        failCycle({ transaction_hash: 'landed-tx' });
        statusOf.mockResolvedValue('SUCCESS');
        const res = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(200);
        expect(res.body.transaction_hash).toBe('landed-tx');
        expect(relayer.relayPull).not.toHaveBeenCalled();
        expect(db.rows.subscriptions.find((s) => s.id === SUB_PAST_DUE).status).toBe('active');
    });

    it('refuses while the earlier transaction outcome is unknown', async () => {
        failCycle({ transaction_hash: 'unknown-tx' });
        statusOf.mockResolvedValue('NOT_FOUND');
        const res = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(202);
        expect(relayer.relayPull).not.toHaveBeenCalled();
    });

    it('does not retry an active subscription or another wallet\'s subscription', async () => {
        expect((await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_ACTIVE })).status).toBe(409);
        expect((await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_BOB })).status).toBe(404);
    });

    it('explains when automatic retries are not enabled', async () => {
        buildApp({ withWorker: false });
        const res = await request(app).post('/customer-portal/retry').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(503);
    });
});

describe('portal cancellation (#490)', () => {
    it('prepares cancellation for a past-due subscription', async () => {
        const res = await request(app).post('/customer-portal/cancel').set(auth()).send({ subscription_id: SUB_PAST_DUE });
        expect(res.status).toBe(200);
        expect(soroban.prepared).toEqual(['cancel_vault']);
    });

    it('still refuses a cancelled subscription', async () => {
        const res = await request(app).post('/customer-portal/cancel').set(auth())
            .send({ subscription_id: '00000000-0000-4000-8000-000000000004' });
        expect(res.status).toBe(409);
    });
});
