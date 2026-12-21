'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { rpc } = require('@stellar/stellar-sdk');
const { createRateLimiter } = require('./rateLimit');
const { fetchVault } = require('./reconciliation');
const {
    Address, nativeToScVal, chainConfig, confirmedCall, httpError, integerUnits,
    memoFor, prepareCall, requireChainConfig,
} = require('./live-transactions');

function signingSecret(secret = process.env.PLAN_MIGRATION_LINK_SECRET) {
    if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
        throw httpError(503, 'Configure a server-only PLAN_MIGRATION_LINK_SECRET of at least 32 bytes');
    }
    return secret;
}
function createMigrationToken(record, campaign, secret) {
    const payload = Buffer.from(JSON.stringify({
        v: 1, id: record.id, nonce: record.link_nonce,
        exp: Math.floor(new Date(campaign.sunset_at).getTime() / 1000),
    })).toString('base64url');
    const signature = crypto.createHmac('sha256', signingSecret(secret)).update(payload).digest('base64url');
    return payload + '.' + signature;
}
function verifyMigrationToken(token, { secret, now = Date.now() } = {}) {
    if (typeof token !== 'string' || token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) {
        throw httpError(400, 'Invalid migration link', 'invalid_link');
    }
    const [payload, signature] = token.split('.');
    const expected = crypto.createHmac('sha256', signingSecret(secret)).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        throw httpError(400, 'Invalid migration link', 'invalid_link');
    }
    let claims;
    try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
    catch { throw httpError(400, 'Invalid migration link', 'invalid_link'); }
    if (claims.v !== 1 || typeof claims.id !== 'string' || typeof claims.nonce !== 'string'
        || !Number.isSafeInteger(claims.exp)) throw httpError(400, 'Invalid migration link', 'invalid_link');
    if (claims.exp * 1000 <= now) throw httpError(410, 'This migration link has expired', 'expired_link');
    return claims;
}
const result = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
};
const parse = (schema, value) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw httpError(400, parsed.error.issues[0].message, 'invalid_request');
    return parsed.data;
};
const fromUnits = (value) => Number(value) / 10000000;

