'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { rpc, StrKey } = require('@stellar/stellar-sdk');
const { createRateLimiter } = require('./rateLimit');
const walletProof = require('./wallet-proof');
const {
    Address, nativeToScVal, chainConfig, displayUnits, httpError, integerUnits,
    memoFor, prepareCall, verifyGiftPayment,
} = require('./live-transactions');

const codeHash = (code) => crypto.createHash('sha256').update(code).digest('hex');
const codeSchema = z.string().trim().regex(/^ORB-[a-f0-9]{48}$/, 'Invalid claim code');
const walletSchema = z.string().refine((value) => StrKey.isValidEd25519PublicKey(value), 'A Stellar account wallet is required');
const createSchema = z.object({
    plan_id: z.string().uuid(), quantity: z.coerce.number().int().min(1).max(100),
    months: z.coerce.number().int().min(1).max(120),
}).strict();
const claimSchema = z.object({ code: codeSchema, wallet_address: walletSchema, wallet_proof: z.object({
    challenge_id: z.string().uuid(), signed_transaction: z.string().min(1).max(50000),
}).optional() });

const publicPass = (row) => ({
    id: row.id, batch_id: row.batch_id, plan_id: row.plan_id,
    plan_name: row.plan_name || row.plans?.name || 'Subscription pass',
    months: row.months, amount: row.amount,
    state: row.state === 'unclaimed' && new Date(row.expires_at).getTime() <= Date.now() ? 'expired' : row.state,
    claimed_at: row.claimed_at || null, claimed_by: row.claimed_by_wallet || null,
    expires_at: row.expires_at, created_at: row.created_at,
});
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

