'use strict';

const crypto = require('node:crypto');
const {
    Keypair, StrKey, Networks, TransactionBuilder, Contract, Address, Account,
    nativeToScVal, scValToNative, rpc,
} = require('@stellar/stellar-sdk');
const { projectDunningCancellation } = require('./dunning');

const CHALLENGE_TTL_SECONDS = 300;
const SESSION_TTL_SECONDS = 900;
const JWT_ISSUER = 'orbit-customer-portal';
const JWT_AUDIENCE = 'orbit-customer';
const DATE_SAFE_MAX = 24 * 60 * 60;
const UUID_RE = /^[a-f0-9-]{36}$/i;
// Statuses a customer can see and manage in the portal (#490).
const PORTAL_STATUSES = ['active', 'past_due'];
// A new token approval covers this many billing cycles (#490).
const APPROVAL_CYCLES = 12n;
// Soroban token allowances must expire before the network's maximum entry TTL.
const MAX_APPROVAL_LEDGERS = 3_000_000;
const SECONDS_PER_LEDGER = 5;

// The single response shape of a portal subscription. It must stay identical to
// PORTAL_SUBSCRIPTION_FIELDS in apps/frontend/src/lib/customer-portal-api.ts;
// test/customer-portal-api.test.js enforces that.
const PORTAL_SUBSCRIPTION_SELECT = 'id,plan_id,status,customer_wallet_address,next_billing_date,created_at,' +
    'retry_count,next_dunning_retry_at,last_failure,metadata,' +
    'plans(id,name,merchant_id,usdc_amount,interval_seconds,currency,merchants(name,wallet_address))';

const FAILURE_REASONS = {
    insufficient_balance: 'Your wallet balance was too low for the last payment.',
    insufficient_allowance: 'The token allowance you approved for Orbit is too low.',
    expired_allowance: 'The token allowance you approved for Orbit has expired.',
    rpc_timeout: 'The last payment could not be confirmed by the network.',
    vault_terms_mismatch: 'Your on-chain subscription no longer matches a plan offered by the merchant.',
    unknown: 'The last payment failed on-chain.',
};

function toPortalFailure(lastFailure) {
    if (!lastFailure || typeof lastFailure !== 'object') return null;
    const code = typeof lastFailure.code === 'string' && FAILURE_REASONS[lastFailure.code] ? lastFailure.code : 'unknown';
    return {
        code,
        reason: FAILURE_REASONS[code],
        occurred_at: typeof lastFailure.occurred_at === 'string' ? lastFailure.occurred_at : null,
    };
}

// Serializes one subscription row into exactly the shared PortalSubscription shape.
function toPortalSubscription(row) {
    const plan = row.plans || {};
    const merchant = plan.merchants || {};
    const pending = row.metadata?.pending_plan_change;
    const pastDue = row.status === 'past_due';
    return {
        id: row.id,
        plan_id: row.plan_id ?? null,
        status: row.status,
        customer_wallet_address: row.customer_wallet_address,
        next_billing_date: row.next_billing_date ?? null,
        created_at: row.created_at ?? null,
        plan_name: plan.name ?? null,
        amount_usdc_units: plan.usdc_amount === null || plan.usdc_amount === undefined ? null : String(plan.usdc_amount),
        interval_seconds: plan.interval_seconds === null || plan.interval_seconds === undefined ? null : Number(plan.interval_seconds),
        currency: plan.currency || 'USDC',
        merchant_name: merchant.name ?? null,
        merchant_wallet_address: merchant.wallet_address ?? null,
        failure: pastDue ? (toPortalFailure(row.last_failure) || toPortalFailure({ code: 'unknown' })) : null,
        access_ends_at: pastDue ? projectDunningCancellation(row) : null,
        pending_plan_change: pending && typeof pending.plan_id === 'string'
            ? { plan_id: pending.plan_id, requested_at: pending.requested_at ?? null }
            : null,
    };
}

