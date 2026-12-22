const { z } = require('zod');
const { createRateLimiter } = require('./rateLimit');
const {
    Asset,
    BASE_FEE,
    Horizon,
    Networks,
    Operation,
    StrKey,
    TransactionBuilder,
} = require('@stellar/stellar-sdk');

/**
 * Stellar testnet funding helpers for local development (#232).
 *
 *   fundTestnetAccount(publicKey)  creates/funds an account through Friendbot, retrying
 *                                  transient failures; an already funded account is not an error
 *   prepareUsdcTrustline(publicKey) builds an unsigned ChangeTrust transaction
 *   POST /api/dev/fund             exists only when explicitly enabled on testnet
 */

const TESTNET_FRIENDBOT_URL = 'https://friendbot.stellar.org';
const TESTNET_HORIZON_URL = 'https://horizon-testnet.stellar.org';
// Circle's USDC issuer on the Stellar testnet
const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

class DevFundingError extends Error {
    constructor(message, status = 500, code = 'dev_funding_failed') {
        super(message);
        this.name = 'DevFundingError';
        this.status = status;
        this.code = code;
    }
}

const isProduction = (env = process.env) => env.NODE_ENV === 'production';
const isTestnet = (env = process.env) =>
    env.STELLAR_NETWORK_PASSPHRASE === Networks.TESTNET;
const isEnabled = (env = process.env) =>
    env.ORBIT_ENABLE_DEV_FAUCET === 'true'
    && !isProduction(env)
    && isTestnet(env);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Friendbot answers 400 with an op_already_exists / createAccountAlreadyExist result
// when the account exists; that is success for an idempotent bootstrap.
const ALREADY_FUNDED = /op_already_exists|createAccountAlreadyExist|already (been )?funded/i;

/**
 * Funds `publicKey` through Friendbot. Network errors, 429 and 5xx responses are
 * retried with exponential backoff; other 4xx responses fail immediately.
 * Returns { funded, alreadyFunded, hash, attempts }.
 */
const fundTestnetAccount = async (publicKey, {
    friendbotUrl = TESTNET_FRIENDBOT_URL,
    fetchImpl = globalThis.fetch,
    maxAttempts = 4,
    baseDelayMs = 500,
    sleep = defaultSleep,
} = {}) => {
    if (!StrKey.isValidEd25519PublicKey(publicKey || '')) {
        throw new DevFundingError('public_key must be a valid Stellar account ID (G...)', 400, 'invalid_public_key');
    }

    const url = `${friendbotUrl.replace(/\/+$/, '')}?addr=${encodeURIComponent(publicKey)}`;
    let lastError = 'no response';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let retryable = true;
        try {
            const res = await fetchImpl(url);
            const text = await res.text().catch(() => '');
            if (res.ok) {
                let body = {};
                try { body = JSON.parse(text); } catch { /* Friendbot normally returns JSON */ }
                return { funded: true, alreadyFunded: false, hash: body.hash || body.id || null, attempts: attempt };
            }
            if (ALREADY_FUNDED.test(text)) {
                return { funded: false, alreadyFunded: true, hash: null, attempts: attempt };
            }
            lastError = `Friendbot responded ${res.status}: ${text.slice(0, 200)}`;
            retryable = res.status === 429 || res.status >= 500;
        } catch (err) {
            lastError = err?.message || String(err);
        }
        if (!retryable) throw new DevFundingError(lastError, 502, 'friendbot_rejected');
        if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
    throw new DevFundingError(`Friendbot funding failed after ${maxAttempts} attempts: ${lastError}`, 502, 'friendbot_unavailable');
};

/**
 * Builds an unsigned trustline transaction after verifying the asset and account.
 */