function registerGiftPassRoutes(app, getSupabase, authenticateMerchant, options = {}) {
    const getServer = options.getSorobanServer || ((url) => new rpc.Server(url));
    const verifyPayment = options.verifyGiftPayment || verifyGiftPayment;
    const proof = options.walletProof || walletProof;
    const limiter = createRateLimiter({
        windowMs: 60000, limit: 20, name: 'gift-claim',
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
            const status = error.status || (error.code === '23505' ? 409 : error.code === 'P0002' ? 404 : 500);
            res.status(status).json({
                error: status === 500 ? 'The gift pass operation could not be completed' : error.message,
                code: error.code || 'gift_pass_error',
            });
        }
    };
    const batchFor = async (db, id, merchantId) => {
        const batch = await result(db.from('gift_pass_batches').select('*')
            .eq('id', id).eq('merchant_id', merchantId).maybeSingle());
        if (!batch) throw httpError(404, 'Gift batch not found');
        return batch;
    };
    const claimable = async (db, code) => {
        const pass = await result(db.from('gift_pass_codes').select('*,gift_pass_batches(payment_status)')
            .eq('code_hash', codeHash(code)).maybeSingle());
        if (!pass) throw httpError(404, 'Invalid claim code', 'invalid_code');
        if (pass.state === 'claimed') throw httpError(409, 'This pass has already been claimed', 'code_already_claimed');
        if (pass.state !== 'unclaimed') throw httpError(410, 'This pass was revoked', 'code_revoked');
        if (new Date(pass.expires_at).getTime() <= Date.now()) throw httpError(410, 'This pass has expired', 'code_expired');
        if (pass.gift_pass_batches?.payment_status !== 'confirmed') throw httpError(409, 'This pass has no confirmed payment', 'payment_required');
        return pass;
    };

    app.get('/gift-passes', authenticateMerchant, route(async (db, req, res) => {
        const rows = await result(db.from('gift_pass_codes')
            .select('id,batch_id,plan_id,months,amount,state,claimed_at,claimed_by_wallet,expires_at,created_at,plans(name)')
            .eq('merchant_id', req.merchant.id).order('created_at', { ascending: false }).limit(1000));
        res.json({ passes: (rows || []).map(publicPass) });
    }));

    app.post('/gift-passes/create', authenticateMerchant, route(async (db, req, res) => {
        const input = parse(createSchema, req.body || {});
        const plan = await result(db.from('plans').select('*').eq('id', input.plan_id)
            .eq('merchant_id', req.merchant.id).maybeSingle());
        if (!plan) throw httpError(404, 'Plan not found');
        if (plan.deprecated_for_migration) throw httpError(409, 'This plan is closed to new purchases');
        if ((plan.currency || 'USDC') !== 'USDC' || Number(plan.interval_seconds) !== 2592000) {
            throw httpError(400, 'Gift passes require a 30-day USDC plan');
        }
        const token = process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID;
        const destination = process.env.GIFT_PASS_PAYMENT_DESTINATION;
        if (!StrKey.isValidContract(token || '') || !StrKey.isValidEd25519PublicKey(destination || '')
            || destination === req.merchant.wallet_address) {
            throw httpError(503, 'A USDC token and distinct gift-payment treasury must be configured');
        }
        const monthly = integerUnits(String(plan.usdc_amount));
        const amount = monthly * BigInt(input.months) * BigInt(input.quantity);
        integerUnits(amount.toString());
        const id = crypto.randomUUID();
        const batch = await result(db.from('gift_pass_batches').insert({
            id, merchant_id: req.merchant.id, plan_id: plan.id, plan_name: plan.name,
            quantity: input.quantity, months: input.months,
            unit_price: displayUnits(monthly), total_amount: displayUnits(amount),
            amount_units: amount.toString(), token_contract_id: token,
            destination_wallet: destination, payment_memo: memoFor('gift-batch', id),
            created_by_wallet: req.merchant.wallet_address, payment_status: 'pending',
        }).select().single());
        // No codes exist yet. The payment intent alone creates no entitlement.
        res.status(201).json({ batch });
    }));

    app.post('/gift-passes/:id/payment', authenticateMerchant, route(async (db, req, res) => {
        const batch = await batchFor(db, req.params.id, req.merchant.id);
        if (batch.payment_status !== 'pending') throw httpError(409, 'This batch is already finalized');
        const config = chainConfig();
        const transaction = await prepareCall(getServer(config.rpcUrl), {
            wallet: batch.created_by_wallet, contract: batch.token_contract_id, fn: 'transfer',
            args: [Address.fromString(batch.created_by_wallet).toScVal(), Address.fromString(batch.destination_wallet).toScVal(),
                nativeToScVal(integerUnits(String(batch.amount_units)), { type: 'i128' })],
            memo: batch.payment_memo, networkPassphrase: config.networkPassphrase,
        });
        res.json({ transaction_xdr: transaction, network_passphrase: config.networkPassphrase, batch });
    }));

    app.post('/gift-passes/confirm-payment', authenticateMerchant, route(async (db, req, res) => {
        const input = parse(z.object({ batch_id: z.string().uuid(), tx_hash: z.string().regex(/^[a-f0-9]{64}$/i) }).strict(), req.body || {});
        const batch = await batchFor(db, input.batch_id, req.merchant.id);
        if (batch.payment_status !== 'pending') throw httpError(409, 'This batch was already finalized; codes are shown only once', 'codes_already_revealed');
        const txHash = input.tx_hash.toLowerCase();
        await verifyPayment(getServer(chainConfig().rpcUrl), { ...batch, tx_hash: txHash });
        const codes = Array.from({ length: batch.quantity }, () => 'ORB-' + crypto.randomBytes(24).toString('hex'));
        const confirmed = await result(db.rpc('confirm_paid_gift_batch', {
            p_merchant_id: req.merchant.id, p_batch_id: batch.id, p_tx_hash: txHash,
            p_code_hashes: codes.map(codeHash),
        }));
        res.status(201).json({ passes: confirmed.passes.map((pass, index) => ({
            ...publicPass(pass), code: codes[index], claim_url: '/claim/' + codes[index],
        })) });
    }));

    app.post('/gift-passes/challenge', limiter, route(async (db, req, res) => {
        const input = parse(claimSchema, req.body || {});
        const pass = await claimable(db, input.code);
        res.json(await proof.issueChallenge(db, { wallet: input.wallet_address, planId: 'gift:' + pass.id }));
    }));

    app.post('/gift-passes/claim', limiter, route(async (db, req, res) => {
        const input = parse(claimSchema, req.body || {});
        const pass = await claimable(db, input.code);
        if (!(await proof.consumeProof(db, {
            wallet: input.wallet_address, planId: 'gift:' + pass.id, proof: input.wallet_proof,
        }))) throw httpError(401, 'A fresh proof of wallet ownership is required', 'wallet_proof_required');
        const claimed = await result(db.rpc('claim_paid_gift_pass', {
            p_code_hash: codeHash(input.code), p_wallet: input.wallet_address,
        }));
        if (!claimed) throw httpError(409, 'This pass was already claimed, revoked, or expired', 'claim_conflict');
        res.json({
            pass: publicPass({ ...claimed, plan_name: pass.plan_name }),
            entitlement: claimed.subscription_id ? {
                subscription_id: claimed.subscription_id,
                starts_at: claimed.starts_at || null,
                prepaid_until: claimed.prepaid_until || claimed.next_billing_date || null,
                payment_tx_hash: claimed.gift_payment_tx_hash || null,
            } : null,
        });
    }));

    app.post('/gift-passes/revoke', authenticateMerchant, route(async (db, req, res) => {
        const input = parse(z.object({ batch_id: z.string().uuid() }).strict(), req.body || {});
        await batchFor(db, input.batch_id, req.merchant.id);
        const rows = await result(db.from('gift_pass_codes').update({ state: 'revoked' })
            .eq('batch_id', input.batch_id).eq('merchant_id', req.merchant.id)
            .eq('state', 'unclaimed').select('id'));
        res.json({ revoked: rows?.length || 0 });
    }));

    app.delete('/gift-passes/:id', authenticateMerchant, route(async (db, req, res) => {
        const pass = await result(db.from('gift_pass_codes').update({ state: 'revoked' })
            .eq('id', req.params.id).eq('merchant_id', req.merchant.id).eq('state', 'unclaimed')
            .select('*').maybeSingle());
        if (!pass) throw httpError(404, 'Unclaimed gift pass not found');
        res.json({ revoked: true, pass: publicPass(pass) });
    }));
    app.patch('/gift-passes/:id', authenticateMerchant, (_req, res) => res.status(405).json({ error: 'Claims require proof of wallet ownership' }));
}

module.exports = { registerGiftPassRoutes, codeHash, publicPass };