function toPortalPlan(plan) {
    return {
        id: plan.id,
        name: plan.name ?? null,
        amount_usdc_units: plan.usdc_amount === null || plan.usdc_amount === undefined ? null : String(plan.usdc_amount),
        interval_seconds: Number(plan.interval_seconds),
        currency: plan.currency || 'USDC',
    };
}

// Read-only contract call through simulation; no signature or fee is spent.
async function simulateRead(server, { contractId, method, args, source, networkPassphrase }) {
    const tx = new TransactionBuilder(new Account(source, '0'), { fee: '100', networkPassphrase })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(30).build();
    const sim = await server.simulateTransaction(tx);
    if (sim?.error || (rpc.Api.isSimulationError && rpc.Api.isSimulationError(sim))) {
        throw Object.assign(new Error(`${method} simulation failed`), { status: 502 });
    }
    const retval = sim?.result?.retval;
    return retval ? scValToNative(retval) : null;
}

const toUnits = (value) => {
    try { return BigInt(value ?? 0); } catch { return 0n; }
};

function requireSecret() {
    const secret = process.env.CUSTOMER_PORTAL_JWT_SECRET;
    if (!secret || Buffer.byteLength(secret) < 32) {
        const error = new Error('CUSTOMER_PORTAL_JWT_SECRET must contain at least 32 bytes');
        error.status = 503;
        throw error;
    }
    return secret;
}

function makeChallenge(wallet, now = new Date(), network = Networks.TESTNET) {
    if (!StrKey.isValidEd25519PublicKey(wallet)) throw new Error('Invalid Stellar wallet address');
    const nonce = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_SECONDS * 1000).toISOString();
    const message = [
        'Orbit Customer Portal sign-in',
        `Network: ${network}`,
        `Wallet: ${wallet}`,
        `Nonce: ${nonce}`,
        `Expires: ${expiresAt}`,
        'This signature only authenticates your wallet and does not authorize a transaction.',
    ].join('\n');
    return { message, expiresAt };
}

function verifyWalletSignature(wallet, message, signature) {
    if (!StrKey.isValidEd25519PublicKey(wallet) || typeof message !== 'string' ||
        typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
    const raw = Buffer.from(signature, 'base64');
    if (raw.length !== 64 || raw.toString('base64') !== signature) return false;
    try {
        return Keypair.fromPublicKey(wallet).verify(Buffer.from(message, 'utf8'), raw);
    } catch {
        return false;
    }
}

function b64(value) { return Buffer.from(value).toString('base64url'); }

function signSession(wallet, sid, nowSeconds = Math.floor(Date.now() / 1000), secret = requireSecret()) {
    const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64(JSON.stringify({ iss: JWT_ISSUER, aud: JWT_AUDIENCE,
        sub: wallet, sid, iat: nowSeconds, exp: nowSeconds + SESSION_TTL_SECONDS }));
    const input = `${header}.${payload}`;
    const sig = crypto.createHmac('sha256', secret).update(input).digest('base64url');
    return `${input}.${sig}`;
}

function verifySession(token, nowSeconds = Math.floor(Date.now() / 1000), secret = requireSecret()) {
    if (typeof token !== 'string' || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) return null;
    const input = `${parts[0]}.${parts[1]}`;
    const expected = crypto.createHmac('sha256', secret).update(input).digest();
    const actual = Buffer.from(parts[2], 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(expected, actual)) return null;
    try {
        const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (header.alg !== 'HS256' || header.typ !== 'JWT' || payload.iss !== JWT_ISSUER ||
            payload.aud !== JWT_AUDIENCE || !StrKey.isValidEd25519PublicKey(payload.sub) ||
            typeof payload.sid !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.sid) ||
            !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
            payload.iat > nowSeconds + 30 || payload.exp <= nowSeconds ||
            payload.exp - payload.iat !== SESSION_TTL_SECONDS) return null;
        return payload;
    } catch { return null; }
}

