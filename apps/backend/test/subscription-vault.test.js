import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { createRequire } from 'node:module';
import {
    Account, Address, Contract, FeeBumpTransaction, Keypair, Networks, TransactionBuilder, nativeToScVal, xdr,
} from '@stellar/stellar-sdk';
import app from '../index.js';
import { createFakeSupabase } from './fakeSupabase.js';
import { signChallenge } from './helpers.js';

const require = createRequire(import.meta.url);
const {
    verifySubscriptionVault, checkVaultTerms, createSubscriptionActivator, findActiveSubscriptionsWithoutVault,
} = require('../subscription-vault.js');

const ORBIT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const PASSPHRASE = Networks.TESTNET;
const merchant = Keypair.random();
const otherMerchant = Keypair.random();
const PLAN = { id: 'e0b8e99b-5136-4d1d-9351-91a5db4fb056', merchant_id: 'm1', currency: 'USDC', usdc_amount: 100000000, interval_seconds: 2592000 };

// A signed transaction that calls create_vault, as the checkout sends it
const vaultTransaction = ({ customer, merchantWallet = merchant.publicKey(), amount = PLAN.usdc_amount, contract = ORBIT, fn = 'create_vault', feeBump = false }) => {
    let tx = new TransactionBuilder(new Account(customer.publicKey(), '1'), { fee: '100', networkPassphrase: PASSPHRASE })
        .addOperation(new Contract(USDC).call('approve', Address.fromString(customer.publicKey()).toScVal(), Address.fromString(ORBIT).toScVal(), nativeToScVal(1n, { type: 'i128' }), nativeToScVal(1, { type: 'u32' })))
        .addOperation(new Contract(contract).call(fn,
            Address.fromString(customer.publicKey()).toScVal(),
            Address.fromString(merchantWallet).toScVal(),
            Address.fromString(USDC).toScVal(),
            nativeToScVal(BigInt(amount), { type: 'i128' }),
            nativeToScVal(BigInt(PLAN.interval_seconds), { type: 'u64' })))
        .setTimeout(60)
        .build();
    tx.sign(customer);
    if (feeBump) {
        const sponsor = Keypair.random();
        tx = TransactionBuilder.buildFeeBumpTransaction(sponsor, '1000', tx, PASSPHRASE);
        tx.sign(sponsor);
    }
    return { hash: Buffer.from(tx.hash()).toString('hex'), envelopeXdr: tx.toEnvelope().toXDR('base64') };
};

const vaultScVal = ({ amount = PLAN.usdc_amount, interval = PLAN.interval_seconds, token = USDC } = {}) => xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount_per_interval'), val: nativeToScVal(BigInt(amount), { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('interval_seconds'), val: nativeToScVal(BigInt(interval), { type: 'u64' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('last_pull_timestamp'), val: nativeToScVal(0n, { type: 'u64' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('token'), val: Address.fromString(token).toScVal() }),
]);

// Soroban RPC stand-in: transactions by hash and the vaults get_vault returns
function fakeChain() {
    const transactions = new Map();
    const vaults = new Map();
    const chain = {
        down: false,
        transactions,
        vaults,
        addVault(customer, terms = {}, merchantWallet = merchant.publicKey()) { vaults.set(`${customer}:${merchantWallet}`, vaultScVal(terms)); },
        addTransaction({ hash, envelopeXdr }, status = 'SUCCESS') { transactions.set(hash, { status, envelopeXdr }); },
        getTransaction: vi.fn(async (hash) => {
            if (chain.down) throw new Error('connect ECONNREFUSED');
            return transactions.get(hash) ?? { status: 'NOT_FOUND' };
        }),
        simulateTransaction: vi.fn(async (tx) => {
            if (chain.down) throw new Error('connect ECONNREFUSED');
            const call = tx.operations[0].func.invokeContract;
            const [user, merchantWallet] = call.args.map((arg) => Address.fromScVal(arg).toString());
            const vault = vaults.get(`${user}:${merchantWallet}`);
            return { result: { retval: vault ?? xdr.ScVal.scvVoid() }, latestLedger: 1 };
        }),
    };
    return chain;
}

const verifyWith = (server, input) => verifySubscriptionVault({
    server, contractId: ORBIT, networkPassphrase: PASSPHRASE, expectedToken: USDC, merchantWallet: merchant.publicKey(), plan: PLAN, ...input,
});