const prepareUsdcTrustline = async (publicKey, {
    server = new Horizon.Server(TESTNET_HORIZON_URL),
    assetCode = 'USDC',
    issuer = TESTNET_USDC_ISSUER,
    networkPassphrase = Networks.TESTNET,
} = {}) => {
    if (!StrKey.isValidEd25519PublicKey(publicKey || '')) {
        throw new DevFundingError('public_key must be a valid Stellar account ID (G...)', 400, 'invalid_public_key');
    }

    const asset = new Asset(assetCode, issuer);
    const assetId = `${assetCode}:${issuer}`;

    const { records = [] } = await server.assets().forCode(assetCode).forIssuer(issuer).call();
    if (!records.length) {
        throw new DevFundingError(`Asset ${assetId} does not exist on this network`, 404, 'asset_not_found');
    }

    let account;
    try {
        account = await server.loadAccount(publicKey);
    } catch (err) {
        if (err?.response?.status === 404 || err?.name === 'NotFoundError') {
            throw new DevFundingError('Account does not exist yet; fund it before adding a trustline', 409, 'account_not_funded');
        }
        throw err;
    }

    const existing = (account.balances || []).some((balance) =>
        balance.asset_code === assetCode && balance.asset_issuer === issuer);
    if (existing) return { created: false, alreadyExists: true, transaction_xdr: null, asset: assetId };

    const transaction = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
        .addOperation(Operation.changeTrust({ asset }))
        .setTimeout(60)
        .build();
    return {
        created: true,
        alreadyExists: false,
        transaction_xdr: transaction.toXDR(),
        asset: assetId,
    };
};

const fundRequestSchema = z.object({
    public_key: z.string(),
    trustline: z.boolean().default(true),
}).strict();

/**
 * Registers POST /api/dev/fund only when explicitly enabled outside production on testnet.
 * The wallet address is the only accepted credential; trustline transactions are unsigned.
 */
const registerDevFundingRoutes = (app, {
    env = process.env,
    getFetch = () => globalThis.fetch,
    getHorizonServer = () => null,
    store,
    windowMs = 60_000,
    ipLimit = 10,
    addressLimit = 3,
} = {}) => {
    if (!isEnabled(env)) return false;

    let defaultServer;
    const horizonServer = () => getHorizonServer()
        || (defaultServer ??= new Horizon.Server(env.DEV_FUND_HORIZON_URL || env.HORIZON_URL || TESTNET_HORIZON_URL));

    const ipLimiter = createRateLimiter({
        name: 'dev-faucet-ip',
        store,
        windowMs,
        limit: ipLimit,
        keyGenerator: (req) => req.ip,
        message: 'Too many faucet requests from this IP, please retry later',
    });
    const addressLimiter = createRateLimiter({
        name: 'dev-faucet-address',
        store,
        windowMs,
        limit: addressLimit,
        keyGenerator: (req) => req.body?.public_key,
        message: 'Too many faucet requests for this address, please retry later',
    });
    app.locals.devFaucetRateLimiters = { ip: ipLimiter, address: addressLimiter };

    app.post('/api/dev/fund', ipLimiter, addressLimiter, async (req, res) => {
        if (isProduction(process.env) || !isEnabled(env)) return res.status(404).json({ error: 'Not found' });
        const parsed = fundRequestSchema.safeParse(req.body || {});
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join(', ') });
        const { public_key: publicKey, trustline } = parsed.data;

        try {
            const funding = await fundTestnetAccount(publicKey, {
                friendbotUrl: env.DEV_FRIENDBOT_URL || TESTNET_FRIENDBOT_URL,
                fetchImpl: getFetch() || globalThis.fetch,
            });

            const trustlineResult = trustline
                ? await prepareUsdcTrustline(publicKey, {
                    server: horizonServer(),
                    issuer: env.DEV_USDC_ISSUER || TESTNET_USDC_ISSUER,
                })
                : { skipped: true, reason: 'trustline not requested' };

            res.status(200).json({
                public_key: publicKey,
                funding,
                trustline: trustlineResult,
            });
        } catch (err) {
            if (err instanceof DevFundingError) return res.status(err.status).json({ error: err.message, code: err.code });
            console.error('Dev funding failed:', err);
            res.status(502).json({ error: err.message || 'Dev funding failed', code: 'dev_funding_failed' });
        }
    });
    return true;
};

module.exports = {
    TESTNET_FRIENDBOT_URL,
    TESTNET_HORIZON_URL,
    TESTNET_USDC_ISSUER,
    DevFundingError,
    fundTestnetAccount,
    prepareUsdcTrustline,
    registerDevFundingRoutes,
};
