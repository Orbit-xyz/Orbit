import { describe, it, expect, vi } from 'vitest';
import { Keypair, StrKey, Address, xdr, nativeToScVal } from '@stellar/stellar-sdk';
import { createRecurringPullWorker } from '../recurring-pulls.js';
import { createReconciler } from '../reconciliation.js';
import { compareVaultTerms } from '../vault-terms.js';

// #489: billing and the reconciler compare the on-chain vault with the plan.
const USER = Keypair.random().publicKey();
const MERCHANT = Keypair.random().publicKey();
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
const PLAN_PRICE = 1000000000;
const INTERVAL = 2592000;

const plan = { id: 'plan-pro', merchant_id: 'm-1', usdc_amount: PLAN_PRICE, interval_seconds: INTERVAL, currency: 'USDC',
    merchants: { id: 'm-1', wallet_address: MERCHANT } };
const subscription = (overrides = {}) => ({
    id: 'sub-1', plan_id: 'plan-pro', status: 'active', customer_wallet_address: USER,
    next_billing_date: '2026-12-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', metadata: {},
    plans: plan, ...overrides,
});

describe('recurring pull worker vault terms check (#489)', () => {
    const build = (comparison) => {
        const store = {
            listDueSubscriptions: vi.fn(async () => [subscription()]),
            claimCycle: vi.fn(async () => ({ claimed: true, attemptCount: 1, transactionHash: null })),
            saveTransactionHash: vi.fn(), retryCycle: vi.fn(), settleCycle: vi.fn(), failCycle: vi.fn(),
        };
        const relayer = {
            preparePullAuthorization: vi.fn(async () => ({ authEntryXdr: 'e', validUntilLedger: 1 })),
            verifyPullAuthorization: vi.fn(async () => 'v'),
            relayPull: vi.fn(async () => ({ status: 'SUCCESS', txHash: 'tx' })),
        };
        const onTermsMismatch = vi.fn(async () => {});
        const verifyVaultTerms = vi.fn(async () => comparison);
        const worker = createRecurringPullWorker({
            store, relayer, signer: { signPullAuthorization: vi.fn(async () => 's') },
            contractId: CONTRACT_ID, networkPassphrase: 'test',
            waitForTransaction: vi.fn(async () => ({ status: 'SUCCESS' })), settle: vi.fn(),
            verifyVaultTerms, onTermsMismatch,
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        return { worker, store, relayer, onTermsMismatch, verifyVaultTerms };
    };

    it('does not pull a vault whose price was lowered, and reports it', async () => {
        const lowered = compareVaultTerms({ vault: { amountPerInterval: '1', intervalSeconds: INTERVAL, token: TOKEN }, sub: {}, plan });
        const { worker, store, relayer, onTermsMismatch } = build(lowered);
        const [result] = await worker.runOnce();
        expect(result).toMatchObject({ status: 'blocked', reason: 'vault_terms_mismatch' });
        expect(store.claimCycle).not.toHaveBeenCalled();
        expect(relayer.relayPull).not.toHaveBeenCalled();
        expect(onTermsMismatch).toHaveBeenCalledWith(expect.objectContaining({ comparison: lowered }));
    });

    it('pulls a vault that matches its plan', async () => {
        const matching = compareVaultTerms({ vault: { amountPerInterval: String(PLAN_PRICE), intervalSeconds: INTERVAL, token: TOKEN }, sub: {}, plan });
        const { worker, relayer, onTermsMismatch } = build(matching);
        const [result] = await worker.runOnce();
        expect(result.status).toBe('settled');
        expect(relayer.relayPull).toHaveBeenCalledTimes(1);
        expect(onTermsMismatch).not.toHaveBeenCalled();
    });

    it('does not pull when the vault cannot be read', async () => {
        const { worker, relayer, verifyVaultTerms, onTermsMismatch } = build(null);
        verifyVaultTerms.mockRejectedValueOnce(new Error('get_vault simulation failed'));
        const [result] = await worker.runOnce();
        expect(result.status).toBe('error');
        expect(relayer.relayPull).not.toHaveBeenCalled();
        expect(onTermsMismatch).not.toHaveBeenCalled();
    });
});

describe('reconciler vault terms check (#489)', () => {
    const vaultScVal = (amount) => {
        const entry = (key, val) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
        return xdr.ScVal.scvMap([
            entry('amount_per_interval', nativeToScVal(BigInt(amount), { type: 'i128' })),
            entry('interval_seconds', nativeToScVal(BigInt(INTERVAL), { type: 'u64' })),
            entry('last_pull_timestamp', nativeToScVal(0n, { type: 'u64' })),
            entry('token', new Address(TOKEN).toScVal()),
        ]);
    };
    const server = (amount) => ({
        getLatestLedger: vi.fn(async () => ({ sequence: 1000 })),
        getEvents: vi.fn(async () => ({ events: [], cursor: 'c', latestLedger: 1000 })),
        simulateTransaction: vi.fn(async () => ({ transactionData: {}, result: { retval: vaultScVal(amount) } })),
    });
    const memoryStore = (rows, plans = {}) => {
        const store = {
            rows,
            reports: [],
            listSubscriptions: vi.fn(async ({ offset, limit }) => rows.filter((r) => ['active', 'past_due'].includes(r.status)).slice(offset, offset + limit)),
            findSubscriptionsByVault: vi.fn(async () => []),
            updateSubscription: vi.fn(async (id, fields) => Object.assign(rows.find((r) => r.id === id), fields)),
            withSubscriptionLock: vi.fn(async (id, fn) => { await fn(); return { skipped: false }; }),
            loadEventCursor: vi.fn(async () => null),
            saveEventCursor: vi.fn(async () => {}),
            getMerchantPlan: vi.fn(async (id, merchantId) => (plans[id]?.merchant_id === merchantId ? plans[id] : null)),
            // Mirrors reportVaultTermsMismatch: idempotent per vault fingerprint.
            reportTermsMismatch: vi.fn(async (sub, comparison) => {
                const row = rows.find((r) => r.id === sub.id);
                if (row.status === 'past_due' && row.last_failure?.fingerprint === comparison.fingerprint) return { reported: false };
                Object.assign(row, { status: 'past_due', last_failure: { code: 'vault_terms_mismatch', fingerprint: comparison.fingerprint } });
                store.reports.push(comparison);
                return { reported: true };
            }),
        };
        return store;
    };
    const build = (store, amount) => createReconciler({
        store, server: server(amount), contractId: CONTRACT_ID, expectedToken: TOKEN,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, now: () => Date.parse('2026-12-10T00:00:00Z'),
    });

    it('reports a lowered vault price to the merchant once', async () => {
        const store = memoryStore([subscription()]);
        const reconciler = build(store, 1);
        const first = await reconciler.runOnce();
        expect(first.terms_mismatches).toBe(1);
        expect(store.rows[0].status).toBe('past_due');
        const second = await reconciler.runOnce();
        expect(second.terms_mismatches).toBe(0);
        expect(store.reports).toHaveLength(1);
    });

    it('does not report a valid coupon discount', async () => {
        const store = memoryStore([subscription({
            coupon_id: 'c-1', promotion_onchain_verified: true, promotion_discounted_amount: 800000000,
            promotion_currency: 'USDC', promotion_expires_at: '2027-06-01T00:00:00Z',
        })]);
        const metrics = await build(store, 800000000).runOnce();
        expect(metrics.terms_mismatches).toBe(0);
        expect(store.reportTermsMismatch).not.toHaveBeenCalled();
    });

    it('adopts a pending plan change once the vault carries that plan\'s terms', async () => {
        const lite = { id: 'plan-lite', merchant_id: 'm-1', usdc_amount: 500000000, interval_seconds: INTERVAL, currency: 'USDC' };
        const store = memoryStore([subscription({ metadata: { pending_plan_change: { plan_id: 'plan-lite' } } })], { 'plan-lite': lite });
        const metrics = await build(store, 500000000).runOnce();
        expect(metrics.plan_changes_adopted).toBe(1);
        expect(store.rows[0].plan_id).toBe('plan-lite');
        expect(store.rows[0].metadata.pending_plan_change).toBeUndefined();
        expect(store.reportTermsMismatch).not.toHaveBeenCalled();
    });

    it('does not adopt a pending plan of another merchant', async () => {
        const foreign = { id: 'plan-cheap', merchant_id: 'm-2', usdc_amount: 1, interval_seconds: INTERVAL, currency: 'USDC' };
        const store = memoryStore([subscription({ metadata: { pending_plan_change: { plan_id: 'plan-cheap' } } })], { 'plan-cheap': foreign });
        const metrics = await build(store, 1).runOnce();
        expect(metrics.plan_changes_adopted).toBe(0);
        expect(metrics.terms_mismatches).toBe(1);
        expect(store.rows[0].plan_id).toBe('plan-pro');
    });

    it('resumes billing when the customer restores valid terms', async () => {
        const store = memoryStore([subscription({ status: 'past_due', last_failure: { code: 'vault_terms_mismatch', fingerprint: 'x' } })]);
        await build(store, PLAN_PRICE).runOnce();
        expect(store.rows[0]).toMatchObject({ status: 'active', last_failure: null });
    });
});