describe('verifySubscriptionVault (#498)', () => {
    it('verifies a vault created by this customer for this merchant with the plan terms', async () => {
        const customer = Keypair.random();
        const chain = fakeChain();
        const tx = vaultTransaction({ customer });
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey());
        expect(await verifyWith(chain, { customer: customer.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'verified' });
    });

    it('accepts a sponsored (fee-bumped) vault transaction', async () => {
        const customer = Keypair.random();
        const chain = fakeChain();
        const tx = vaultTransaction({ customer, feeBump: true });
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey());
        expect(await verifyWith(chain, { customer: customer.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'verified' });
    });

    it('never verifies a wallet without a vault', async () => {
        const customer = Keypair.random();
        const chain = fakeChain();
        expect(await verifyWith(chain, { customer: customer.publicKey() })).toMatchObject({ state: 'pending', reason: 'vault_not_found' });
    });

    it.each([
        ['another merchant', () => ({ merchantWallet: otherMerchant.publicKey() }), 'wrong_vault_transaction'],
        ['another contract', () => ({ contract: USDC }), 'wrong_vault_transaction'],
        ['another function', () => ({ fn: 'cancel_vault' }), 'wrong_vault_transaction'],
    ])('rejects a vault transaction for %s', async (_label, overrides, code) => {
        const customer = Keypair.random();
        const chain = fakeChain();
        const tx = vaultTransaction({ customer, ...overrides() });
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey());
        expect(await verifyWith(chain, { customer: customer.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'rejected', code });
    });

    it('rejects someone else\'s vault transaction', async () => {
        const victim = Keypair.random();
        const attacker = Keypair.random();
        const chain = fakeChain();
        const tx = vaultTransaction({ customer: victim });
        chain.addTransaction(tx);
        chain.addVault(victim.publicKey());
        expect(await verifyWith(chain, { customer: attacker.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'rejected', code: 'wrong_vault_transaction' });
    });

    it('rejects a vault with other terms', async () => {
        const customer = Keypair.random();
        const chain = fakeChain();
        chain.addVault(customer.publicKey(), { amount: 1 });
        expect(await verifyWith(chain, { customer: customer.publicKey() })).toMatchObject({ state: 'rejected', code: 'vault_terms_mismatch' });
        chain.addVault(customer.publicKey(), { interval: 60 });
        expect(await verifyWith(chain, { customer: customer.publicKey() })).toMatchObject({ state: 'rejected', code: 'vault_terms_mismatch' });
        chain.addVault(customer.publicKey(), { token: ORBIT });
        expect(await verifyWith(chain, { customer: customer.publicKey() })).toMatchObject({ state: 'rejected', code: 'vault_terms_mismatch' });
    });

    it('accepts a coupon vault at the discounted price for a coupon subscription only', async () => {
        const vault = { amountPerInterval: '90000000', intervalSeconds: PLAN.interval_seconds, token: USDC };
        const sub = { coupon_id: 'c1', promotion_discounted_amount: 90000000, promotion_currency: 'USDC' };
        expect(checkVaultTerms({ vault, plan: PLAN, sub, expectedToken: USDC })).toMatchObject({ state: 'verified' });
        expect(checkVaultTerms({ vault, plan: PLAN, sub: {}, expectedToken: USDC })).toMatchObject({ state: 'rejected' });
    });

    it('waits (pending) for a transaction that is not final or an RPC outage, and rejects a failed one', async () => {
        const customer = Keypair.random();
        const chain = fakeChain();
        const tx = vaultTransaction({ customer });
        expect(await verifyWith(chain, { customer: customer.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'pending', reason: 'transaction_not_final' });
        chain.down = true;
        expect(await verifyWith(chain, { customer: customer.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'pending', reason: 'rpc_unavailable' });
        chain.down = false;
        chain.addTransaction(tx, 'FAILED');
        expect(await verifyWith(chain, { customer: customer.publicKey(), vaultTxHash: tx.hash })).toMatchObject({ state: 'rejected', code: 'vault_transaction_failed' });
    });

    it('stays pending when the chain is not configured', async () => {
        expect(await verifySubscriptionVault({ server: fakeChain(), contractId: undefined, customer: 'G', merchantWallet: 'G', plan: PLAN }))
            .toMatchObject({ state: 'pending', reason: 'chain_unconfigured' });
    });
});

describe('POST /subscriptions requires an on-chain vault (#498)', () => {
    let supabase;
    let chain;
    const env = { ...process.env };

    beforeEach(() => {
        process.env.ORBIT_CONTRACT_ID = ORBIT;
        process.env.USDC_CONTRACT_ID = USDC;
        process.env.STELLAR_NETWORK_PASSPHRASE = PASSPHRASE;
        chain = fakeChain();
        app.locals.sorobanServer = chain;
        supabase = app.locals.supabase = createFakeSupabase({
            plans: [{ ...PLAN, merchants: { wallet_address: merchant.publicKey() } }],
            subscriptions: [],
            customer_portal_challenges: [],
            audit_logs: [],
            webhooks: [],
            coupons: [],
        }, { defaults: { subscriptions: () => ({ id: crypto.randomUUID(), created_at: new Date().toISOString() }) } });
        app.locals.rateLimiters.ip.reset();
    });
    afterEach(() => {
        delete app.locals.supabase;
        delete app.locals.sorobanServer;
        for (const key of ['ORBIT_CONTRACT_ID', 'USDC_CONTRACT_ID', 'STELLAR_NETWORK_PASSPHRASE']) {
            if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
        }
    });

    const subscribe = async (customer, extra = {}) => {
        const challenge = await request(app).post('/subscriptions/challenge')
            .send({ plan_id: PLAN.id, customer_wallet_address: customer.publicKey() });
        expect(challenge.status).toBe(201);
        return request(app).post('/subscriptions').send({
            plan_id: PLAN.id, customer_wallet_address: customer.publicKey(), wallet_proof: signChallenge(customer, challenge.body), ...extra,
        });
    };

    it('does not activate a signed request from a wallet without a vault', async () => {
        const res = await subscribe(Keypair.random());
        expect(res.status).toBe(202);
        expect(res.body.subscription.status).toBe('pending_vault');
        expect(res.body.verification).toEqual({ state: 'pending', reason: 'vault_not_found' });
        expect(supabase.tables.subscriptions.filter((s) => s.status === 'active')).toHaveLength(0);
    });

    it('activates a subscription whose vault matches the plan', async () => {
        const customer = Keypair.random();
        const tx = vaultTransaction({ customer });
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey());
        const res = await subscribe(customer, { vault_tx_hash: tx.hash });
        expect(res.status).toBe(201);
        expect(res.body.subscription).toMatchObject({ status: 'active', vault_tx_hash: tx.hash });
        expect(supabase.tables.audit_logs.map((l) => l.action)).toEqual(expect.arrayContaining(['subscription.create', 'subscription.activate']));
    });

    it('rejects a vault for another merchant without storing anything', async () => {
        const customer = Keypair.random();
        const tx = vaultTransaction({ customer, merchantWallet: otherMerchant.publicKey() });
        chain.addTransaction(tx);
        const res = await subscribe(customer, { vault_tx_hash: tx.hash });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('wrong_vault_transaction');
        expect(supabase.tables.subscriptions).toHaveLength(0);
    });

    it('rejects a vault with other terms and releases its hash', async () => {
        const customer = Keypair.random();
        const tx = vaultTransaction({ customer, amount: 1 });
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey(), { amount: 1 });
        const res = await subscribe(customer, { vault_tx_hash: tx.hash });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('vault_terms_mismatch');
        expect(supabase.tables.subscriptions[0]).toMatchObject({ status: 'cancelled', vault_tx_hash: null });
    });

    it('does not accept the same vault transaction for two subscriptions', async () => {
        const customer = Keypair.random();
        const tx = vaultTransaction({ customer });
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey());
        expect((await subscribe(customer, { vault_tx_hash: tx.hash })).status).toBe(201);
        // Someone else replays the public hash
        const replay = await subscribe(Keypair.random(), { vault_tx_hash: tx.hash });
        expect(replay.status).toBe(409);
        expect(replay.body.code).toBe('vault_transaction_used');
        expect(supabase.tables.subscriptions).toHaveLength(1);
    });

    it('keeps a real subscription through a short RPC outage and activates it afterwards', async () => {
        const customer = Keypair.random();
        const tx = vaultTransaction({ customer });
        chain.down = true;
        const res = await subscribe(customer, { vault_tx_hash: tx.hash });
        expect(res.status).toBe(202);
        expect(res.body.verification.reason).toBe('rpc_unavailable');

        // The vault lands and the RPC comes back: the worker activates it once
        chain.down = false;
        chain.addTransaction(tx);
        chain.addVault(customer.publicKey());
        // The fake database does not join; PostgREST returns the plan with the row
        supabase.tables.subscriptions[0].plans = { ...PLAN, merchants: { wallet_address: merchant.publicKey() } };
        expect(await app.locals.subscriptionActivator.processPending()).toMatchObject({ checked: 1, activated: 1 });
        expect(supabase.tables.subscriptions[0].status).toBe('active');
        expect(await app.locals.subscriptionActivator.processPending()).toMatchObject({ checked: 0, activated: 0 });
    });
});