function registerPlanMigrationRoutes(app, getSupabase, authenticateMerchant, options = {}) {
    const getServer = options.getSorobanServer || ((url) => new rpc.Server(url));
    const readVault = options.fetchVault || fetchVault;
    const verifyCall = options.confirmedCall || confirmedCall;
    const limiter = createRateLimiter({
        windowMs: 60000, limit: 30, name: 'migration-consent',
        keyGenerator: (req) => req.ip || req.socket?.remoteAddress || 'unknown',
        ...(options.rateLimitStore ? { store: options.rateLimitStore } : {}),
    });
    const route = (handler) => async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            const db = getSupabase();
            if (!db) throw httpError(503, 'Database client is unavailable');
            await handler(db, req, res);
        } catch (error) {
            const status = error.status || (error.code === '23505' ? 409 : error.code === 'P0002' ? 404 : error.code === '23514' ? 400 : 500);
            res.status(status).json({ error: status === 500 ? 'The migration request could not be completed' : error.message, code: error.code || 'migration_error' });
        }
    };
    const describeCampaign = (campaign, records) => ({
        id: campaign.id, legacyPlanId: campaign.legacy_plan_id, targetPlanId: campaign.target_plan_id,
        legacyPlanName: campaign.legacy_plan_name, targetPlanName: campaign.target_plan_name,
        legacyAmount: fromUnits(campaign.legacy_amount_units), targetAmount: fromUnits(campaign.target_amount_units),
        effectiveTargetAmount: fromUnits(campaign.effective_amount_units),
        discountPercent: campaign.discount_percent, sunsetDate: campaign.sunset_at,
        status: campaign.status === 'completed' ? 'completed' : new Date(campaign.sunset_at).getTime() <= Date.now() ? 'sunset_enforced' : 'active',
        createdAt: campaign.created_at,
        subscribers: records.map((record) => {
            const token = createMigrationToken(record, campaign);
            const origin = String(process.env.FRONTEND_URL || 'https://useorbit.xyz').replace(/\/+$/, '');
            return {
                id: record.id, subscriberId: record.subscription_id, walletAddress: record.wallet_address,
                legacyPlanId: campaign.legacy_plan_id, targetPlanId: campaign.target_plan_id,
                legacyAmount: fromUnits(campaign.legacy_amount_units), targetAmount: fromUnits(campaign.target_amount_units),
                effectiveAmount: fromUnits(campaign.effective_amount_units), discountPercent: campaign.discount_percent,
                migrationToken: token, migrationUrl: origin + '/migrate/' + encodeURIComponent(token),
                state: record.status === 'migrated' ? 'migrated' : new Date(campaign.sunset_at).getTime() <= Date.now() ? 'sunset_expired' : 'pending',
                migratedAt: record.migrated_at || undefined, txHash: record.vault_tx_hash || undefined,
            };
        }),
    });
    const loadLink = async (db, token) => {
        const claims = verifyMigrationToken(token);
        const record = await result(db.from('plan_migration_subscribers')
            .select('*,plan_migration_campaigns(*)').eq('id', claims.id).eq('link_nonce', claims.nonce).maybeSingle());
        const campaign = record?.plan_migration_campaigns;
        if (!record || !campaign || Math.floor(new Date(campaign.sunset_at).getTime() / 1000) !== claims.exp) {
            throw httpError(404, 'Migration request not found');
        }
        if (new Date(campaign.sunset_at).getTime() <= Date.now()) throw httpError(410, 'This migration link has expired', 'expired_link');
        return { record, campaign };
    };
    const assertOpenSubscription = async (db, record, campaign) => {
        const sub = await result(db.from('subscriptions').select('id,plan_id,customer_wallet_address,status,next_billing_date')
            .eq('id', record.subscription_id).maybeSingle());
        if (!sub || sub.plan_id !== campaign.legacy_plan_id || sub.customer_wallet_address !== record.wallet_address || sub.status !== 'active') {
            throw httpError(409, 'The original subscription is no longer active', 'subscription_changed');
        }
        const others = await result(db.from('subscriptions').select('id,plans!inner(merchant_id)')
            .eq('customer_wallet_address', record.wallet_address).eq('plans.merchant_id', campaign.merchant_id).neq('status', 'cancelled'));
        if ((others || []).some((other) => other.id !== record.subscription_id)) {
            throw httpError(409, 'Another subscription shares this vault; contact the merchant before changing its terms', 'shared_vault');
        }
        return sub;
    };

    app.get('/plan-migrations', authenticateMerchant, route(async (db, req, res) => {
        const campaigns = await result(db.from('plan_migration_campaigns').select('*')
            .eq('merchant_id', req.merchant.id).order('created_at', { ascending: false }));
        const described = [];
        for (const campaign of campaigns || []) {
            const records = await result(db.from('plan_migration_subscribers').select('*').eq('campaign_id', campaign.id));
            described.push(describeCampaign(campaign, records || []));
        }
        res.json({ campaigns: described });
    }));
    app.post('/plan-migrations', authenticateMerchant, route(async (db, req, res) => {
        const input = parse(z.object({
            legacy_plan_id: z.string().uuid(), target_plan_id: z.string().uuid(),
            sunset_at: z.string().datetime(), discount_percent: z.coerce.number().int().min(0).max(90).default(0),
        }).strict(), req.body || {});
        signingSecret();
        const config = requireChainConfig();
        const id = await result(db.rpc('create_plan_migration', {
            p_merchant_id: req.merchant.id, p_legacy_plan_id: input.legacy_plan_id,
            p_target_plan_id: input.target_plan_id, p_discount_percent: input.discount_percent,
            p_sunset_at: input.sunset_at, p_contract_id: config.contractId,
            p_token_id: config.tokenId, p_network: config.networkPassphrase,
        }));
        const campaign = await result(db.from('plan_migration_campaigns').select('*').eq('id', id).eq('merchant_id', req.merchant.id).single());
        const records = await result(db.from('plan_migration_subscribers').select('*').eq('campaign_id', id));
        res.status(201).json({ campaign: describeCampaign(campaign, records || []) });
    }));

    app.get('/plan-migration-links/:token', limiter, route(async (db, req, res) => {
        const { record, campaign } = await loadLink(db, req.params.token);
        res.json({
            status: record.status, wallet_address: record.wallet_address, subscription_id: record.subscription_id,
            merchant_wallet: campaign.merchant_wallet, legacy_plan_name: campaign.legacy_plan_name,
            target_plan_name: campaign.target_plan_name, amount_units: String(campaign.effective_amount_units),
            interval_seconds: String(campaign.interval_seconds), expires_at: campaign.sunset_at,
            token_contract_id: campaign.token_contract_id, contract_id: campaign.contract_id,
            network_passphrase: campaign.network_passphrase, memo: memoFor('plan-migration', record.id + ':' + record.link_nonce),
        });
    }));

    app.post('/plan-migration-links/:token/prepare', limiter, route(async (db, req, res) => {
        const input = parse(z.object({ step: z.enum(['allowance', 'vault_terms']) }).strict(), req.body || {});
        const { record, campaign } = await loadLink(db, req.params.token);
        if (record.status !== 'pending') throw httpError(409, 'This subscriber has already migrated');
        await assertOpenSubscription(db, record, campaign);
        const server = getServer(chainConfig().rpcUrl);
        const amount = integerUnits(String(campaign.effective_amount_units));
        const user = Address.fromString(record.wallet_address).toScVal();
        let contract; let fn; let args;
        if (input.step === 'allowance') {
            const latest = await server.getLatestLedger();
            const liveUntil = Number(latest.sequence) + 120960 + Math.ceil(Number(campaign.interval_seconds) / 5) * 12;
            contract = campaign.token_contract_id; fn = 'approve';
            args = [user, Address.fromString(campaign.contract_id).toScVal(),
                nativeToScVal(amount * 12n, { type: 'i128' }), nativeToScVal(liveUntil, { type: 'u32' })];
        } else {
            contract = campaign.contract_id; fn = 'update_vault_terms';
            args = [user, Address.fromString(campaign.merchant_wallet).toScVal(),
                nativeToScVal(amount, { type: 'i128' }), nativeToScVal(BigInt(campaign.interval_seconds), { type: 'u64' })];
        }
        const transaction = await prepareCall(server, {
            wallet: record.wallet_address, contract, fn, args,
            memo: memoFor('plan-migration', record.id + ':' + record.link_nonce),
            networkPassphrase: campaign.network_passphrase,
        });
        res.json({ transaction_xdr: transaction, network_passphrase: campaign.network_passphrase });
    }));

    app.post('/plan-migration-links/:token/confirm', limiter, route(async (db, req, res) => {
        const input = parse(z.object({
            allowance_tx_hash: z.string().regex(/^[a-f0-9]{64}$/i),
            vault_tx_hash: z.string().regex(/^[a-f0-9]{64}$/i),
        }).strict(), req.body || {});
        const { record, campaign } = await loadLink(db, req.params.token);
        const allowanceHash = input.allowance_tx_hash.toLowerCase();
        const vaultHash = input.vault_tx_hash.toLowerCase();
        if (record.status === 'migrated') {
            if (record.vault_tx_hash !== vaultHash || record.allowance_tx_hash !== allowanceHash) throw httpError(409, 'The migration was confirmed with different transactions');
            return res.json({ status: 'migrated' });
        }
        const subscription = await assertOpenSubscription(db, record, campaign);
        const server = getServer(chainConfig().rpcUrl);
        const expected = { wallet: record.wallet_address, memo: memoFor('plan-migration', record.id + ':' + record.link_nonce) };
        const allowance = await verifyCall(server, allowanceHash,
            { ...expected, contract: campaign.token_contract_id, fn: 'approve' }, campaign.network_passphrase);
        const terms = await verifyCall(server, vaultHash,
            { ...expected, contract: campaign.contract_id, fn: 'update_vault_terms' }, campaign.network_passphrase);
        const amount = integerUnits(String(campaign.effective_amount_units));
        if (allowance.args.length !== 4 || String(allowance.args[0]) !== record.wallet_address
            || String(allowance.args[1]) !== campaign.contract_id || BigInt(allowance.args[2]) !== amount * 12n
            || BigInt(allowance.args[3]) <= BigInt(allowance.ledger)
            || terms.args.length !== 4 || String(terms.args[0]) !== record.wallet_address
            || String(terms.args[1]) !== campaign.merchant_wallet || BigInt(terms.args[2]) !== amount
            || BigInt(terms.args[3]) !== BigInt(campaign.interval_seconds)) {
            throw httpError(422, 'The confirmed transactions do not authorize these migration terms', 'wrong_transaction');
        }
        const state = await readVault(server, {
            contractId: campaign.contract_id, networkPassphrase: campaign.network_passphrase,
        }, record.wallet_address, campaign.merchant_wallet);
        if (state.state !== 'found' || BigInt(state.vault.amountPerInterval || '0') !== amount
            || Number(state.vault.intervalSeconds) !== Number(campaign.interval_seconds)
            || state.vault.token !== campaign.token_contract_id) {
            throw httpError(409, 'The vault does not have the new terms yet', 'vault_not_updated');
        }
        const due = Number(state.vault.lastPullTimestamp) > 0
            ? (Number(state.vault.lastPullTimestamp) + Number(campaign.interval_seconds)) * 1000
            : Date.parse(subscription.next_billing_date);
        if (!Number.isSafeInteger(due) || due <= 0) throw httpError(503, 'The vault billing date could not be read');
        const confirmed = await result(db.rpc('confirm_plan_migration', {
            p_record_id: record.id, p_allowance_hash: allowanceHash, p_vault_hash: vaultHash,
            p_next_billing_at: new Date(due).toISOString(),
        }));
        if (!confirmed) throw httpError(409, 'The subscription changed while the migration was being confirmed');
        res.json({ status: 'migrated', transaction_hash: vaultHash });
    }));
}

module.exports = { registerPlanMigrationRoutes, createMigrationToken, verifyMigrationToken };