function parsePage(query) {
    const page = query.page === undefined ? 1 : Number(query.page);
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
    return { page, limit, from: (page - 1) * limit, to: page * limit - 1 };
}

function explorerUrl(txHash, network) {
    if (typeof txHash !== 'string' || !/^[a-f0-9]{64}$/i.test(txHash)) return null;
    const explorerNetwork = network === Networks.PUBLIC ? 'public' : 'testnet';
    return `https://stellar.expert/explorer/${explorerNetwork}/tx/${txHash}`;
}

function registerCustomerPortalRoutes(app, getSupabase, getSorobanServer, {
    getRecurringPullWorker = () => app.locals.recurringPullRequester,
} = {}) {
    const network = () => process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
    const rpcUrl = () => process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
    const vaultIsOpen = async (wallet, merchant) => {
        const { fetchVault } = require('./reconciliation');
        const result = await fetchVault(getSorobanServer(rpcUrl()),
            { contractId: process.env.ORBIT_CONTRACT_ID, networkPassphrase: network() }, wallet, merchant);
        return result.state !== 'missing';
    };
    // Merchant wallets whose vault an open subscription of this customer still uses (#481)
    const merchantsStillBilling = (subscriptions) => new Set(subscriptions
        .filter((sub) => sub.status !== 'cancelled' && sub.status !== 'cancelling')
        .map((sub) => sub.plans?.merchants?.wallet_address)
        .filter(Boolean));
    const failed = (res, error) => {
        console.error('Customer portal:', error.message);
        return res.status(error.status || 500).json({ error: error.status === 503 ? error.message : 'Customer portal request failed' });
    };

    // Start or complete the same two-phase endpoint, without ever trusting a
    // wallet address supplied on subsequent authenticated requests.
    app.post('/customer-portal/auth', async (req, res) => {
        const { wallet_address: wallet, challenge_id: id, signature } = req.body || {};
        if (typeof wallet !== 'string' || !StrKey.isValidEd25519PublicKey(wallet)) return res.status(400).json({ error: 'Valid Stellar wallet_address required' });
        const supabase = getSupabase();
        if (!supabase) return res.status(503).json({ error: 'Database is unavailable' });
        try {
            requireSecret();
            if (signature === undefined && id === undefined) {
                const { message, expiresAt } = makeChallenge(wallet, new Date(), network());
                const challengeId = crypto.randomUUID();
                const { error } = await supabase.from('customer_portal_challenges').insert({
                    id: challengeId, wallet_address: wallet, message, expires_at: expiresAt,
                });
                if (error) throw error;
                res.setHeader('Cache-Control', 'no-store');
                return res.status(201).json({ challenge_id: challengeId, message, expires_at: expiresAt });
            }
            if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || typeof signature !== 'string') {
                return res.status(400).json({ error: 'challenge_id and signature are required' });
            }
            const now = new Date().toISOString();
            const { data: challenge, error: getError } = await supabase.from('customer_portal_challenges')
                .select('id,message').eq('id', id).eq('wallet_address', wallet)
                .is('used_at', null).gt('expires_at', now).maybeSingle();
            if (getError) throw getError;
            if (!challenge || !verifyWalletSignature(wallet, challenge.message, signature)) {
                return res.status(401).json({ error: 'Invalid or expired challenge signature' });
            }
            // Conditional update is an atomic replay barrier across backend instances.
            const { data: consumed, error: updateError } = await supabase.from('customer_portal_challenges')
                .update({ used_at: now }).eq('id', id).eq('wallet_address', wallet)
                .is('used_at', null).gt('expires_at', now).select('id').maybeSingle();
            if (updateError) throw updateError;
            if (!consumed) return res.status(401).json({ error: 'Challenge already used or expired' });

            const sessionId = crypto.randomUUID();
            const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
            const { error: sessionError } = await supabase.from('customer_portal_sessions').insert({
                id: sessionId, wallet_address: wallet, expires_at: expiresAt,
            });
            if (sessionError) throw sessionError;
            const token = signSession(wallet, sessionId);
            res.setHeader('Cache-Control', 'no-store');
            return res.json({ token, token_type: 'Bearer', expires_in: SESSION_TTL_SECONDS, wallet_address: wallet });
        } catch (error) { return failed(res, error); }
    });

    async function requireCustomer(req, res, next) {
        try {
            const auth = req.get('Authorization') || '';
            const match = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(auth);
            if (!match) return res.status(401).json({ error: 'Customer session required' });
            const session = verifySession(match[1]);
            if (!session) return res.status(401).json({ error: 'Invalid or expired customer session' });
            const supabase = getSupabase();
            if (!supabase) return res.status(503).json({ error: 'Database is unavailable' });
            const { data, error } = await supabase.from('customer_portal_sessions')
                .select('id').eq('id', session.sid).eq('wallet_address', session.sub)
                .is('revoked_at', null).gt('expires_at', new Date().toISOString()).maybeSingle();
            if (error) throw error;
            if (!data) return res.status(401).json({ error: 'Customer session revoked or expired' });
            req.customerWallet = session.sub;
            req.customerSessionId = session.sid;
            next();
        } catch (error) { return failed(res, error); }
    }

    app.post('/customer-portal/logout', requireCustomer, async (req, res) => {
        try {
            const { error } = await getSupabase().from('customer_portal_sessions')
                .update({ revoked_at: new Date().toISOString() }).eq('id', req.customerSessionId)
                .eq('wallet_address', req.customerWallet);
            if (error) throw error;
            return res.status(204).end();
        } catch (error) { return failed(res, error); }
    });

    app.get('/customer-portal/subscriptions', requireCustomer, async (req, res) => {
        const page = parsePage(req.query);
        if (!page) return res.status(400).json({ error: 'Invalid page or limit' });
        try {
            // Past-due subscriptions are listed too, with the failure reason and
            // the date access ends, so the customer can pay or cancel (#490).
            const { data, error } = await getSupabase().from('subscriptions')
                .select(PORTAL_SUBSCRIPTION_SELECT)
                .eq('customer_wallet_address', req.customerWallet)
                .order('created_at', { ascending: false }).range(page.from, page.to);
            if (error) throw error;
            const visibleSubscriptions = (data || []).filter((subscription) => PORTAL_STATUSES.includes(subscription.status));
            return res.json({ subscriptions: visibleSubscriptions.map(toPortalSubscription), page: page.page, limit: page.limit });
        } catch (error) { return failed(res, error); }
    });

    // #501: a subscription that was cancelled only in the database left its vault open, and
    // the merchant could still pull from it. List those vaults so the customer can close them.
    app.get('/customer-portal/open-vaults', requireCustomer, async (req, res) => {
        try {
            if (!StrKey.isValidContract(process.env.ORBIT_CONTRACT_ID || '')) {
                return res.status(503).json({ error: 'Vault lookups are not configured' });
            }
            const { data, error } = await getSupabase().from('subscriptions')
                .select('id,plan_id,status,created_at,cancelled_at,plans(name,merchants(name,wallet_address))')
                .eq('customer_wallet_address', req.customerWallet);
            if (error) throw error;
            const rows = data || [];
            const billing = merchantsStillBilling(rows);
            const candidates = new Map();
            for (const sub of rows) {
                const merchant = sub.plans?.merchants?.wallet_address;
                if (sub.status !== 'cancelled' || !merchant || billing.has(merchant)) continue;
                const newest = candidates.get(merchant);
                if (!newest || Date.parse(sub.created_at) > Date.parse(newest.created_at)) candidates.set(merchant, sub);
            }
            const openVaults = [];
            for (const [merchant, sub] of candidates) {
                if (!(await vaultIsOpen(req.customerWallet, merchant))) continue;
                openVaults.push({
                    subscription_id: sub.id,
                    plan_name: sub.plans?.name || null,
                    merchant_name: sub.plans?.merchants?.name || null,
                    merchant_wallet_address: merchant,
                    cancelled_at: sub.cancelled_at || null,
                });
            }
            res.setHeader('Cache-Control', 'private, no-store');
            return res.json({ open_vaults: openVaults });
        } catch (error) { return failed(res, error); }
    });

    // SQL view joins the audited, CONFIRMED pull to the customer-owned subscription
    // BEFORE applying pagination; it never reads other wallets' receipts.
    app.get('/customer-portal/receipts', requireCustomer, async (req, res) => {
        const page = parsePage(req.query);
        if (!page) return res.status(400).json({ error: 'Invalid page or limit' });
        try {
            const { data, error } = await getSupabase().from('customer_portal_receipts')
                .select('id,subscription_id,plan_name,merchant_name,created_at,tx_hash')
                .eq('customer_wallet_address', req.customerWallet)
                .order('created_at', { ascending: false }).range(page.from, page.to);
            if (error) throw error;
            return res.json({ receipts: (data || []).map(row => ({
                ...row,
                transaction_url: explorerUrl(row.tx_hash, network()),
                download_url: `/customer-portal/receipts/${row.id}/download`,
            })), page: page.page, limit: page.limit });
        } catch (error) { return failed(res, error); }
    });

    app.get('/customer-portal/receipts/:id/download', requireCustomer, async (req, res) => {
        const { id } = req.params;
        if (!/^[a-f0-9-]{36}$/i.test(id)) return res.status(400).json({ error: 'Invalid receipt id' });
        try {
            const { data, error } = await getSupabase().from('customer_portal_receipts')
                .select('id,subscription_id,plan_name,merchant_name,created_at,tx_hash')
                .eq('id', id).eq('customer_wallet_address', req.customerWallet).maybeSingle();
            if (error) throw error;
            if (!data) return res.status(404).json({ error: 'Receipt not found' });
            // Downloadable confirmation, not a tax invoice; the exact chain
            // amount is unavailable in legacy audit records.
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="orbit-receipt-${id}.json"`);
            res.setHeader('Cache-Control', 'private, no-store');
            return res.send(JSON.stringify({ ...data, transaction_url: explorerUrl(data.tx_hash, network()),
                note: 'Transaction confirmation only; no amount or tax invoice is asserted.' }, null, 2));
        } catch (error) { return failed(res, error); }
    });

    // Loads a subscription owned by the signed-in wallet. Another wallet's
    // subscription is reported as not found.
    const owned = async (req, id, columns) => {
        const { data, error } = await getSupabase().from('subscriptions')
            .select(columns).eq('id', id).eq('customer_wallet_address', req.customerWallet).maybeSingle();
        if (error) throw error;
        return data;
    };

    // #489: a customer may not set their own price. They can only switch to
    // another plan the same merchant offers, which the contract re-checks
    // against its on-chain plan catalog (switch_vault_plan).
    app.get('/customer-portal/subscriptions/:id/plans', requireCustomer, async (req, res) => {
        const { id } = req.params;
        if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid subscription id' });
        try {
            const sub = await owned(req, id, 'id,plan_id,status,plans(merchant_id)');
            if (!sub || !PORTAL_STATUSES.includes(sub.status)) return res.status(404).json({ error: 'Subscription not found' });
            const merchantId = sub.plans?.merchant_id;
            if (!merchantId) return res.status(404).json({ error: 'Subscription not found' });
            const { data, error } = await getSupabase().from('plans')
                .select('id,name,usdc_amount,interval_seconds,currency')
                .eq('merchant_id', merchantId).order('created_at', { ascending: true });
            if (error) throw error;
            const plans = (data || []).filter(plan => plan.id !== sub.plan_id).map(toPortalPlan);
            return res.json({ subscription_id: id, plans });
        } catch (error) { return failed(res, error); }
    });

    app.post('/customer-portal/change-plan', requireCustomer, async (req, res) => {
        const id = req.body?.subscription_id;
        const planId = req.body?.plan_id;
        if (typeof id !== 'string' || !UUID_RE.test(id) || typeof planId !== 'string' || !UUID_RE.test(planId)) {
            return res.status(400).json({ error: 'Valid subscription_id and plan_id required' });
        }
        try {
            const sub = await owned(req, id, 'id,plan_id,status,customer_wallet_address,metadata,plans(merchant_id,merchants(wallet_address))');
            if (!sub || !PORTAL_STATUSES.includes(sub.status)) return res.status(404).json({ error: 'Subscription not found' });
            if (sub.plan_id === planId) return res.status(409).json({ error: 'Subscription is already on this plan' });
            const merchantId = sub.plans?.merchant_id;
            const { data: plan, error: planError } = await getSupabase().from('plans')
                .select('id,merchant_id,name,usdc_amount,interval_seconds,currency')
                .eq('id', planId).eq('merchant_id', merchantId).maybeSingle();
            if (planError) throw planError;
            if (!merchantId || !plan) return res.status(404).json({ error: 'Plan is not offered by this merchant' });
            const merchant = sub.plans?.merchants?.wallet_address;
            const contractId = process.env.ORBIT_CONTRACT_ID;
            if (!StrKey.isValidEd25519PublicKey(merchant || '') || !StrKey.isValidContract(contractId || '')) {
                return res.status(503).json({ error: 'Plan change network is not configured' });
            }
            const soroban = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
            const account = await soroban.getAccount(req.customerWallet);
            const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: network() })
                .addOperation(new Contract(contractId).call('switch_vault_plan',
                    Address.fromString(req.customerWallet).toScVal(),
                    nativeToScVal(planId, { type: 'string' })))
                .setTimeout(300).build();
            let prepared;
            try {
                prepared = await soroban.prepareTransaction(tx);
            } catch {
                return res.status(409).json({ error: 'The contract refused this plan change. The plan must be active in the merchant\u2019s on-chain catalog and use the same token.' });
            }
            // The reconciler adopts this plan once the vault on-chain carries its terms.
            const metadata = { ...(sub.metadata || {}), pending_plan_change: { plan_id: planId, requested_at: new Date().toISOString() } };
            const { error: updateError } = await getSupabase().from('subscriptions')
                .update({ metadata }).eq('id', id).eq('customer_wallet_address', req.customerWallet);
            if (updateError) throw updateError;
            res.setHeader('Cache-Control', 'no-store');
            return res.json({ transaction_xdr: prepared.toEnvelope().toXdr('base64'), network_passphrase: network(),
                subscription_id: id, plan_id: planId,
                message: 'Sign and submit this transaction in your wallet. The plan changes once the contract confirms it.' });
        } catch (error) { return failed(res, error); }
    });

    // #490: a past-due customer asks for the failed payment to be tried again.
    // Pulls need the merchant's signature, so the request goes to the recurring
    // pull worker after the customer's balance and allowance were checked.
    app.post('/customer-portal/retry', requireCustomer, async (req, res) => {
        const id = req.body?.subscription_id;
        if (typeof id !== 'string' || !UUID_RE.test(id)) return res.status(400).json({ error: 'Valid subscription_id required' });
        try {
            const sub = await owned(req, id, 'id,status,customer_wallet_address,plans(merchants(wallet_address))');
            if (!sub) return res.status(404).json({ error: 'Subscription not found' });
            if (sub.status !== 'past_due') return res.status(409).json({ error: 'Only a past-due subscription can be retried' });
            const worker = getRecurringPullWorker();
            if (!worker || typeof worker.requestPull !== 'function') {
                return res.status(503).json({ error: 'Automatic payment retries are not enabled on this server. Contact the merchant.' });
            }
            const merchant = sub.plans?.merchants?.wallet_address;
            const contractId = process.env.ORBIT_CONTRACT_ID;
            if (!StrKey.isValidEd25519PublicKey(merchant || '') || !StrKey.isValidContract(contractId || '')) {
                return res.status(503).json({ error: 'Payment retry network is not configured' });
            }
            const soroban = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
            const wallet = req.customerWallet;
            const read = (target, method, args) => simulateRead(soroban, {
                contractId: target, method, args, source: wallet, networkPassphrase: network(),
            });
            const vault = await read(contractId, 'get_vault', [Address.fromString(wallet).toScVal(), Address.fromString(merchant).toScVal()]);
            if (!vault) return res.status(409).json({ error: 'No subscription vault exists on-chain for this subscription' });
            const token = typeof vault.token === 'string' ? vault.token : String(vault.token);
            const required = toUnits(vault.amount_per_interval);
            const balance = toUnits(await read(token, 'balance', [Address.fromString(wallet).toScVal()]));
            const allowance = toUnits(await read(token, 'allowance', [Address.fromString(wallet).toScVal(), Address.fromString(contractId).toScVal()]));
            const balanceShortfall = balance < required ? required - balance : 0n;
            const allowanceShortfall = allowance < required ? required - allowance : 0n;

            if (balanceShortfall > 0n || allowanceShortfall > 0n) {
                let approval = null;
                if (allowanceShortfall > 0n) {
                    const { sequence } = await soroban.getLatestLedger();
                    const cycleLedgers = Math.ceil((Number(vault.interval_seconds) || 0) / SECONDS_PER_LEDGER) * Number(APPROVAL_CYCLES);
                    const expirationLedger = Number(sequence) + Math.min(Math.max(cycleLedgers, 17_280), MAX_APPROVAL_LEDGERS);
                    const approveAmount = required * APPROVAL_CYCLES;
                    const account = await soroban.getAccount(wallet);
                    const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: network() })
                        .addOperation(new Contract(token).call('approve',
                            Address.fromString(wallet).toScVal(),
                            Address.fromString(contractId).toScVal(),
                            nativeToScVal(approveAmount, { type: 'i128' }),
                            nativeToScVal(expirationLedger, { type: 'u32' })))
                        .setTimeout(300).build();
                    const prepared = await soroban.prepareTransaction(tx);
                    approval = {
                        transaction_xdr: prepared.toEnvelope().toXdr('base64'),
                        network_passphrase: network(),
                        amount: approveAmount.toString(),
                        expiration_ledger: expirationLedger,
                    };
                }
                const missing = [];
                if (balanceShortfall > 0n) missing.push(`add ${balanceShortfall.toString()} token units to your wallet`);
                if (allowanceShortfall > 0n) missing.push('sign a new token approval for Orbit');
                res.setHeader('Cache-Control', 'no-store');
                return res.status(402).json({
                    error: 'Payment cannot be retried yet',
                    code: 'insufficient_funds',
                    message: `To retry this payment, ${missing.join(' and ')}.`,
                    token,
                    required_amount: required.toString(),
                    balance: balance.toString(),
                    allowance: allowance.toString(),
                    balance_shortfall: balanceShortfall.toString(),
                    allowance_shortfall: allowanceShortfall.toString(),
                    approval,
                });
            }

            const result = await worker.requestPull(id);
            res.setHeader('Cache-Control', 'no-store');
            switch (result?.status) {
            case 'settled':
                return res.json({ status: 'settled', subscription_id: id, transaction_hash: result.transactionHash ?? null });
            case 'already_settled':
                return res.json({ status: 'settled', subscription_id: id, transaction_hash: null });
            case 'rate_limited':
                res.setHeader('Retry-After', String(Math.max(1, result.retryAfterSeconds || 1)));
                return res.status(429).json({ error: 'Payment was retried recently. Try again later.', retry_after_seconds: result.retryAfterSeconds });
            case 'blocked':
                return res.status(409).json({
                    error: result.reason === 'vault_terms_mismatch'
                        ? FAILURE_REASONS.vault_terms_mismatch + ' Switch to one of the merchant\u2019s plans, then retry.'
                        : 'This subscription cannot be billed automatically. Contact the merchant.',
                    code: result.reason || 'blocked',
                });
            case 'failed':
                return res.status(502).json({ status: 'failed', error: 'The payment failed again', transaction_hash: result.transactionHash ?? null });
            case 'not_found':
                return res.status(409).json({ error: 'Subscription changed; refresh the portal' });
            default:
                // retry scheduled, cycle locked, or a transaction still pending confirmation
                return res.status(202).json({ status: 'pending', message: 'Payment is being processed. Refresh in a few minutes.' });
            }
        } catch (error) { return failed(res, error); }
    });

    app.post('/customer-portal/cancel', requireCustomer, async (req, res) => {
        const id = req.body?.subscription_id;
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) {
            return res.status(400).json({ error: 'Valid subscription_id required' });
        }
        try {
            const { data: sub, error } = await getSupabase().from('subscriptions')
                .select('id,status,customer_wallet_address,plans(merchants(wallet_address))')
                .eq('id', id).eq('customer_wallet_address', req.customerWallet).maybeSingle();
            if (error) throw error;
            if (!sub) return res.status(404).json({ error: 'Subscription not found' });
            // Past-due subscriptions can be cancelled too (#490).
            if (!PORTAL_STATUSES.includes(sub.status) && !['cancelled', 'cancelling'].includes(sub.status)) {
                return res.status(409).json({ error: 'Subscription is not active, past due, or awaiting vault closure' });
            }
            const closingLeftoverVault = sub.status === 'cancelled' || sub.status === 'cancelling';
            if (!['active', 'past_due'].includes(sub.status) && !closingLeftoverVault) {
                return res.status(409).json({ error: 'Subscription is not active or past due' });
            }
            const merchant = sub.plans?.merchants?.wallet_address;
            const contractId = process.env.ORBIT_CONTRACT_ID;
            if (!StrKey.isValidEd25519PublicKey(merchant || '') || !StrKey.isValidContract(contractId || '')) {
                return res.status(503).json({ error: 'Cancellation network is not configured' });
            }
            // #501: the subscription ended but its vault may still be open
            if (closingLeftoverVault) {
                const { data: own, error: ownError } = await getSupabase().from('subscriptions')
                    .select('id,status,plans(merchants(wallet_address))')
                    .eq('customer_wallet_address', req.customerWallet);
                if (ownError) throw ownError;
                if (merchantsStillBilling(own || []).has(merchant)) {
                    return res.status(409).json({ error: 'This vault still pays for another subscription with this merchant. Cancel that subscription instead.' });
                }
                if (!(await vaultIsOpen(req.customerWallet, merchant))) {
                    return res.status(409).json({ error: 'The vault of this subscription is already closed' });
                }
            }
            const soroban = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
            const account = await soroban.getAccount(req.customerWallet);
            const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: network() })
                .addOperation(new Contract(contractId).call('cancel_vault',
                    Address.fromString(req.customerWallet).toScVal(),
                    Address.fromString(merchant).toScVal()))
                .setTimeout(300).build();
            const prepared = await soroban.prepareTransaction(tx);
            res.setHeader('Cache-Control', 'no-store');
            return res.json({ transaction_xdr: prepared.toEnvelope().toXdr('base64'), network_passphrase: network(),
                subscription_id: id, customer_wallet_address: req.customerWallet,
                message: 'Sign and submit this transaction in your wallet. Subscription status is not changed until on-chain confirmation.' });
        } catch (error) { return failed(res, error); }
    });
}

module.exports = { registerCustomerPortalRoutes, makeChallenge, verifyWalletSignature,
    signSession, verifySession, parsePage, explorerUrl, toPortalSubscription, toPortalPlan,
    PORTAL_STATUSES,
    CHALLENGE_TTL_SECONDS, SESSION_TTL_SECONDS };