describe('subscription activation side effects (#498)', () => {
    const makeActivator = (supabase, verify, extra = {}) => {
        const dispatchWebhookEvent = vi.fn(async () => {});
        const activator = createSubscriptionActivator({ getSupabase: () => supabase, verify, dispatchWebhookEvent, logger: { error: () => {} }, ...extra });
        return { activator, dispatchWebhookEvent };
    };
    const pendingRow = (extra = {}) => ({
        id: 'sub-1', plan_id: PLAN.id, customer_wallet_address: 'GCUSTOMER', status: 'pending_vault', created_at: new Date().toISOString(),
        plans: { ...PLAN, merchants: { wallet_address: merchant.publicKey() } }, ...extra,
    });

    it('sends subscription.created only on activation, and only once', async () => {
        const supabase = createFakeSupabase({ subscriptions: [pendingRow()] });
        let state = { state: 'pending', reason: 'vault_not_found' };
        const { activator, dispatchWebhookEvent } = makeActivator(supabase, async () => state);
        await activator.processPending();
        expect(dispatchWebhookEvent).not.toHaveBeenCalled();
        state = { state: 'verified' };
        await activator.processPending();
        await activator.activate(supabase, supabase.tables.subscriptions[0], 'm1');
        expect(dispatchWebhookEvent).toHaveBeenCalledTimes(1);
        expect(dispatchWebhookEvent.mock.calls[0][1]).toMatchObject({ eventType: 'subscription.created', payload: { status: 'active' } });
    });

    it('counts a coupon only when its subscription is activated', async () => {
        const supabase = createFakeSupabase({ subscriptions: [pendingRow({ coupon_id: 'c1' })] });
        supabase.rpc = vi.fn(async () => ({ data: { activated: true, subscription: { ...pendingRow(), status: 'pending_promo' } }, error: null }));
        const { activator } = makeActivator(supabase, async () => ({ state: 'pending', reason: 'rpc_unavailable' }));
        await activator.processPending();
        expect(supabase.rpc).not.toHaveBeenCalled();
        await activator.activate(supabase, supabase.tables.subscriptions[0], 'm1');
        expect(supabase.rpc).toHaveBeenCalledWith('activate_coupon_subscription', { p_subscription_id: 'sub-1' });
    });

    it('cancels pending subscriptions that are rejected or never verified', async () => {
        const old = new Date(Date.now() - 25 * 3600_000).toISOString();
        const supabase = createFakeSupabase({ subscriptions: [pendingRow(), pendingRow({ id: 'sub-2', created_at: old })] });
        const { activator } = makeActivator(supabase, async ({ sub }) => (sub.id === 'sub-1'
            ? { state: 'rejected', code: 'vault_terms_mismatch' }
            : { state: 'pending', reason: 'vault_not_found' }));
        expect(await activator.processPending()).toMatchObject({ checked: 2, cancelled: 2 });
        expect(supabase.tables.subscriptions.map((s) => [s.status, s.vault_verification_error]))
            .toEqual([['cancelled', 'vault_terms_mismatch'], ['cancelled', 'timeout:vault_not_found']]);
    });

    it('reports existing active subscriptions without a vault', async () => {
        const supabase = createFakeSupabase({
            subscriptions: [
                { ...pendingRow({ id: 'ok', status: 'active' }) },
                { ...pendingRow({ id: 'novault', status: 'active' }) },
                { ...pendingRow({ id: 'cheap', status: 'active' }) },
            ],
        });
        const verify = async ({ sub }) => ({
            ok: { state: 'verified' },
            novault: { state: 'pending', reason: 'vault_not_found' },
            cheap: { state: 'rejected', code: 'vault_terms_mismatch' },
        }[sub.id]);
        const report = await findActiveSubscriptionsWithoutVault({ supabase, verify });
        expect(report.checked).toBe(3);
        expect(report.missing.map((r) => r.subscription_id)).toEqual(['novault']);
        expect(report.mismatched.map((r) => r.subscription_id)).toEqual(['cheap']);
    });
});
