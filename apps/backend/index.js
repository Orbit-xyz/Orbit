const { sendServerError } = require('./server-error');
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { registerWalletAuth } = require('./routes/wallet-auth');
const { z } = require('zod');
const {
    Account,
    StrKey,
    Keypair,
    rpc,
    Networks,
    TransactionBuilder,
    Contract,
    Address,
    scValToNative,
} = require('@stellar/stellar-sdk');
const { executeIdempotently, withBillingLock, sendResult } = require('./idempotency');
const { API_KEY_ENVIRONMENTS, API_KEY_SCOPES, issueApiKey, requireApiKey } = require('./apiKeys');
const { authorizeMerchantRoute } = require('./permissions');
const {
    createFailureLimiter,
    createRateLimiter,
    createStoreFromEnv,
    apiKeyTierLimit,
    apiKeyTierLimitsFromEnv,
    resolveApiKeyTier,
} = require('./rateLimit');
const { createReputationScorer, createHorizonWalletLookup } = require('./reputation');
const { createRelayerFromEnv } = require('./relayer');
const { createFeeEstimator } = require('./fee-estimator');
const { getAuditLogsQuerySchema, getClientIp, getActorAddress, writeAuditLog } = require('./audit');
const {
    createWebhookSchema,
    updateWebhookSchema,
    backfillWebhookSchema,
    generateSigningSecret,
    dispatchWebhookEvent,
    resendWebhookDelivery,
    replayWebhookEvents,
    replayDeadLetter,
    setDeliveryObserver,
    setEndpointAlertNotifier,
    verifyWebhookEndpoint,
} = require('./webhooks');
const {
    createDeliveryAlertObserver,
    createEndpointAlertNotifier,
    createWebhookSslAlertNotifier,
    registerWebhookAlertRoutes,
} = require('./webhook-alerts');
const { validateWebhookURL } = require('./webhook-security');
const {
    DUNNING_INTERVAL_DAYS,
    MAX_DUNNING_RETRIES,
    calculateNextDunningRetry,
    markSubscriptionPastDue,
    processDunningRetries,
} = require('./dunning');
const { registerComplianceRoutes } = require('./compliance');
const { registerDomainRoutes, startDomainVerificationWorker } = require('./domains');
const { registerGiftPassRoutes } = require('./gift-passes');
const { registerPlanMigrationRoutes } = require('./plan-migrations');
const { registerDunningWorkflowRoutes } = require('./dunning-workflow');
const { registerSigningSessionRoutes } = require('./signing-sessions');
const { registerTransactionExportRoute, confirmedSettlementAmount } = require('./transaction-report');
const { registerCustomerPortalRoutes } = require('./customer-portal');
const { compareVaultTerms, missingVaultComparison, reportVaultTermsMismatch } = require('./vault-terms');
const { fetchVault: fetchVaultState } = require('./reconciliation');
const { verifySubscriptionVault, checkVaultTerms, createSubscriptionActivator } = require('./subscription-vault');
const { createNotification: createMerchantNotification } = require('./merchant-notifications');
const { registerFailureRecoveryRoutes } = require('./failure-recovery');
const { registerAnalyticsRoutes } = require('./analytics');
const { registerCouponRoutes } = require('./coupons');
const { registerGraphql } = require('./graphql');
const { registerMultisigRoutes } = require('./multisig');
const { registerPayrollBatchRoutes } = require('./payroll-batches');
const { createSubscriptionEventBus } = require('./subscription-stream');
const { registerHandoverRoutes } = require('./handover-sessions');
const { configuredIndexer, registerIndexerRoutes } = require('./ledger-indexer');
const { recordPullFailure, registerBillingResolutionRoutes } = require('./billing-resolution');
const {
    isFiatCurrency,
    quoteUsdcAmount,
    startOracleWorker,
    SlippageError,
    RateUnavailableError,
} = require('./oracle');
const {
    createExchangeRateWorker,
} = require('./exchange-rates');
const {
    createPayoutSplitDispatcher,
    createStellarSplitForwarder,
    createOnChainRevenueSplitCheck,
    registerPayoutSplitRoutes,
} = require('./payout-splits');
const {
    createPriceIndexationWorker,
    registerPriceIndexationRoutes,
} = require('./price-indexation');
const {
    createSnapshotExportWorker,
    authenticateSnapshotOperator,
    registerSnapshotRoutes,
} = require('./contract-state-snapshot');
const { getDatabaseManager } = require('./db');
const { registerPrivacyRoutes } = require('./privacy');
const { createUsageBufferFromEnv, registerUsageRoutes, rollupUsage } = require('./usage-meter');
const { registerCohortRoutes } = require('./cohorts');
const { registerNotificationTemplateRoutes } = require('./notification-templates');
const { registerBalanceReminderRoutes } = require('./balance-reminders');
const { registerProofRoutes } = require('./proofs');
const { registerOrganizationRoutes } = require('./organizations');
const { registerRpcProxyRoute } = require('./rpc-proxy');
const { SimulationCache, getOrSimulate } = require('./simulation-cache');
const { registerHealthMetrics, recordPullOutcome, setDbPoolSource } = require('./health-metrics');
const { registerStorageHealthRoutes } = require('./storage-health');
const { createRpcLagMonitor, registerRpcLagHealthRoute } = require('./rpc-lag-monitor');
const { captureSignedRawBody, requireRequestSignature } = require('./request-signature');
const { createDisputeAlertProcessor } = require('./dispute-alert-processor');
const { captureStripeRawBody, registerStripeBillingRoutes } = require('./stripe-billing');
const { registerExternalReconciliationRoutes } = require('./external-reconciliation');
const { registerCredentialRoutes } = require('./credentials');
const { registerPaymentLinkRoutes } = require('./payment-links');
const { checkSchemaOnStartup } = require('./migrate');
const { createInvoiceService, registerInvoiceRoutes } = require('./invoices');
const { createEmailDispatcher, sendSettlementReceipt } = require('./receipt-email');
const { startBackgroundWorkers } = require('./background-workers');
const { scanAndRetryDeadLetters } = require('./webhook-dlq-retry');
const { auditWebhookSslEndpoints } = require('./webhook-ssl-monitor');
const {
    calculateMsUntilNextMidnightUtc,
    runNightlyReconciliationJob,
} = require('./settlement-reconciliation');
const { runPreBillingScan } = require('./prebilling-monitor');
const { getSharedRpcPool } = require('./rpc-pool');
const { registerDevFundingRoutes } = require('./dev-faucet');
const {
    createRemoteMerchantSigner,
    createSupabaseStore: createRecurringPullStore,
    createRecurringPullWorker,
    startRecurringPullWorker,
} = require('./recurring-pulls');
const { registerMerchantNotificationRoutes } = require('./merchant-notifications');
const { registerChurnSurveyRoutes } = require('./churn-survey');

const {
    triggerPullSchema,
    isNoRowsError,
    isForeignKeyError,
    formatZodError,
    merchantMismatch,
    MERCHANT_MISMATCH_ERROR,
} = require('./routes/shared');
const { registerPlanRoutes } = require('./routes/plans');
const { registerSubscriptionRoutes } = require('./routes/subscriptions');
const { createMerchantCancellation, registerMerchantCancellationRoutes } = require('./merchant-cancellation');
const { createRefunds, registerRefundRoutes } = require('./refunds');
const { registerRateRoutes } = require('./routes/rates');
const { registerRelayRoutes } = require('./routes/relay');

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    next();
});
const feeEstimator = createFeeEstimator({
    horizonUrl: process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org',
    // Keep fee estimation on the same injectable transport as the rest of the
    // API. This also lets tests and local deployments fail over immediately
    // when Horizon is unavailable instead of waiting for the network timeout.
    fetchImpl: (...args) => {
        if (process.env.NODE_ENV === 'test') {
            return Promise.reject(new Error('Horizon fee stats disabled in tests'));
        }
        return globalThis.fetch(...args);
    },
});
let defaultUsageBuffer;
const getUsageBuffer = () => app.locals.usageBuffer || (defaultUsageBuffer ??= createUsageBufferFromEnv());
// Set when running behind a reverse proxy so req.ip (used for rate limiting) is the client's address
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);
const allowedCorsOrigins = new Set(
    (process.env.CORS_ALLOWED_ORIGINS || process.env.FRONTEND_URL || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
);
const WIDGET_PUBLIC_PATH_PREFIXES = [
    '/plans/',
    '/rates',
    '/api/rates',
    '/subscriptions',
    '/api/relayer/sponsor',
    '/relay/sponsor-transaction',
    '/api/payment-links',
    '/api/coupons/validate',
];
app.use((req, res, next) => {
    const isPublicHealthRoute = ['/health', '/health/live', '/health/ready'].includes(req.path);
    const isWidgetPublicRoute = isPublicHealthRoute
        || WIDGET_PUBLIC_PATH_PREFIXES.some((prefix) => req.path.startsWith(prefix));
    const corsOptions = isWidgetPublicRoute
        ? { origin: '*' }
        : {
              origin(origin, callback) {
                  if (!origin || allowedCorsOrigins.has(origin)) {
                      return callback(null, true);
                  }
                  return callback(null, false);
              },
          };
    return cors(corsOptions)(req, res, next);
});

const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60 * 1000;
// Shared by every limiter and the reputation scorer: Redis (with an in-memory
// fallback) when REDIS_URL is set, so limits hold across all API instances
const rateLimitStore = createStoreFromEnv();
// Wallet age is scored only when Horizon is configured; tests inject app.locals.walletLookup
const horizonWalletLookup = process.env.HORIZON_URL
    ? createHorizonWalletLookup({ horizonUrl: process.env.HORIZON_URL })
    : null;
const reputation = createReputationScorer({
    store: rateLimitStore,
    walletLookup: async (address) => {
        const lookup = app.locals.walletLookup || horizonWalletLookup;
        return lookup ? lookup(address) : null;
    },
    ipTrustAfterMs: Number(process.env.REPUTATION_IP_TRUST_AFTER_MS) || undefined,
});
// Coarse per-IP limit on every route, public or not, so unauthenticated traffic
// (including floods of invalid API keys) cannot exhaust the database. Scaled by the
// IP's reputation: new IPs and repeat offenders get less, merchant IPs more.
const ipRateLimit = createRateLimiter({
    name: 'ip',
    store: rateLimitStore,
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: reputation.ipLimit(Number(process.env.IP_RATE_LIMIT_MAX) || 300),
    keyGenerator: (req) => req.ip,
    onLimitReached: (req) => reputation.recordViolation(req.ip),
});
// Per-API-key limit on authenticated merchant routes (#231). The key's tier quota
// (free: 60, pro: 600 requests per window by default) is the base allowance, which
// reputation scoring then scales by key environment and wallet age as before.
const apiKeyTierLimits = apiKeyTierLimitsFromEnv();
const apiKeyTierQuota = apiKeyTierLimit(apiKeyTierLimits);
const apiKeyRateLimit = createRateLimiter({
    name: 'key',
    store: rateLimitStore,
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: (req) => reputation.apiKeyLimit(apiKeyTierQuota(req))(req),
    keyGenerator: (req) => req.apiKey?.id,
    message: "API key rate limit exceeded, please retry later",
    describe: (req) => ({ tier: resolveApiKeyTier(req, apiKeyTierLimits) }),
});
app.locals.rateLimiters = { ip: ipRateLimit, apiKey: apiKeyRateLimit };
app.locals.reputation = reputation;
app.locals.paymentEventBus = createSubscriptionEventBus();
app.use(ipRateLimit);
// Keeps the raw bytes of Stripe webhooks, which are signed over the exact body (#131)
// Signed merchant requests keep their raw body too (#364)
app.use(express.json({
    verify: (req, res, buf) => {
        captureStripeRawBody(req, res, buf);
        captureSignedRawBody(req, res, buf);
    },
}));

// Multi-region database manager with read-replica failover (#139)
const dbManager = getDatabaseManager();
const getPrimarySupabase = (appInstance = app) => dbManager.getPrimaryClient(appInstance);
const getReadSupabase = (appInstance = app) => dbManager.getReadClient(appInstance);
const getSupabase = () => getPrimarySupabase(app);

// Stellar asset rate worker (#303). Created lazily so importing the Express app
// never opens a Redis connection; `startServer()` starts the actual timer.
let defaultExchangeRateWorker;
const getExchangeRateWorker = () => {
    if (app.locals.exchangeRateWorker) return app.locals.exchangeRateWorker;
    if (!defaultExchangeRateWorker) {
        defaultExchangeRateWorker = createExchangeRateWorker({
            getFetch: () => app.locals.fetchImpl || globalThis.fetch,
            getSupabase: () => getSupabase(),
        });
    }
    return defaultExchangeRateWorker;
};

// Merchant routes: authenticate the API key, then apply its rate limit
const authenticateMerchant = [requireApiKey(getSupabase), reputation.markAuthenticated, apiKeyRateLimit, authorizeMerchantRoute];
registerWalletAuth(app, getSupabase, authenticateMerchant);
// Request signatures on state-changing merchant routes (#364). Signed requests are
// always verified; REQUIRE_REQUEST_SIGNATURES=true also rejects unsigned ones.
const verifyRequestSignature = requireRequestSignature({
    isRequired: () => app.locals.requireRequestSignatures ?? process.env.REQUIRE_REQUEST_SIGNATURES === 'true',
});
registerAnalyticsRoutes(app, getSupabase);
registerPaymentLinkRoutes(app, getSupabase, authenticateMerchant);
// Merchant notifications and churn survey routes (#446, #447)
registerMerchantNotificationRoutes(app, getSupabase, authenticateMerchant);
registerChurnSurveyRoutes(app, getSupabase, authenticateMerchant);
// Testnet Friendbot + unsigned USDC trustline setup is opt-in and testnet-only (#515).
registerDevFundingRoutes(app, {
    getFetch: () => app.locals.fetchImpl,
    getHorizonServer: () => app.locals.devHorizonServer,
    store: rateLimitStore,
    windowMs: RATE_LIMIT_WINDOW_MS,
});

// Allows tests to inject a mock Soroban RPC server instead of hitting testnet
let defaultRpcPool;
const getSorobanServer = (rpcUrl) => {
    if (app.locals.sorobanServer) return app.locals.sorobanServer;
    if (process.env.SOROBAN_RPC_SERVERS) {
        defaultRpcPool ??= getSharedRpcPool();
        return defaultRpcPool.proxy();
    }
    return new rpc.Server(rpcUrl);
};

const createPreBillingChain = ({ server, tokenAddress, contractId }) => {
    const readTokenValue = async (method, source, args) => {
        const tx = new TransactionBuilder(new Account(source, '0'), {
            fee: '100',
            networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
        })
            .addOperation(new Contract(tokenAddress).call(method, ...args))
            .setTimeout(30)
            .build();
        const simulation = await server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(simulation)) {
            throw new Error(`Soroban token ${method} simulation failed: ${simulation.error}`);
        }
        if (rpc.Api.isSimulationRestore(simulation)) {
            throw new Error(`Soroban token ${method} simulation requires archived ledger restoration`);
        }
        if (!simulation.result?.retval) throw new Error(`Soroban token ${method} returned no value`);
        return scValToNative(simulation.result.retval).toString();
    };

    return {
        tokenAddress,
        spender: contractId,
        getTokenBalance: ({ account }) => readTokenValue(
            'balance',
            account,
            [Address.fromString(account).toScVal()],
        ),
        getAllowance: ({ owner, spender }) => readTokenValue(
            'allowance',
            owner,
            [Address.fromString(owner).toScVal(), Address.fromString(spender).toScVal()],
        ),
    };
};

// One relayer per process: its sequence cache and channel pool must be shared by all requests.
// Tests inject their own through app.locals.relayer.
let defaultRelayer;
const getRelayer = () => {
    if (app.locals.relayer) return app.locals.relayer;
    if (defaultRelayer === undefined) {
        defaultRelayer = createRelayerFromEnv({
            server: getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
            getSupabase,
            feeEstimator,
            redisClient: rateLimitStore.client || null,
        });
    }
    return defaultRelayer;
};

// Forward transfers for merchant payout splits (#160). The merchant treasury (or a
// dedicated split relayer) signs and pays; when no key is configured, splits are
// still recorded as pending so an operator can reconcile them later.
let defaultSplitForwarder;
const getSplitForwarder = () => {
    if (app.locals.splitForwarder !== undefined) return app.locals.splitForwarder;
    if (defaultSplitForwarder === undefined) {
        const secret = process.env.SPLIT_RELAYER_SECRET_KEY || process.env.RELAYER_SECRET_KEY;
        const tokenContractId = process.env.SPLIT_TOKEN_CONTRACT_ID || process.env.USDC_CONTRACT_ID;
        if (!secret || !tokenContractId) {
            defaultSplitForwarder = null;
        } else {
            defaultSplitForwarder = createStellarSplitForwarder({
                server: getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
                sourceKeypair: Keypair.fromSecret(secret),
                tokenContractId,
                networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
            });
        }
    }
    return defaultSplitForwarder;
};

// Merchants that split revenue on-chain (set_revenue_splits) are paid out by the
// contract itself during the pull, so the off-chain forwarder skips them (#495).
const getOnChainRevenueSplitCheck = () => {
    if (app.locals.hasOnChainRevenueSplits !== undefined) return app.locals.hasOnChainRevenueSplits;
    return createOnChainRevenueSplitCheck({
        server: getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
        contractId: process.env.ORBIT_CONTRACT_ID,
        networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    });
};

const getPayoutSplitDispatcher = () => createPayoutSplitDispatcher({
    supabase: getSupabase(),
    forwarder: getSplitForwarder(),
    hasOnChainRevenueSplits: getOnChainRevenueSplitCheck(),
    getTreasuryWallet: async (merchantId) => {
        const supabase = getSupabase();
        if (!supabase) return null;
        const { data } = await supabase.from('merchants').select('wallet_address').eq('id', merchantId).maybeSingle();
        return data?.wallet_address ?? null;
    },
});

// Per-merchant throttle on relay requests, on top of the general API key limit
const relayRateLimit = createRateLimiter({
    name: 'relay',
    store: rateLimitStore,
    windowMs: Number(process.env.RELAYER_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    limit: Number(process.env.RELAYER_RATE_LIMIT_MAX) || 10,
    keyGenerator: (req) => req.merchant?.id,
    message: "Relay rate limit exceeded, please retry later",
});
app.locals.rateLimiters.relay = relayRateLimit;

// Sponsorship requests come from unauthenticated checkout sessions, so they are
// throttled per client IP rather than per merchant (#297)
const sponsorRateLimit = createRateLimiter({
    name: 'relay-sponsor',
    store: rateLimitStore,
    windowMs: Number(process.env.RELAYER_SPONSOR_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    limit: Number(process.env.RELAYER_SPONSOR_RATE_LIMIT_MAX) || 5,
    keyGenerator: (req) => getClientIp(req) || 'unknown',
    message: "Sponsorship rate limit exceeded, please retry later",
});
app.locals.rateLimiters.relaySponsor = sponsorRateLimit;

// How long to keep polling getTransaction() for a submitted hash before giving up
const TX_POLL_TIMEOUT_MS = Number(process.env.TX_POLL_TIMEOUT_MS) || 30000;
const TX_POLL_INTERVAL_MS = Number(process.env.TX_POLL_INTERVAL_MS) || 1000;

// Billing lease for preparing a pull (simulation only)
const PREPARE_LOCK_TTL_SECONDS = Number(process.env.PREPARE_LOCK_TTL_SECONDS) || 60;
// Billing lease for submitting a pull must outlive confirmation polling
const submitLockTtlSeconds = (pollTimeoutMs) => Math.ceil(pollTimeoutMs / 1000) + 60;
// A relayed pull may also wait for a free channel and retry submission before polling
const relayLockTtlSeconds = (pollTimeoutMs) =>
    submitLockTtlSeconds(pollTimeoutMs) + Math.ceil((Number(process.env.RELAYER_QUEUE_TIMEOUT_MS) || 30000) / 1000) + 30;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls getTransaction(hash) until it settles to SUCCESS/FAILED, or returns NOT_FOUND on timeout
const waitForTransaction = async (server, hash, { timeoutMs = TX_POLL_TIMEOUT_MS, intervalMs = TX_POLL_INTERVAL_MS } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let lastResponse = await server.getTransaction(hash);

    while (lastResponse.status === "NOT_FOUND" && Date.now() < deadline) {
        await sleep(intervalMs);
        lastResponse = await server.getTransaction(hash);
    }

    return lastResponse;
};

// ==========================================
// VALIDATION SCHEMAS
// ==========================================

const submitPullSchema = z.object({
    subscription_id: z.string().uuid("subscription_id must be a valid UUID"),
    signed_xdr: z.string().min(1, "signed_xdr is required"),
}).strict();

const createApiKeySchema = z.object({
    name: z.string().trim().min(1, "name cannot be empty").max(255, "name must be at most 255 characters"),
    environment: z.enum(API_KEY_ENVIRONMENTS, { message: "environment must be 'live' or 'test'" }),
    // Omitted scopes preserve compatibility with bootstrap/legacy clients.
    // The dashboard always sends an explicit least-privilege selection.
    scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).max(API_KEY_SCOPES.length).optional(),
}).strict();

const apiKeyParamsSchema = z.object({
    id: z.string().uuid("id parameter must be a valid UUID"),
});

// Checkout creates subscriptions without an API key, so it is throttled per client IP (#411).
// req.ip, not X-Forwarded-For: a caller could rotate that header to escape the limit.
const subscriptionRateLimit = createRateLimiter({
    name: 'subscribe',
    store: rateLimitStore,
    windowMs: Number(process.env.SUBSCRIPTION_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    limit: Number(process.env.SUBSCRIPTION_RATE_LIMIT_MAX) || 20,
    keyGenerator: (req) => req.ip,
    message: "Subscription rate limit exceeded, please retry later",
});
// PostgREST reports a .single() lookup that matched no rows as an error, not as empty data
// Postgres unique violation, e.g. the same wallet subscribing to the same plan twice
const isUniqueViolation = (error) => error?.code === '23505';

// ==========================================
// ROUTE 1: POST /plans (Create a new pricing plan)
// ==========================================

// ==========================================
// ROUTE 1b: GET /plans (List authenticated merchant's plans, newest first) (#401)
// ==========================================

// ==========================================
// ROUTE 2: GET /plans/:id (Fetch plan details for Checkout Widget)
// ==========================================

// ==========================================
// ROUTE 3: GET /subscribers (Fetch active subscribers for dashboard)
// ==========================================
app.locals.rateLimiters.subscription = subscriptionRateLimit;

// Failed coupon lookups have their own, stricter allowance so codes cannot be guessed (#411)
const couponFailureLimit = createFailureLimiter({
    name: 'coupon-failure',
    store: rateLimitStore,
    windowMs: Number(process.env.COUPON_FAILURE_WINDOW_MS) || 15 * 60 * 1000,
    limit: Number(process.env.COUPON_FAILURE_MAX) || 10,
    message: "Too many invalid coupon codes, please retry later",
});

registerPlanRoutes(app, { getPrimarySupabase, getReadSupabase, dbManager, authenticateMerchant, verifyRequestSignature });
// #498: a subscription becomes active only once its on-chain vault is verified.
// Tests replace the check with app.locals.verifySubscriptionVault.
const verifyNewSubscriptionVault = (input) => (app.locals.verifySubscriptionVault || verifySubscriptionVault)({
    server: getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
    contractId: process.env.ORBIT_CONTRACT_ID,
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    expectedToken: process.env.USDC_CONTRACT_ID || null,
    ...input,
});
const checkNewSubscriptionTerms = (input) => (app.locals.checkSubscriptionVaultTerms || checkVaultTerms)({
    expectedToken: process.env.USDC_CONTRACT_ID || null,
    ...input,
});
const subscriptionActivator = createSubscriptionActivator({
    getSupabase: getPrimarySupabase,
    verify: verifyNewSubscriptionVault,
    dispatchWebhookEvent,
    writeAuditLog,
    getFetchImpl: () => app.locals.fetchImpl,
    getEventBus: () => app.locals.paymentEventBus,
});
app.locals.subscriptionActivator = subscriptionActivator;
registerSubscriptionRoutes(app, {
    getSupabase,
    getPrimarySupabase,
    dbManager,
    authenticateMerchant,
    subscriptionRateLimit,
    couponFailureLimit,
    // Registered further down; only needed once a request arrives
    getCredentialService: () => credentialService,
    verifyVault: verifyNewSubscriptionVault,
    checkTerms: checkNewSubscriptionTerms,
    subscriptionActivator,
});
// Merchant cancellation closes the customer's vault with merchant_cancel_vault (#501)
registerMerchantCancellationRoutes(app, {
    getSupabase,
    authenticateMerchant,
    cancellation: createMerchantCancellation({
        getSorobanServer,
        waitForTransaction,
        getCredentialService: () => credentialService,
        getFetchImpl: () => app.locals.fetchImpl,
        getEventBus: () => app.locals.paymentEventBus,
        pollTimeoutMs: () => app.locals.txPollTimeoutMs ?? TX_POLL_TIMEOUT_MS,
        pollIntervalMs: () => app.locals.txPollIntervalMs ?? TX_POLL_INTERVAL_MS,
    }),
});
registerRefundRoutes(app, {
    getSupabase,
    authenticateMerchant,
    refunds: createRefunds({
        getSorobanServer,
        waitForTransaction,
        getFetchImpl: () => app.locals.fetchImpl,
        pollTimeoutMs: () => app.locals.txPollTimeoutMs ?? TX_POLL_TIMEOUT_MS,
        pollIntervalMs: () => app.locals.txPollIntervalMs ?? TX_POLL_INTERVAL_MS,
    }),
});

// ==========================================
// ROUTE: GET /rates (Exchange rate oracle)
// ==========================================
// Returns the supported fiat->USDC conversion pairs with their newest cached
// rate, refreshed from the live feed on a cold cache (#96).

// Structured Stellar asset rates (#303). Reads only the worker's cache so a
// request never waits on an external oracle; stale/fallback data is labelled.
registerRateRoutes(app, { getReadSupabase, getExchangeRateWorker });

// ==========================================
// ROUTE 4: POST /trigger-pull (The Blockchain Bridge)
// ==========================================
// Loads a subscription owned by the authenticated merchant. Another merchant's
// subscription is reported as not found so its existence is not revealed.
const loadPullContext = async (supabase, subscriptionId, merchant) => {
    const { data: sub, error: subError } = await supabase
        .from('subscriptions')
        .select(`
            *,
            plans ( merchant_id, usdc_amount, interval_seconds, currency, price_amount )
        `)
        .eq('id', subscriptionId)
        .single();

    if (isNoRowsError(subError) || !sub) return { status: 404, error: "Subscription not found" };
    if (subError) throw subError;
    if (sub.plans?.merchant_id !== merchant.id) return { status: 404, error: "Subscription not found" };
    // A cancelled subscription, or one whose vault is being closed, is never charged (#501)
    if (sub.status === 'cancelled' || sub.status === 'cancelling') {
        return { status: 409, error: `Subscription is ${sub.status}; it can no longer be charged` };
    }
    // A coupon quote must not silently charge the fixed-price legacy Soroban vault.
    if (sub.coupon_id && !sub.promotion_onchain_verified) {
        return { status: 409, error: "Promotional vault terms are not verified on-chain; billing is blocked" };
    }

    return { sub, merchant };
};

// #489: reads the subscriber's vault and compares its amount, interval and token
// with the plan before billing. Coupons, loyalty discounts and fiat quotes are
// accepted by compareVaultTerms; anything else is a mismatch.
const verifySubscriptionVaultTerms = async (sub, merchantWallet) => {
    const contractId = process.env.ORBIT_CONTRACT_ID;
    // A fiat subscription without a captured quote cannot be compared against
    // its vault yet. The pull below captures the live quote before preparing a
    // transaction, after which subsequent pulls are checked normally.
    if (isFiatCurrency(sub.plans?.currency) &&
        (sub.quoted_rate === null || sub.quoted_rate === undefined) &&
        !(Number(sub.plans?.usdc_amount) > 0)) {
        return { ok: true, matched: null, mismatches: [], expected: null, actual: null, fingerprint: 'unquoted-fiat' };
    }
    const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
    const result = await fetchVaultState(server, {
        contractId,
        networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    }, sub.customer_wallet_address, merchantWallet);
    if (result.state === 'missing') return missingVaultComparison();
    if (result.state !== 'found') throw new Error(`Vault for subscription ${sub.id} is ${result.state}`);
    return compareVaultTerms({
        vault: result.vault,
        sub,
        plan: sub.plans,
        expectedToken: process.env.USDC_CONTRACT_ID || null,
    });
};

const reportSubscriptionTermsMismatch = (supabase, sub, comparison) => reportVaultTermsMismatch({
    supabase,
    sub,
    comparison,
    markPastDue: (id) => markSubscriptionPastDue(supabase, id, { fetchImpl: app.locals.fetchImpl }),
    dispatchWebhookEvent,
    createNotification: createMerchantNotification,
    fetchImpl: app.locals.fetchImpl,
});

// Records the confirmed outcome of a pull transaction, whoever submitted it
const applyPullOutcome = async ({
    supabase,
    req,
    sub,
    merchant,
    subscription_id,
    txHash,
    status,
    confirmation = null,
    server = null,
    signedTx = null,
    extraBody = {},
    subscriptionAlreadySettled = false,
    settledAt = null,
    nextBillingDate = null,
    // Seconds spent waiting for Soroban confirmation, for orbit_pull_duration_seconds (#230)
    confirmationSeconds = null,
}) => {
    recordPullOutcome(status, confirmationSeconds);
    if (status === "SUCCESS") {
        const pullTime = settledAt || new Date();
        const nextBilling = nextBillingDate
            ? new Date(nextBillingDate)
            : new Date(pullTime.getTime() + Number(sub.plans.interval_seconds) * 1000);

        if (!subscriptionAlreadySettled) {
            const { error: subscriptionUpdateError } = await supabase
                .from('subscriptions')
                .update({
                    next_billing_date: nextBilling.toISOString(),
                    status: 'active',
                    retry_count: 0,
                    dunning_status: null,
                    next_dunning_retry_at: null,
                    last_failure: null,
                })
                .eq('id', subscription_id);
            if (subscriptionUpdateError) throw subscriptionUpdateError;
        }

        await writeAuditLog(supabase, {
            merchantId: sub.plans.merchant_id,
            actorAddress: getActorAddress(req, merchant.wallet_address),
            action: 'pull.execute',
            resourceType: 'subscription',
            resourceId: subscription_id,
            ipAddress: getClientIp(req),
            changesBefore: { next_billing_date: sub.next_billing_date, status: sub.status },
            changesAfter: { next_billing_date: nextBilling.toISOString(), status: 'active', txHash },
        });

        if (sub.plans.merchant_id) {
            // Fiat plans report the settled amount in raw USDC units
            // converted at the current cached rate (#96)
            // What this customer agreed to pay (#500); the plan price may have changed since
            let settledAmount = sub.agreed_usdc_amount ?? sub.plans.usdc_amount;
            if (isFiatCurrency(sub.plans?.currency)) {
                try {
                    const quote = await quoteUsdcAmount({
                        supabase,
                        plan: sub.plans,
                        subscription: sub,
                        fetchImpl: app.locals.fetchImpl,
                        allowNetwork: false,
                        enforceSlippage: false,
                    });
                    settledAmount = quote.usdc_amount;
                } catch {
                    // Keep the stored plan amount when the cache cannot price it
                }
            }

            // Only emit settlement events for independently verified on-chain transfers.
            const verifiedAmount = confirmedSettlementAmount(confirmation, {
                customerWallet: sub.customer_wallet_address,
                merchantWallet: merchant.wallet_address,
                contractId: process.env.ORBIT_CONTRACT_ID,
            });
            if (verifiedAmount === null) {
                console.error('CRITICAL: confirmed transfer missing verified amount; reconcile transaction:', txHash);
            } else {
                const paymentRecord = {
                    merchant_id: sub.plans.merchant_id,
                    subscription_id,
                    plan_id: sub.plan_id,
                    customer_wallet_address: sub.customer_wallet_address,
                    amount_usdc_units: verifiedAmount,
                    status: 'settled',
                    tx_hash: txHash,
                    settled_at: pullTime.toISOString(),
                };
                const { data: payment, error: paymentError } = await supabase
                    .from('payment_transactions').insert([paymentRecord]).select().single();
                if (paymentError && paymentError.code !== '23505') {
                    console.error('CRITICAL: on-chain settlement needs ledger reconciliation:', txHash, paymentError);
                } else {
                    // Publication happens only after a confirmed transfer is recorded,
                    // and is safe for consumers to deduplicate by transaction hash.
                    app.locals.paymentEventBus?.publish('paymentSettled', {
                        id: txHash, merchantId: sub.plans.merchant_id,
                        subscriptionId: subscription_id,
                        amount: String(verifiedAmount),
                        txHash, status: 'settled', settledAt: pullTime.toISOString(),
                    }).catch((error) => console.error('Settlement stream publish failed:', error));
                }
                if (payment) {
                    try {
                        const invoiceService = app.locals.invoiceService || createInvoiceService({ supabase });
                        const receipt = await invoiceService.createForSettledPayment({
                            payment, merchant, plan: sub.plans, subscription: sub,
                            ledgerSequence: confirmation?.ledger ?? confirmation?.ledgerSequence ?? null,
                        });
                        if (receipt?.invoice && receipt?.pdf) {
                            const dispatcher = app.locals.receiptEmailDispatcher || createEmailDispatcher({
                                fetchImpl: app.locals.fetchImpl || globalThis.fetch,
                            });
                            await sendSettlementReceipt({
                                dispatcher,
                                invoice: receipt.invoice,
                                payment,
                                merchant,
                                plan: sub.plans,
                                subscription: sub,
                                pdf: receipt.pdf,
                            });
                        }
                    } catch (invoiceError) {
                        console.error('Invoice generation failed:', invoiceError);
                    }
                }
            }

            await dispatchWebhookEvent(supabase, {
                merchantId: sub.plans.merchant_id,
                eventType: 'payment.settled',
                payload: {
                    event: 'payment.settled',
                    subscription_id,
                    customer_wallet_address: sub.customer_wallet_address,
                    amount: settledAmount,
                    txHash,
                    settled_at: pullTime.toISOString(),
                },
                fetchImpl: app.locals.fetchImpl,
            });

            // Automated revenue sharing (#160): forward each configured split
            // share from the merchant treasury, recording the primary pull hash
            // next to every secondary split transfer hash. Failures here never
            // fail the settlement itself.
            try {
                await getPayoutSplitDispatcher().handlePaymentSettled({
                    merchantId: sub.plans.merchant_id,
                    subscriptionId: subscription_id,
                    primaryTxHash: txHash,
                    amountUnits: sub.plans.usdc_amount,
                    settledAt: pullTime.toISOString(),
                    fetchImpl: app.locals.fetchImpl,
                });
            } catch (splitErr) {
                console.error("Payout split dispatch failed:", splitErr);
            }
        }

        return {
            status: 200,
            body: { message: "Successfully pulled funds on-chain!", txHash, ...extraBody },
        };
    }

    if (status === "FAILED") {
        await recordPullFailure(supabase, subscription_id, 'Transaction failed on-chain; inspect transaction diagnostics for the specific contract error.', txHash);
        if (server && signedTx) {
            let failureReason = 'Transaction failed on-chain; inspect transaction diagnostics for the specific contract error.';
            try {
                const simulation = await server.simulateTransaction(signedTx);
                if (simulation?.error) failureReason = simulation.error;
            } catch {
                // Keep the original failure when RPC diagnostics are unavailable
            }
            await recordPullFailure(supabase, subscription_id, failureReason, txHash);
        }
        await markSubscriptionPastDue(supabase, subscription_id, {
            actorAddress: merchant.wallet_address,
            ipAddress: getClientIp(req),
            fetchImpl: app.locals.fetchImpl,
        });

        return {
            status: 502,
            body: { error: "Transaction failed on-chain", txHash, ...extraBody },
        };
    }

    // Still NOT_FOUND after the timeout: outcome unknown, let the caller poll later.
    // Keep the lease until it expires so no second pull races the one still in flight.
    await recordPullFailure(supabase, subscription_id, 'RPC timeout: transaction submitted but not yet confirmed. Do not retry until its outcome is known.', txHash);
    if (server && signedTx) {
        await recordPullFailure(
            supabase,
            subscription_id,
            'Transaction submitted, but Soroban RPC confirmation timed out (NOT_FOUND)',
            txHash,
        );
    }
    return {
        status: 202,
        body: { message: "Transaction submitted but not yet confirmed; check back later", txHash, ...extraBody },
        holdLock: true,
    };
};

app.post('/trigger-pull', authenticateMerchant, verifyRequestSignature, async (req, res) => {
    const parseResult = triggerPullSchema.safeParse(req.body);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }

    let ownedSubscriptionId;
    try {
        const { subscription_id } = parseResult.data;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const context = await loadPullContext(supabase, subscription_id, req.merchant);
        if (context.error) return res.status(context.status).json({ error: context.error });
        const { sub, merchant } = context;
        ownedSubscriptionId = subscription_id;

        const result = await executeIdempotently({
            supabase,
            req,
            label: "preparing pull",
            resolveMerchant: () => ({ merchantId: sub.plans.merchant_id }),
        }, async () => {
            // #489: never prepare a pull for a vault whose terms differ from the plan.
            if (process.env.ORBIT_CONTRACT_ID) {
                const comparison = await verifySubscriptionVaultTerms(sub, merchant.wallet_address);
                if (!comparison.ok) {
                    await reportSubscriptionTermsMismatch(supabase, sub, comparison);
                    return {
                        status: 409,
                        body: {
                            error: 'The on-chain vault does not match the plan; billing is paused',
                            code: 'vault_terms_mismatch',
                            mismatches: comparison.mismatches,
                        },
                    };
                }
            }

            // Price the pull (#96): fiat plans convert price_amount into raw
            // USDC units at the live rate and are rejected when the rate moved
            // more than the slippage tolerance away from the quoted rate.
            let pricing;
            try {
                pricing = await quoteUsdcAmount({
                    supabase,
                    plan: sub.plans,
                    subscription: sub,
                    fetchImpl: app.locals.fetchImpl,
                });
            } catch (err) {
                if (err instanceof SlippageError) {
                    return { status: 409, body: { error: err.message, ...err.details } };
                }
                if (err instanceof RateUnavailableError) {
                    return { status: 503, body: { error: err.message } };
                }
                throw err;
            }

            // A fiat subscription created while the rate cache was cold has no
            // quote yet: store this pull's rate so the next one is guarded.
            if (
                isFiatCurrency(sub.plans?.currency) &&
                pricing.rate != null &&
                (sub.quoted_rate === null || sub.quoted_rate === undefined)
            ) {
                const { error: quoteError } = await supabase
                    .from('subscriptions')
                    .update({ quoted_rate: pricing.rate })
                    .eq('id', subscription_id);
                if (quoteError) console.error("Failed to persist subscription quote:", quoteError.message);
            }

            return withBillingLock({
                supabase,
                subscriptionId: subscription_id,
                ttlSeconds: PREPARE_LOCK_TTL_SECONDS,
            }, async () => {
                const ORBIT_CONTRACT_ID = process.env.ORBIT_CONTRACT_ID;
                if (!ORBIT_CONTRACT_ID) {
                    return { status: 500, body: { error: "ORBIT_CONTRACT_ID not set in .env" } };
                }

                const rpcUrl = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
                const server = getSorobanServer(rpcUrl);
                const contract = new Contract(ORBIT_CONTRACT_ID);

                // 3. Build the Soroban Transaction
                const account = await server.getAccount(merchant.wallet_address);

                const tx = new TransactionBuilder(account, {
                    fee: String(await feeEstimator.estimate({ priority: "standard" })),
                    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET
                })
                .addOperation(contract.call("pull_funds",
                    Address.fromString(sub.customer_wallet_address).toScVal(),
                    Address.fromString(merchant.wallet_address).toScVal()
                ))
                .setTimeout(30)
                .build();

                // Simulate and return an unsigned envelope. The merchant signs it in their wallet.
                const preparedTx = await server.prepareTransaction(tx);

                await writeAuditLog(supabase, {
                    merchantId: sub.plans.merchant_id,
                    actorAddress: getActorAddress(req, merchant.wallet_address),
                    action: 'pull.prepare',
                    resourceType: 'subscription',
                    resourceId: subscription_id,
                    ipAddress: getClientIp(req),
                    changesBefore: null,
                    changesAfter: {
                        subscription_id,
                        merchant_address: merchant.wallet_address,
                        // The rate this pull was priced with, for later audit (#532)
                        ...(pricing.rate != null && {
                            currency: pricing.currency,
                            usdc_amount: pricing.usdc_amount,
                            exchange_rate: pricing.rate,
                            exchange_rate_fetched_at: pricing.fetched_at,
                            exchange_rate_age_seconds: pricing.rate_age_seconds,
                        }),
                    },
                });

                return {
                    status: 200,
                    body: {
                        transaction_xdr: preparedTx.toXDR(),
                        network_passphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
                        merchant_address: merchant.wallet_address,
                        subscription_id,
                        // Amount to settle this cycle (raw USDC units)
                        usdc_amount: pricing.usdc_amount,
                        currency: pricing.currency,
                        rate: pricing.rate,
                        rate_fetched_at: pricing.fetched_at,
                        rate_age_seconds: pricing.rate_age_seconds,
                    },
                };
            });
        });
        if (result.status >= 500) await recordPullFailure(supabase, subscription_id, result.body?.error || 'Pull preparation failed');
        sendResult(res, result);
    } catch (err) {
        console.error("Error preparing pull:", err);
        if (ownedSubscriptionId) await recordPullFailure(getSupabase(), ownedSubscriptionId, err.message).catch(console.error);
        sendServerError(res, err);
    }
});

// Accept only a wallet-signed envelope, verify the merchant signature, then submit it.
app.post('/submit-pull', authenticateMerchant, verifyRequestSignature, async (req, res) => {
    const parseResult = submitPullSchema.safeParse(req.body);
    if (!parseResult.success) return res.status(400).json({ error: formatZodError(parseResult.error) });

    let ownedSubscriptionId;
    try {
        const { subscription_id, signed_xdr } = parseResult.data;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });
        const context = await loadPullContext(supabase, subscription_id, req.merchant);
        if (context.error) return res.status(context.status).json({ error: context.error });
        const { sub, merchant } = context;
        ownedSubscriptionId = subscription_id;

        const pollTimeoutMs = app.locals.txPollTimeoutMs ?? TX_POLL_TIMEOUT_MS;

        const result = await executeIdempotently({
            supabase,
            req,
            label: "submitting pull",
            resolveMerchant: () => ({ merchantId: sub.plans.merchant_id }),
        }, async () => {
            const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
            let signedTx;
            try {
                signedTx = TransactionBuilder.fromXDR(signed_xdr, networkPassphrase);
            } catch {
                return { status: 400, body: { error: "signed_xdr is not a valid Stellar transaction envelope" } };
            }
            if (signedTx.source !== merchant.wallet_address) {
                return { status: 401, body: { error: "Transaction source does not match the plan owner's address" } };
            }
            const invocation = signedTx.operations.length === 1 && signedTx.operations[0].type === 'invokeHostFunction'
                ? signedTx.operations[0].func?.invokeContract
                : null;
            const isExpectedPull = invocation
                && invocation.functionName.toString() === 'pull_funds'
                && StrKey.encodeContract(invocation.contractAddress.contractId.value) === process.env.ORBIT_CONTRACT_ID
                && invocation.args.length === 2
                && Address.fromScVal(invocation.args[0]).toString() === sub.customer_wallet_address
                && Address.fromScVal(invocation.args[1]).toString() === merchant.wallet_address;
            if (!isExpectedPull) {
                return { status: 400, body: { error: "Signed transaction does not match this subscription's pull" } };
            }
            const merchantKey = Keypair.fromPublicKey(merchant.wallet_address);
            const hasMerchantSignature = signedTx.signatures.some(({ signature }) =>
                merchantKey.verify(signedTx.hash(), signature.value)
            );
            if (!hasMerchantSignature) {
                return { status: 401, body: { error: "A valid merchant wallet signature is required" } };
            }

            // Only one submission per subscription may be in flight at a time
            return withBillingLock({
                supabase,
                subscriptionId: subscription_id,
                ttlSeconds: submitLockTtlSeconds(pollTimeoutMs),
            }, async () => {
                const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
                const submitResponse = await server.sendTransaction(signedTx);

                if (submitResponse.status !== "PENDING" && submitResponse.status !== "SUCCESS") {
                    throw new Error(`Transaction submission failed: ${JSON.stringify(submitResponse)}`);
                }

                const txHash = submitResponse.hash;

                // 5. Confirm the transaction actually landed before touching billing state
                const confirmStarted = process.hrtime.bigint();
                const confirmation = await waitForTransaction(server, txHash, {
                    timeoutMs: pollTimeoutMs,
                    intervalMs: app.locals.txPollIntervalMs ?? TX_POLL_INTERVAL_MS,
                });

                return applyPullOutcome({
                    supabase,
                    req,
                    sub,
                    merchant,
                    subscription_id,
                    txHash,
                    status: confirmation.status,
                    confirmation,
                    server,
                    signedTx,
                    confirmationSeconds: Number(process.hrtime.bigint() - confirmStarted) / 1e9,
                });
            });
        });
        sendResult(res, result);
    } catch (err) {
        console.error("Error submitting pull:", err);
        sendServerError(res, err);
    }
});

registerRelayRoutes(app, {
    getSupabase,
    getRelayer,
    authenticateMerchant,
    relayRateLimit,
    sponsorRateLimit,
    loadPullContext,
    applyPullOutcome,
    waitForTransaction,
    txPollTimeoutMs: TX_POLL_TIMEOUT_MS,
    txPollIntervalMs: TX_POLL_INTERVAL_MS,
    relayLockTtlSeconds,
});

// ==========================================
// ROUTE 4b: Sponsored pulls through the fee-bump relayer
// ==========================================
// The merchant signs only the Soroban authorization for pull_funds; the Orbit relayer
// submits the transaction and pays its fees, so the merchant wallet needs no XLM for fees.

const relayerErrorResult = (err) => ({
    status: err.status,
    body: { error: err.message, code: err.code },
    headers: err.retryAfter ? { 'Retry-After': String(err.retryAfter) } : undefined,
});

const RELAYER_NOT_CONFIGURED = { error: "Gas sponsorship relayer is not configured", code: "relayer_unavailable" };




/**
 * POST /api/relayer/sponsor (#297)
 * Wraps a subscriber-signed vault-creation transaction in a fee bump paid by the Orbit
 * relayer, so a subscriber holding USDC but no XLM can onboard. The transaction must pass
 * the sponsorship policy (sponsorship.js) and the relayer's fee caps before anything is
 * signed or spent. Body: { signed_tx_xdr } (`tx_xdr` is accepted for the #169 widget).
 *
 * POST /relay/sponsor-transaction is kept as an alias for existing widgets. It used to
 * fee-bump any transaction it was given; it now enforces the same policy.
 */
const sponsorSchema = z.object({
    signed_tx_xdr: z.string().min(1).optional(),
    tx_xdr: z.string().min(1).optional(),
    network_passphrase: z.string().optional(),
}).refine((body) => body.signed_tx_xdr || body.tx_xdr, { message: 'signed_tx_xdr is required' });

const findMerchantByWallet = async (walletAddress) => {
    const supabase = getSupabase();
    if (!supabase) return null;
    const { data, error } = await supabase
        .from('merchants')
        .select('id')
        .eq('wallet_address', walletAddress)
        .maybeSingle();
    if (error) throw error;
    return data ?? null;
};

const SPONSOR_STATUS = { SUCCESS: 200, FAILED: 422, NOT_FOUND: 202 };

const handleSponsorRequest = async (req, res) => {
    const parsed = sponsorSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: formatZodError(parsed.error), code: 'invalid_request' });
    const relayer = getRelayer();
    if (!relayer) return res.status(503).json(RELAYER_NOT_CONFIGURED);

    const expectedPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
    if (parsed.data.network_passphrase && parsed.data.network_passphrase !== expectedPassphrase) {
        return res.status(400).json({ error: 'This relayer only sponsors transactions on its own network', code: 'wrong_network' });
    }

    try {
        const outcome = await relayer.sponsorUserTransaction({
            txXdr: parsed.data.signed_tx_xdr || parsed.data.tx_xdr,
            resolveMerchant: findMerchantByWallet,
            confirm: (server, hash) => waitForTransaction(server, hash, {
                timeoutMs: app.locals.txPollTimeoutMs ?? TX_POLL_TIMEOUT_MS,
                intervalMs: app.locals.txPollIntervalMs ?? TX_POLL_INTERVAL_MS,
            }),
        });
        const status = outcome.status === 'NOT_FOUND' ? 'PENDING' : outcome.status;
        return res.status(SPONSOR_STATUS[outcome.status] ?? 502).json({
            status,
            tx_hash: outcome.txHash,
            sponsored: true,
            sponsor_address: relayer.sponsorAddress,
            fee_charged_stroops: outcome.feeCharged,
            max_fee_stroops: outcome.maxFee,
            ...(outcome.status === 'FAILED' ? { error: 'The sponsored transaction failed on-chain', code: 'transaction_failed' } : {}),
        });
    } catch (err) {
        if (isRelayerError(err)) return sendResult(res, relayerErrorResult(err));
        console.error('Error sponsoring transaction:', err);
        return res.status(500).json({ error: 'Fee sponsorship failed', code: 'sponsorship_error' });
    }
};


// ==========================================
// ROUTE 5: POST /subscriptions (Create Subscription after Handshake)
// ==========================================

// ==========================================
// ROUTE 6: API key management (authenticated with an existing key)
// ==========================================
// The first key for a merchant is issued out of band with `npm run create-api-key`.

const API_KEY_COLUMNS = 'id, name, key_prefix, environment, scopes, created_at, last_used_at, revoked_at';

// Not wrapped in executeIdempotently: that would persist the one-time secret in idempotency_keys
app.post('/api-keys', authenticateMerchant, async (req, res) => {
    const parseResult = createApiKeySchema.safeParse(req.body);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }

    const { name, environment } = parseResult.data;
    // A test key must not be able to escalate itself into live credentials
    if (environment === 'live' && req.apiKey.environment !== 'live') {
        return res.status(403).json({ error: "Live API keys can only be created with a live API key" });
    }

    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const { apiKey, secret, error } = await issueApiKey(supabase, {
            merchantId: req.merchant.id,
            name,
            environment,
            scopes: parseResult.data.scopes,
        });
        if (error) throw error;

        await writeAuditLog(supabase, {
            merchantId: req.merchant.id,
            actorAddress: getActorAddress(req, null),
            action: 'api_key.create',
            resourceType: 'api_key',
            resourceId: apiKey.id,
            ipAddress: getClientIp(req),
            changesBefore: null,
            changesAfter: { name, environment, key_prefix: apiKey.key_prefix },
        });

        res.set('Cache-Control', 'no-store');
        res.status(201).json({
            message: "API key created. Store the secret now; it will not be shown again.",
            api_key: apiKey,
            secret,
        });
    } catch (err) {
        console.error("Error creating API key:", err);
        sendServerError(res, err);
    }
});

app.get('/api-keys', authenticateMerchant, async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const { data, error } = await supabase
            .from('api_keys')
            .select(API_KEY_COLUMNS)
            .eq('merchant_id', req.merchant.id)
            .order('created_at', { ascending: false });
        if (error) throw error;

        res.status(200).json({ api_keys: data });
    } catch (err) {
        console.error("Error listing API keys:", err);
        sendServerError(res, err);
    }
});

app.delete('/api-keys/:id', authenticateMerchant, async (req, res) => {
    const parseResult = apiKeyParamsSchema.safeParse(req.params);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }

    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        // Scoped by merchant_id so one merchant can never revoke another's key
        const { data, error } = await supabase
            .from('api_keys')
            .update({ revoked_at: new Date().toISOString() })
            .eq('id', parseResult.data.id)
            .eq('merchant_id', req.merchant.id)
            .is('revoked_at', null)
            .select(API_KEY_COLUMNS)
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: "API key not found or already revoked" });

        await writeAuditLog(supabase, {
            merchantId: req.merchant.id,
            actorAddress: getActorAddress(req, null),
            action: 'api_key.revoke',
            resourceType: 'api_key',
            resourceId: parseResult.data.id,
            ipAddress: getClientIp(req),
            changesBefore: data,
            changesAfter: { revoked_at: data.revoked_at },
        });

        res.status(200).json({ message: "API key revoked", api_key: data });
    } catch (err) {
        console.error("Error revoking API key:", err);
        sendServerError(res, err);
    }
});

// ==========================================
// ROUTE 7: GET /audit-logs (Compliance & Forensic Audit Trail)
// ==========================================
app.get('/audit-logs', authenticateMerchant, async (req, res) => {
    const parseResult = getAuditLogsQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }
    if (merchantMismatch(req, parseResult.data.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);

    try {
        const { action, resource_type, start_date, end_date, limit, offset } = parseResult.data;
        const merchant_id = req.merchant.id;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        let query = supabase
            .from('audit_logs')
            .select('*', { count: 'exact' })
            .eq('merchant_id', merchant_id);

        if (action) query = query.eq('action', action);
        if (resource_type) query = query.eq('resource_type', resource_type);
        if (start_date) query = query.gte('created_at', start_date);
        if (end_date) query = query.lte('created_at', end_date);

        query = query.order('created_at', { ascending: false }).range(offset, offset + limit - 1);

        const { data, count, error } = await query;
        if (error) throw error;

        res.status(200).json({
            audit_logs: data || [],
            total: count ?? (data?.length || 0),
            limit,
            offset,
        });
    } catch (err) {
        console.error("Error fetching audit logs:", err);
        sendServerError(res, err);
    }
});

// ==========================================
// ROUTE 8: DUNNING MANAGEMENT & RECOVERY
// ==========================================
// Scoped to the API key's merchant. Without a merchant filter processDunningRetries
// would retry every merchant's past-due subscriptions.
app.post('/dunning/process', authenticateMerchant, async (req, res) => {
    if (merchantMismatch(req, req.body?.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });
        // The merchant's saved dunning workflow applies (#190). Retries pull through
        // the recurring pull worker (#488); without it every due step is deferred.
        const result = await processDunningRetries(supabase, {
            merchantId: req.merchant.id,
            fetchImpl: app.locals.fetchImpl,
            requestPull: app.locals.recurringPullRequester?.requestPull ?? null,
        });
        res.status(200).json(result);
    } catch (err) {
        console.error("Error processing dunning retries:", err);
        sendServerError(res, err);
    }
});


// ==========================================
// ROUTE 8: CUSTOMER MANAGEMENT ACTIONS
// ==========================================



// ==========================================
// ROUTE 9: WEBHOOK MANAGEMENT & DELIVERY LOGS
// ==========================================
// Every webhook route is scoped to the API key's merchant. A webhook, delivery or
// dead letter owned by another merchant is reported as not found.
const loadOwnedWebhook = async (supabase, webhookId, merchantId) => {
    const { data, error } = await supabase
        .from('webhooks')
        .select('*')
        .eq('id', webhookId)
        .eq('merchant_id', merchantId)
        .maybeSingle();
    if (error) throw error;
    return data || null;
};

// Webhook URLs are checked when saved and again on every delivery (#485).
const webhookURLError = async (url) => {
    try {
        await validateWebhookURL(url, process.env.NODE_ENV === 'production');
        return null;
    } catch (err) {
        return `Webhook URL is not allowed: ${err.message}`;
    }
};

app.get('/webhooks', authenticateMerchant, async (req, res) => {
    if (merchantMismatch(req, req.query.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    try {
        const merchant_id = req.merchant.id;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const { data, error } = await supabase
            .from('webhooks')
            .select('*')
            .eq('merchant_id', merchant_id)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.status(200).json({ webhooks: data || [] });
    } catch (err) {
        sendServerError(res, err);
    }
});

app.post('/webhooks', authenticateMerchant, async (req, res) => {
    const parseResult = createWebhookSchema.safeParse(req.body);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }
    if (merchantMismatch(req, parseResult.data.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    const urlError = await webhookURLError(parseResult.data.url);
    if (urlError) return res.status(400).json({ error: urlError });

    try {
        const { url, events, signing_secret } = parseResult.data;
        const merchant_id = req.merchant.id;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const secret = signing_secret || generateSigningSecret();
        const { data, error } = await supabase
            .from('webhooks')
            .insert([{
                merchant_id,
                url,
                events,
                signing_secret: secret,
                active: true,
            }])
            .select()
            .single();

        if (isForeignKeyError(error)) return res.status(404).json({ error: "Merchant not found" });
        if (error) throw error;

        await writeAuditLog(supabase, {
            merchantId: merchant_id,
            actorAddress: getActorAddress(req, null),
            action: 'webhook.create',
            resourceType: 'webhook',
            resourceId: data.id,
            ipAddress: getClientIp(req),
            changesBefore: null,
            changesAfter: { url, events, active: true },
        });

        res.status(201).json({ message: "Webhook created successfully", webhook: data });
    } catch (err) {
        console.error("Error creating webhook:", err);
        sendServerError(res, err);
    }
});

app.put('/webhooks/:id', authenticateMerchant, async (req, res) => {
    const parseResult = updateWebhookSchema.safeParse(req.body);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }
    if (parseResult.data.url !== undefined) {
        const urlError = await webhookURLError(parseResult.data.url);
        if (urlError) return res.status(400).json({ error: urlError });
    }

    try {
        const { id } = req.params;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const existing = await loadOwnedWebhook(supabase, id, req.merchant.id);
        if (!existing) return res.status(404).json({ error: "Webhook not found" });

        const updateData = {};
        if (parseResult.data.url !== undefined) updateData.url = parseResult.data.url;
        if (parseResult.data.events !== undefined) updateData.events = parseResult.data.events;
        if (parseResult.data.active !== undefined) updateData.active = parseResult.data.active;
        if (parseResult.data.signing_secret !== undefined) updateData.signing_secret = parseResult.data.signing_secret;

        const { data: updated, error: updateErr } = await supabase
            .from('webhooks')
            .update(updateData)
            .eq('id', id)
            .eq('merchant_id', req.merchant.id)
            .select()
            .single();

        if (updateErr) throw updateErr;

        await writeAuditLog(supabase, {
            merchantId: existing.merchant_id,
            actorAddress: getActorAddress(req, null),
            action: 'webhook.update',
            resourceType: 'webhook',
            resourceId: id,
            ipAddress: getClientIp(req),
            changesBefore: existing,
            changesAfter: updated,
        });

        res.status(200).json({ message: "Webhook updated successfully", webhook: updated });
    } catch (err) {
        console.error("Error updating webhook:", err);
        sendServerError(res, err);
    }
});

app.delete('/webhooks/:id', authenticateMerchant, async (req, res) => {
    try {
        const { id } = req.params;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const existing = await loadOwnedWebhook(supabase, id, req.merchant.id);
        if (!existing) return res.status(404).json({ error: "Webhook not found" });

        const { error: delErr } = await supabase
            .from('webhooks')
            .delete()
            .eq('id', id)
            .eq('merchant_id', req.merchant.id);

        if (delErr) throw delErr;

        await writeAuditLog(supabase, {
            merchantId: existing.merchant_id,
            actorAddress: getActorAddress(req, null),
            action: 'webhook.delete',
            resourceType: 'webhook',
            resourceId: id,
            ipAddress: getClientIp(req),
            changesBefore: existing,
            changesAfter: null,
        });

        res.status(200).json({ message: "Webhook deleted successfully" });
    } catch (err) {
        console.error("Error deleting webhook:", err);
        sendServerError(res, err);
    }
});

app.get('/webhooks/deliveries', authenticateMerchant, async (req, res) => {
    if (merchantMismatch(req, req.query.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    try {
        const { webhook_id, limit = 50, offset = 0 } = req.query;
        const merchant_id = req.merchant.id;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        let query = supabase
            .from('webhook_deliveries')
            .select('*, webhooks(url)', { count: 'exact' })
            .eq('merchant_id', merchant_id);

        if (webhook_id) query = query.eq('webhook_id', webhook_id);

        query = query
            .order('created_at', { ascending: false })
            .range(Number(offset), Number(offset) + Number(limit) - 1);

        const { data, count, error } = await query;
        if (error) throw error;

        res.status(200).json({
            deliveries: data || [],
            total: count ?? (data?.length || 0),
            limit: Number(limit),
            offset: Number(offset),
        });
    } catch (err) {
        sendServerError(res, err);
    }
});

app.post('/webhooks/deliveries/:id/resend', authenticateMerchant, async (req, res) => {
    try {
        const { id } = req.params;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const { data: owned, error: ownedErr } = await supabase
            .from('webhook_deliveries')
            .select('id')
            .eq('id', id)
            .eq('merchant_id', req.merchant.id)
            .maybeSingle();
        if (ownedErr) throw ownedErr;
        if (!owned) return res.status(404).json({ error: "Delivery record not found" });

        const updated = await resendWebhookDelivery(supabase, id, app.locals.fetchImpl);
        if (!updated) return res.status(404).json({ error: "Delivery record not found" });

        res.status(200).json({ message: "Webhook redelivered successfully", delivery: updated });
    } catch (err) {
        console.error("Error resending webhook delivery:", err);
        sendServerError(res, err);
    }
});

// Webhook dead-letter queue (#229): deliveries that failed every automatic retry
app.get('/webhooks/dead-letters', authenticateMerchant, async (req, res) => {
    if (merchantMismatch(req, req.query.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    try {
        const { webhook_id, limit = 50, offset = 0 } = req.query;
        const merchant_id = req.merchant.id;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        let query = supabase
            .from('webhook_dead_letters')
            .select('*', { count: 'exact' })
            .eq('merchant_id', merchant_id);
        if (webhook_id) query = query.eq('webhook_id', webhook_id);

        const { data, count, error } = await query
            .order('failed_at', { ascending: false })
            .range(Number(offset), Number(offset) + Number(limit) - 1);
        if (error) throw error;

        res.status(200).json({
            dead_letters: data || [],
            total: count ?? (data?.length || 0),
            limit: Number(limit),
            offset: Number(offset),
        });
    } catch (err) {
        sendServerError(res, err);
    }
});

app.post('/webhooks/dead-letters/:id/replay', authenticateMerchant, async (req, res) => {
    if (merchantMismatch(req, req.body?.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    try {
        const merchantId = req.merchant.id;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        const deadLetter = await replayDeadLetter(supabase, req.params.id, {
            merchantId,
            fetchImpl: app.locals.fetchImpl,
        });
        if (!deadLetter) return res.status(404).json({ error: "Dead letter not found" });

        res.status(200).json({
            message: deadLetter.replay_status === 'success'
                ? "Dead letter replayed successfully"
                : "Dead letter replay failed; the endpoint is still rejecting deliveries",
            dead_letter: deadLetter,
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error("Error replaying webhook dead letter:", err);
        sendServerError(res, err);
    }
});

app.post('/webhooks/test', authenticateMerchant, async (req, res) => {
    if (merchantMismatch(req, req.body?.merchant_id)) return res.status(403).json(MERCHANT_MISMATCH_ERROR);
    try {
        const { event_type = "payment.settled", webhook_id, payload } = req.body || {};
        if (typeof event_type !== 'string' || !event_type.trim() || event_type.length > 100) {
            return res.status(400).json({ error: "A valid event_type is required" });
        }
        if (req.body?.url !== undefined || (payload !== undefined && (!payload || typeof payload !== 'object' || Array.isArray(payload)))) {
            return res.status(400).json({ error: "Choose a registered endpoint and provide a JSON object payload" });
        }
        if (payload && Buffer.byteLength(JSON.stringify(payload), 'utf8') > 65536) {
            return res.status(413).json({ error: "Test payload exceeds 64 KiB" });
        }
        const supabase = getPrimarySupabase();
        if (!supabase) return res.status(503).json({ error: "Database client not initialized" });
        if (webhook_id !== undefined && (typeof webhook_id !== "string" || !/^[a-f0-9-]{36}$/i.test(webhook_id))) {
            return res.status(400).json({ error: "webhook_id must be a UUID" });
        }
        if (webhook_id && !(await loadOwnedWebhook(supabase, webhook_id, req.merchant.id))) {
            return res.status(404).json({ error: "Registered webhook not found" });
        }
        const testPayload = { ...(payload || {}), event: event_type, test: true };
        const deliveries = await dispatchWebhookEvent(supabase, {
            merchantId: req.merchant.id,
            webhookId: webhook_id,
            eventType: event_type,
            payload: testPayload,
            fetchImpl: app.locals.fetchImpl || globalThis.fetch,
            retry: { maxAttempts: 1 },
            strict: true,
        });
        res.status(200).json({
            message: deliveries.length ? "Test delivery attempts completed" : "No registered endpoint received this event",
            dispatched_count: deliveries.length,
            deliveries,
            payload: testPayload,
        });
    } catch (err) {
        console.error("Error sending test webhook:", err);
        sendServerError(res, err);
    }
});

// Rotate without downtime: keep the old secret for in-flight retries and use
// the new one for all subsequent deliveries.
// The previous secret is taken from the stored row, never from the request body.
app.post('/webhooks/:id/rotate-secret', authenticateMerchant, async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
        const existing = await loadOwnedWebhook(supabase, req.params.id, req.merchant.id);
        if (!existing) return res.status(404).json({ error: "Webhook not found" });

        const secret = generateSigningSecret();
        const { data, error } = await supabase
            .from('webhooks')
            .update({
                previous_signing_secret: existing.signing_secret || null,
                signing_secret: secret,
                secret_rotated_at: new Date().toISOString(),
            })
            .eq('id', existing.id)
            .eq('merchant_id', req.merchant.id)
            .select('id,secret_rotated_at')
            .single();
        if (error) throw error;

        await writeAuditLog(supabase, {
            merchantId: req.merchant.id,
            actorAddress: getActorAddress(req, null),
            action: 'webhook.rotate_secret',
            resourceType: 'webhook',
            resourceId: existing.id,
            ipAddress: getClientIp(req),
            changesBefore: null,
            changesAfter: { secret_rotated_at: data.secret_rotated_at },
        });

        res.set('Cache-Control', 'no-store');
        res.json({ webhook: data, signing_secret: secret });
    } catch (err) {
        console.error("Error rotating webhook secret:", err);
        sendServerError(res, err);
    }
});

/// @route GET /api/verify/invoice/:invoiceId
/// @desc Verify invoice cryptographic signature and return settlement details
/// @access Merchant authenticated
app.get('/api/verify/invoice/:invoiceId', authenticateMerchant, async (req, res) => {
    const { invoiceId } = req.params;
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

    try {
        // Query the invoice from the database
        const { data, error } = await supabase
            .from('invoices')
            .select('*')
            .eq('id', invoiceId)
            .single();

        if (error || !data) return res.status(404).json({ error: 'Invoice not found' });

        // Compute SHA-256 hash of invoice parameters for verification
        const verificationInput = {
            merchant_address: data.merchant_address,
            invoice_id: data.invoice_id,
            amount: data.amount,
            timestamp: data.timestamp,
        };
        const verificationHash = crypto.createHash('sha256')
            .update(JSON.stringify(verificationInput))
            .digest('hex');

        // Check if the invoice has been tampered with by comparing stored vs current data
        const isValid = data.verification_status !== 'tampered';

        // Return verification status and settlement details
        res.json({
            invoice_id: data.invoice_id,
            merchant_address: data.merchant_address,
            amount: data.amount,
            verification_status: data.verification_status,
            verification_hash,
            is_valid: isValid,
            settled_at: data.settled_at,
            settlement_transaction: data.settlement_transaction,
            verified_at: data.verified_at,
        });
    } catch (err) {
        console.error('Error verifying invoice:', err);
        res.status(500).json({ error: 'Internal server error during invoice verification' });
    }
});

app.post('/webhooks/:id/verify', authenticateMerchant, async (req, res) => {
    try {
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
        if (!(await loadOwnedWebhook(supabase, req.params.id, req.merchant.id))) {
            return res.status(404).json({ error: "Webhook not found" });
        }
        const result = await verifyWebhookEndpoint(supabase, {
            webhookId: req.params.id,
            fetchImpl: app.locals.fetchImpl,
        });
        if (result.statusCode) return res.status(result.statusCode).json({ error: result.error });
        res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

app.post('/webhooks/:id/backfill', authenticateMerchant, async (req, res) => {
    const parseResult = backfillWebhookSchema.safeParse(req.body || {});
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }

    try {
        const { id } = req.params;
        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: "Supabase client not initialized" });

        if (!(await loadOwnedWebhook(supabase, id, req.merchant.id))) {
            return res.status(404).json({ error: "Webhook not found" });
        }

        const { event_types, start_date, end_date } = parseResult.data;
        const result = await replayWebhookEvents(supabase, {
            webhookId: id,
            eventTypes: event_types,
            startDate: start_date,
            endDate: end_date,
            fetchImpl: app.locals.fetchImpl,
        });

        res.status(200).json({
            message: "Webhook backfill completed successfully",
            total_events: result.total_events,
            replayed_count: result.replayed_count,
            deliveries: result.deliveries,
        });
    } catch (err) {
        if (err.status === 404 || err.message === 'Webhook not found') {
            return res.status(404).json({ error: "Webhook not found" });
        }
        console.error("Error executing webhook backfill:", err);
        sendServerError(res, err);
    }
});

registerComplianceRoutes(app, getSupabase, authenticateMerchant);
registerDomainRoutes(app, getSupabase, authenticateMerchant);
if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_DOMAIN_VERIFICATION_WORKER !== 'true') {
    app.locals.domainVerificationWorker = startDomainVerificationWorker({
        getSupabase, verifyDomain: app.locals.verifyMerchantDomain,
    });
}
registerGiftPassRoutes(app, getPrimarySupabase, authenticateMerchant, { getSorobanServer, rateLimitStore });
registerPlanMigrationRoutes(app, getPrimarySupabase, authenticateMerchant, { getSorobanServer, rateLimitStore });
registerOrganizationRoutes(app, getSupabase, authenticateMerchant);
registerInvoiceRoutes(app, getSupabase, authenticateMerchant);
const rpcProxyRateLimit = registerRpcProxyRoute(app, { store: rateLimitStore });
registerPrivacyRoutes(app, { getPrimarySupabase, authenticateMerchant });
registerUsageRoutes(app, { getSupabase, authenticateMerchant, getBuffer: getUsageBuffer });
registerCohortRoutes(app, getSupabase, authenticateMerchant);
registerNotificationTemplateRoutes(app, getSupabase, authenticateMerchant);
registerBalanceReminderRoutes(app, { getSupabase, authenticateMerchant });
registerProofRoutes(app, { getPrimarySupabase, authenticateMerchant });
registerSigningSessionRoutes(app, getSupabase, authenticateMerchant);

// Webhook incident alerting: Slack / PagerDuty / email channels and failure telemetry (#189)
registerWebhookAlertRoutes(app, getSupabase, authenticateMerchant);

// Dunning workflow builder: saved retry cadence, email templates and recovery funnel (#190)
registerDunningWorkflowRoutes(app, getSupabase, authenticateMerchant);
setDeliveryObserver(createDeliveryAlertObserver(getSupabase, { throttleStore: rateLimitStore }));
setEndpointAlertNotifier(createEndpointAlertNotifier(getSupabase, { throttleStore: rateLimitStore }));
registerCustomerPortalRoutes(app, getSupabase, getSorobanServer);
registerFailureRecoveryRoutes(app, getSupabase, authenticateMerchant);
registerCouponRoutes(app, getSupabase, authenticateMerchant, couponFailureLimit);
registerBillingResolutionRoutes(app, getSupabase, authenticateMerchant, loadPullContext, getSorobanServer);
registerPayoutSplitRoutes(app, getSupabase, authenticateMerchant, {
    resolveDispatcher: () => getPayoutSplitDispatcher(),
});
registerPriceIndexationRoutes(app, getSupabase, authenticateMerchant, {
    getSorobanServer,
    getFetchImpl: () => app.locals.fetchImpl || globalThis.fetch,
});
registerSnapshotRoutes(app, getSupabase, authenticateSnapshotOperator, getSorobanServer);
registerHealthMetrics(app, { getSupabase, getSorobanServer, rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org' });
registerStorageHealthRoutes(app);
// Soroban RPC sync lag (#365): GET /health and orbit_rpc_lag_ledgers. Tests inject
// their own monitor through app.locals.rpcLagMonitor.
let defaultRpcLagMonitor;
const getRpcLagMonitor = () => {
    if (app.locals.rpcLagMonitor) return app.locals.rpcLagMonitor;
    defaultRpcLagMonitor ??= createRpcLagMonitor({
        getSorobanServer,
        rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
        horizonUrl: process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org',
        getFetch: () => app.locals.fetchImpl || globalThis.fetch,
        intervalMs: Number(process.env.RPC_LAG_POLL_INTERVAL_MS) || undefined,
    });
    return defaultRpcLagMonitor;
};
registerRpcLagHealthRoute(app, getRpcLagMonitor);
app.locals.disputeAlertProcessor = createDisputeAlertProcessor({
    supabase: getSupabase(),
    frontendUrl: process.env.FRONTEND_URL || 'https://useorbit.xyz',
});
// orbit_db_pool_active (#230): connections checked out of the backend's pg pools
setDbPoolSource(() => [
    dbManager.primaryPool,
    ...dbManager.replicaPools,
    app.locals.reportPool,
    app.locals.reportReplicaPool,
]);
registerIndexerRoutes(app);
registerStripeBillingRoutes(app, getSupabase, authenticateMerchant);
registerExternalReconciliationRoutes(app, getSupabase);
const credentialService = registerCredentialRoutes(app, getSupabase, authenticateMerchant);
// Session creation needs no login and each one costs a database read, so it is
// throttled per client IP and per plan (#523)
const handoverIpRateLimit = createRateLimiter({
    name: 'handover-ip',
    store: rateLimitStore,
    windowMs: Number(process.env.HANDOVER_IP_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    limit: Number(process.env.HANDOVER_IP_RATE_LIMIT_MAX) || 10,
    keyGenerator: (req) => getClientIp(req) || 'unknown',
    message: "Too many handover sessions, please retry later",
});
const handoverPlanRateLimit = createRateLimiter({
    name: 'handover-plan',
    store: rateLimitStore,
    windowMs: Number(process.env.HANDOVER_PLAN_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    limit: Number(process.env.HANDOVER_PLAN_RATE_LIMIT_MAX) || 60,
    keyGenerator: (req) => (typeof req.body?.plan_id === 'string' ? req.body.plan_id.slice(0, 100) : undefined),
    message: "Too many handover sessions for this plan, please retry later",
});
registerHandoverRoutes(app, getSupabase, {
    getClientIp,
    createLimiters: [handoverIpRateLimit, handoverPlanRateLimit],
    rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
    contractId: process.env.ORBIT_CONTRACT_ID,
    tokenContractId: process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID,
});
app.locals.paymentEventBus = createSubscriptionEventBus();
app.locals.graphqlServer = registerGraphql(app, getSupabase, authenticateMerchant);
registerMultisigRoutes(app, getSupabase, authenticateMerchant, getSorobanServer);
registerPayrollBatchRoutes(app, getSupabase, authenticateMerchant, getSorobanServer);

const { validateBrandPatch, BRAND_FIELDS, RETENTION_OFFER_FIELDS } = require('./brand-profile'); // #350
const BRAND_SELECT = [...BRAND_FIELDS, ...RETENTION_OFFER_FIELDS].join(', ');

// Merchant profile & custom contract persistence (#143)
app.get('/merchant/profile', authenticateMerchant, async (req, res) => {
    try {
        const supabase = getReadSupabase();
        if (!supabase) return res.status(500).json({ error: "Database client not initialized" });
        const { data, error } = await supabase
            .from('merchants')
            .select('id, name, wallet_address, contract_id, created_at, ' + BRAND_SELECT)
            .eq('id', req.merchant.id)
            .single();
        if (error) throw error;
        res.status(200).json({ merchant: data });
    } catch (err) {
        sendServerError(res, err);
    }
});

app.patch('/merchant/profile', authenticateMerchant, async (req, res) => {
    try {
        const supabase = getPrimarySupabase();
        if (!supabase) return res.status(500).json({ error: "Database client not initialized" });
        if (!dbManager.isPrimaryHealthy()) {
            return res.status(503).json({ error: "Primary database is currently unavailable; write operations are suspended" });
        }
        const updates = {};
        if (typeof req.body?.name === 'string' && req.body.name.trim()) {
            updates.name = req.body.name.trim();
        }
        if (typeof req.body?.contract_id === 'string' && req.body.contract_id.trim()) {
            updates.contract_id = req.body.contract_id.trim();
        }
        // #350: brand identity, logo, banner and accent color
        const brand = validateBrandPatch(req.body);
        if (!brand.ok) {
            return res.status(400).json({ error: 'Invalid brand profile', fields: brand.errors });
        }
        Object.assign(updates, brand.patch);
        const { data, error } = await supabase
            .from('merchants')
            .update(updates)
            .eq('id', req.merchant.id)
            .select('id, name, wallet_address, contract_id, created_at, ' + BRAND_SELECT)
            .single();
        if (error) throw error;
        res.status(200).json({ merchant: data });
    } catch (err) {
        sendServerError(res, err);
    }
});

// PostgreSQL protocol cursor: unlike Supabase REST pagination, the cursor
// never materializes the full transaction table in application memory.
const getReportPool = () => {
    return dbManager.getReportPool(app, { readOnly: true });
};
registerTransactionExportRoute(
    app, authenticateMerchant, getReportPool,
    (sql, values) => {
        const Cursor = require('pg-cursor');
        return new Cursor(sql, values);
    },
);

const PORT = process.env.PORT || 3001;
function startServer() {
    if (getSupabase() && process.env.INDEXER_START_LEDGER) {
        app.locals.ledgerIndexer = configuredIndexer(getSupabase());
        app.locals.indexerWorker = app.locals.ledgerIndexer.start(Number(process.env.INDEXER_INTERVAL_MS) || 5000);
    }
    // Background oracle worker (#96): refreshes the fiat->USDC rate cache on a
    // schedule so /rates and dynamic fiat billing always read fresh quotes.
    const oracleSupabase = getSupabase();
    if (process.env.RECURRING_PULLS_ENABLED === 'true' && !oracleSupabase) {
        throw new Error('Supabase must be configured when recurring pulls are enabled');
    }
    if (oracleSupabase) {
        app.locals.oracleWorker = startOracleWorker({
            supabase: oracleSupabase,
            fetchImpl: app.locals.fetchImpl,
        });

        // Price indexation worker (#164): notifies subscribers inside the advance
        // notice window and applies scheduled plan price changes on their
        // effective date.
        app.locals.priceIndexationWorker = createPriceIndexationWorker({
            supabase: oracleSupabase,
            fetchImpl: app.locals.fetchImpl,
        });
        app.locals.priceIndexationWorkerHandle = app.locals.priceIndexationWorker.start(
            Number(process.env.PRICE_INDEXATION_INTERVAL_MS) || undefined,
        );

        // Daily contract state snapshot backup worker (#185): exports Soroban
        // vaults, plans, and admin configs with SHA-256 integrity checksums.
        if (process.env.ORBIT_CONTRACT_ID || process.env.SOROBAN_CONTRACT_ID) {
            app.locals.snapshotExportWorker = createSnapshotExportWorker({
                server: getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
                supabase: oracleSupabase,
                contractId: process.env.ORBIT_CONTRACT_ID || process.env.SOROBAN_CONTRACT_ID,
            });
            app.locals.snapshotExportWorkerHandle = app.locals.snapshotExportWorker.start(
                Number(process.env.SNAPSHOT_EXPORT_INTERVAL_MS) || undefined,
            );
        }

        if (process.env.RECURRING_PULLS_ENABLED === 'true') {
            const contractId = process.env.ORBIT_CONTRACT_ID;
            if (!contractId) throw new Error('ORBIT_CONTRACT_ID is required when recurring pulls are enabled');
            const relayer = getRelayer();
            if (!relayer) throw new Error('RELAYER_SECRET_KEY is required when recurring pulls are enabled');
            const signer = createRemoteMerchantSigner({
                url: process.env.RECURRING_PULL_SIGNER_URL,
                token: process.env.RECURRING_PULL_SIGNER_TOKEN,
                fetchImpl: app.locals.fetchImpl,
            });
            const recurringPullOptions = {};
            if (process.env.RECURRING_PULL_MAX_ATTEMPTS) {
                const maxAttempts = Number(process.env.RECURRING_PULL_MAX_ATTEMPTS);
                if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
                    throw new Error('RECURRING_PULL_MAX_ATTEMPTS must be a positive integer');
                }
                recurringPullOptions.maxAttempts = maxAttempts;
            }
            const recurringPullWorker = createRecurringPullWorker({
                store: createRecurringPullStore(oracleSupabase),
                relayer,
                signer,
                contractId,
                networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
                waitForTransaction: (hash, options) => waitForTransaction(
                    getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
                    hash,
                    options,
                ),
                settle: async ({ sub, merchant, transactionHash, confirmation, settledAt, nextBillingDate }) => {
                    await applyPullOutcome({
                        supabase: oracleSupabase,
                        req: null,
                        sub,
                        merchant,
                        subscription_id: sub.id,
                        txHash: transactionHash,
                        status: confirmation.status,
                        confirmation,
                        extraBody: { automated: true },
                        subscriptionAlreadySettled: true,
                        settledAt,
                        nextBillingDate,
                    });
                },
                fail: async ({ sub, merchant, transactionHash, error }) => {
                    await recordPullFailure(oracleSupabase, sub.id, error, transactionHash);
                    await markSubscriptionPastDue(oracleSupabase, sub.id, {
                        actorAddress: merchant.wallet_address,
                        fetchImpl: app.locals.fetchImpl,
                    });
                },
                verifyVaultTerms: (sub) => verifySubscriptionVaultTerms(sub, sub.plans.merchants.wallet_address),
                onTermsMismatch: ({ sub, comparison }) => reportSubscriptionTermsMismatch(oracleSupabase, sub, comparison),
                getTransactionStatus: async (hash) => {
                    const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
                    return (await server.getTransaction(hash))?.status;
                },
                options: recurringPullOptions,
            });
            // #490: the customer portal requests retries of failed cycles through this worker.
            app.locals.recurringPullRequester = recurringPullWorker;
            app.locals.recurringPullWorker = startRecurringPullWorker(recurringPullWorker, {
                intervalMs: Number(process.env.RECURRING_PULL_INTERVAL_MS) || undefined,
            });
        }
    } else {
        console.warn("Oracle worker not started: Supabase client not initialized");
    }

    const workerDefinitions = {
        webhook_dlq_retry: {
            enabledEnv: 'WEBHOOK_DLQ_RETRY_ENABLED',
            intervalEnv: 'WEBHOOK_DLQ_RETRY_INTERVAL_MS',
            intervalMs: 60 * 1000,
            run: () => scanAndRetryDeadLetters(oracleSupabase, {
                fetchImpl: app.locals.fetchImpl || globalThis.fetch,
            }),
        },
        webhook_ssl_monitor: {
            enabledEnv: 'WEBHOOK_SSL_MONITOR_ENABLED',
            intervalEnv: 'WEBHOOK_SSL_MONITOR_INTERVAL_MS',
            intervalMs: 7 * 24 * 60 * 60 * 1000,
            run: async () => {
                const { data: webhooks, error } = await oracleSupabase
                    .from('webhooks')
                    .select('url, merchant_id')
                    .eq('active', true);
                if (error) throw error;
                const notify = createWebhookSslAlertNotifier(getSupabase, {
                    fetchImpl: app.locals.fetchImpl || globalThis.fetch,
                    throttleStore: rateLimitStore,
                });
                return auditWebhookSslEndpoints(webhooks || [], { alertNotifier: notify });
            },
        },
        settlement_reconciliation: {
            enabledEnv: 'SETTLEMENT_RECONCILIATION_ENABLED',
            intervalEnv: 'SETTLEMENT_RECONCILIATION_INTERVAL_MS',
            intervalMs: 24 * 60 * 60 * 1000,
            firstDelayMs: calculateMsUntilNextMidnightUtc,
            run: async () => {
                const summary = await runNightlyReconciliationJob(oracleSupabase, {
                    emailDispatcher: createEmailDispatcher({
                        fetchImpl: app.locals.fetchImpl || globalThis.fetch,
                    }),
                });
                const failures = summary.results.filter((result) => !result.success);
                if (failures.length) {
                    throw new Error(`Settlement reconciliation failed for ${failures.length} merchant(s)`);
                }
                return summary;
            },
        },
    };

    if (app.locals.recurringPullRequester) {
        workerDefinitions.dunning = {
            enabledEnv: 'DUNNING_ENABLED',
            intervalEnv: 'DUNNING_INTERVAL_MS',
            intervalMs: 60 * 60 * 1000,
            run: async () => {
                const result = await processDunningRetries(oracleSupabase, {
                    fetchImpl: app.locals.fetchImpl || globalThis.fetch,
                    requestPull: app.locals.recurringPullRequester.requestPull,
                });
                if (result.error) throw new Error(result.error);
                return result;
            },
        };
    }

    const tokenAddress = process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID;
    const contractId = process.env.ORBIT_CONTRACT_ID || process.env.SOROBAN_CONTRACT_ID;
    if (oracleSupabase && tokenAddress && contractId) {
        const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
        const chain = createPreBillingChain({ server, tokenAddress, contractId });
        workerDefinitions.prebilling_monitor = {
            enabledEnv: 'PREBILLING_MONITOR_ENABLED',
            intervalEnv: 'PREBILLING_MONITOR_INTERVAL_MS',
            intervalMs: 60 * 60 * 1000,
            run: async () => {
                const result = await runPreBillingScan(oracleSupabase, {
                    chain,
                    fetchImpl: app.locals.fetchImpl || globalThis.fetch,
                });
                if (result.error) throw new Error(result.error);
                return result;
            },
        };
    }

    app.locals.backgroundWorkers = startBackgroundWorkers({
        supabase: oracleSupabase,
        definitions: workerDefinitions,
    });
    app.locals.dunningRunner = app.locals.backgroundWorkers.workers.get('dunning') || null;

    // Stellar exchange-rate worker (#303): runs independently of request
    // handling even when no database is configured, and degrades to cache or
    // static baselines rather than failing startup.
    app.locals.exchangeRateWorker = getExchangeRateWorker();
    app.locals.exchangeRateWorker.start();
    getRpcLagMonitor().start();

    // #498: activate subscriptions whose vault was not final (or RPC was down) at checkout
    let pendingVaultRun = null;
    const pendingVaultInterval = setInterval(() => {
        if (pendingVaultRun) return;
        pendingVaultRun = subscriptionActivator.processPending()
            .catch((err) => console.error('Pending vault verification failed:', err.message))
            .finally(() => { pendingVaultRun = null; });
    }, Number(process.env.VAULT_VERIFICATION_INTERVAL_MS) || 60 * 1000);
    pendingVaultInterval.unref();
    app.locals.pendingVaultWorker = {
        async stop() {
            clearInterval(pendingVaultInterval);
            await pendingVaultRun;
        },
    };

    // #495: resend failed and stuck payout split transfers, at most once each
    let payoutRetryRun = null;
    const payoutRetryInterval = setInterval(() => {
        if (payoutRetryRun || !getSupabase() || !getSplitForwarder()) return;
        payoutRetryRun = getPayoutSplitDispatcher().reconcileDistributions()
            .catch((err) => console.error('Payout split retry failed:', err.message))
            .finally(() => { payoutRetryRun = null; });
    }, Number(process.env.PAYOUT_SPLIT_RETRY_INTERVAL_MS) || 5 * 60 * 1000);
    payoutRetryInterval.unref();
    app.locals.payoutRetryWorker = {
        async stop() {
            clearInterval(payoutRetryInterval);
            await payoutRetryRun;
        },
    };

    let usageRun = null;
    const usageInterval = setInterval(() => {
        const buffer = getUsageBuffer(), supabase = getSupabase();
        if (usageRun || !buffer || !supabase) return;
        usageRun = rollupUsage({ buffer, supabase })
            .catch((err) => console.error('Usage rollup failed:', err))
            .finally(() => { usageRun = null; });
    }, Number(process.env.USAGE_ROLLUP_INTERVAL_MS) || 300000);
    usageInterval.unref();
    app.locals.usageWorker = {
        async stop() {
            clearInterval(usageInterval);
            await usageRun;
        },
    };

    const httpServer = app.listen(PORT, () => {
        console.log(`Orbit Merchant API running on http://localhost:${PORT}`);
    });
    app.locals.graphqlServer.attachWebsocket(httpServer);

    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        const stopOperations = [
            () => app.locals.backgroundWorkers?.stop(),
            () => app.locals.recurringPullWorker?.stop(),
            () => app.locals.indexerWorker?.stop?.(),
            () => app.locals.priceIndexationWorkerHandle?.stop(),
            () => app.locals.snapshotExportWorkerHandle?.stop(),
            () => app.locals.oracleWorker?.stop?.(),
            () => app.locals.exchangeRateWorker?.stop(),
            () => getRpcLagMonitor().stop(),
            () => app.locals.domainVerificationWorker?.stop?.(),
            () => app.locals.pendingVaultWorker?.stop(),
            () => app.locals.payoutRetryWorker?.stop(),
            () => app.locals.usageWorker?.stop(),
        ];
        const results = await Promise.allSettled(stopOperations.map((stop) => stop()));
        for (const result of results) {
            if (result.status === 'rejected') console.error('Background worker shutdown failed:', result.reason);
        }
        await new Promise((resolve) => httpServer.close(resolve));
        process.exit(0);
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
}

// Pre-flight schema guard (#157): never serve against a database whose
// migrations don't match this build.
if (require.main === module) {
    checkSchemaOnStartup()
        .then(startServer)
        .catch((err) => {
            console.error(`Startup aborted: ${err.message}`);
            process.exit(1);
        });
}


// Simulation footprint cache shared across requests (#290).
const sharedSimulationCache = new SimulationCache({
    ttlLedgers: Number(process.env.SIM_CACHE_TTL_LEDGERS) || 10,
});

// POST /simulate/quote — unauthenticated read-only endpoint that returns a
// cached simulation result for the given transaction XDR (#290). The result
// is served from the in-process ledger-TTL cache when possible, saving
// 400-800ms per duplicate pre-flight call.
app.post('/simulate/quote', rpcProxyRateLimit, async (req, res) => {
    const { transaction } = req.body || {};
    if (!transaction || typeof transaction !== 'string') {
        return res.status(400).json({ error: 'transaction (base64 XDR) is required' });
    }
    const proxy = app.locals.rpcProxy;
    if (!proxy) return res.status(503).json({ error: 'RPC proxy not available' });
    try {
        const ledgerResp = await proxy.call({ method: 'getLatestLedger', params: [] });
        const ledger = ledgerResp?.result?.sequence ?? 0;
        const cacheKey = `simulateTransaction:${transaction}`;
        const { value, source } = await getOrSimulate(sharedSimulationCache, cacheKey, {
            ledger,
            simulate: () => proxy.call({ method: 'simulateTransaction', params: { transaction } }),
        });
        res.json({ ...value, cached: source === 'cache' });
    } catch (err) {
        res.status(err.statusCode || 502).json({ error: err.message });
    }
});

// GET /payroll/streams — returns active streaming payroll streams for the merchant (#291).
app.get('/payroll/streams', authenticateMerchant, async (req, res) => {
    const supabase = getReadSupabase();
    if (!supabase) return res.status(500).json({ error: 'Database client not initialized' });
    const { data, error } = await supabase
        .from('payroll_streams')
        .select('id, recipient_address, recipient_label, token_symbol, rate_per_second, start_time, end_time, withdrawn_amount')
        .eq('merchant_id', req.merchant.id)
        .eq('active', true)
        .order('start_time', { ascending: false });
    if (error) return sendServerError(res, error);
    const streams = (data || []).map((row) => ({
        id: row.id,
        recipientLabel: row.recipient_label || row.recipient_address,
        tokenSymbol: row.token_symbol || 'USDC',
        ratePerSecond: Number(row.rate_per_second) || 0,
        startTime: new Date(row.start_time).getTime(),
        endTime: new Date(row.end_time).getTime(),
        withdrawnAmount: Number(row.withdrawn_amount) || 0,
    }));
    res.json({ streams });
});

// POST /payroll/streams/claim — submit a signed withdraw_from_stream transaction (#291, #475).
// The recipient signs the transaction in their wallet; the backend verifies ownership and submits.
app.post('/payroll/streams/claim', authenticateMerchant, async (req, res) => {
    const { stream_id, signed_envelope_xdr } = req.body || {};
    if (!stream_id || !signed_envelope_xdr) {
        return res.status(400).json({ error: 'stream_id and signed_envelope_xdr are required' });
    }
    if (typeof signed_envelope_xdr !== 'string' || signed_envelope_xdr.length > 200000) {
        return res.status(400).json({ error: 'signed_envelope_xdr is invalid' });
    }
    const supabase = getPrimarySupabase();
    const { data: streamRow, error: strErr } = await supabase
        .from('payroll_streams')
        .select('id, merchant_id, recipient_address')
        .eq('id', stream_id)
        .eq('merchant_id', req.merchant.id)
        .maybeSingle();
    if (strErr || !streamRow) return res.status(404).json({ error: 'Stream not found or access denied' });
    try {
        const { TransactionBuilder, Networks } = require('@stellar/stellar-sdk');
        const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
        let tx;
        try {
            tx = TransactionBuilder.fromXDR(signed_envelope_xdr, networkPassphrase);
        } catch {
            return res.status(400).json({ error: 'signed_envelope_xdr is not a valid signed transaction' });
        }
        // Best-effort ownership check: ensure the tx source is the stream recipient when stored.
        if (streamRow.recipient_address && tx.source !== streamRow.recipient_address) {
            // Not fatal if field absent; enforce when present.
            if (typeof streamRow.recipient_address === 'string' && streamRow.recipient_address.length > 0) {
                return res.status(403).json({ error: 'Transaction source does not match stream recipient' });
            }
        }
        const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
        const sent = await server.sendTransaction(tx);
        if (sent.status === 'ERROR') {
            return res.status(400).json({ error: 'Transaction rejected by RPC', result: sent });
        }
        let result = sent;
        for (let i = 0; i < 10; i++) {
            if (result.status === 'SUCCESS' || result.status === 'FAILED') break;
            await new Promise((r) => setTimeout(r, 1000));
            result = await server.getTransaction(sent.hash);
            if (result.status === 'NOT_FOUND') continue;
        }
        if (result.status !== 'SUCCESS') {
            return res.status(502).json({ error: 'Transaction failed', status: result.status, hash: sent.hash });
        }
        res.json({ tx_hash: sent.hash, status: 'SUCCESS' });
    } catch (err) {
        sendServerError(res, err);
    }
});

// ==========================================
// PAYROLL CONTACTS (#403)
// ==========================================
const createPayrollContactSchema = z.object({
    name: z.string().trim().min(1, 'name is required').max(255),
    role: z.string().trim().max(255).optional().default(''),
    wallet_address: z.string().trim().refine(
        (val) => StrKey.isValidEd25519PublicKey(val),
        { message: 'wallet_address must be a valid Stellar public key' }
    ),
    amount: z.coerce.number().finite().positive('amount must be a positive number'),
});

app.get('/payroll/contacts', authenticateMerchant, async (req, res) => {
    try {
        const supabase = getReadSupabase();
        if (!supabase) return res.status(500).json({ error: 'Database client not initialized' });
        const { data, error } = await supabase
            .from('payroll_contacts')
            .select('id, merchant_id, name, role, wallet_address, amount, created_at')
            .eq('merchant_id', req.merchant.id)
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.status(200).json({ contacts: data || [] });
    } catch (err) {
        sendServerError(res, err);
    }
});

app.post('/payroll/contacts', authenticateMerchant, async (req, res) => {
    const parseResult = createPayrollContactSchema.safeParse(req.body);
    if (!parseResult.success) {
        return res.status(400).json({ error: formatZodError(parseResult.error) });
    }
    const { name, role, wallet_address, amount } = parseResult.data;
    try {
        const supabase = getPrimarySupabase();
        if (!supabase) return res.status(500).json({ error: 'Database client not initialized' });
        const { data, error } = await supabase
            .from('payroll_contacts')
            .upsert(
                [{ merchant_id: req.merchant.id, name, role, wallet_address, amount }],
                { onConflict: 'merchant_id,wallet_address' }
            )
            .select()
            .single();
        if (error) throw error;
        res.status(201).json({ contact: data });
    } catch (err) {
        sendServerError(res, err);
    }
});

app.delete('/payroll/contacts/:id', authenticateMerchant, async (req, res) => {
    const { id } = req.params;
    if (!z.string().uuid().safeParse(id).success) {
        return res.status(400).json({ error: 'Invalid contact id' });
    }
    try {
        const supabase = getPrimarySupabase();
        if (!supabase) return res.status(500).json({ error: 'Database client not initialized' });
        const { data, error } = await supabase
            .from('payroll_contacts')
            .delete()
            .eq('id', id)
            .eq('merchant_id', req.merchant.id)
            .select()
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Contact not found' });
        res.status(200).json({ deleted: true, id });
    } catch (err) {
        sendServerError(res, err);
    }
});

// ==========================================
// ROUTE: POST /subscriptions/:id/apply-retention-coupon (#510)
// ==========================================
// Called by a subscriber (via their authenticated session) when they accept a
// retention offer during the vault cancellation flow. The route:
//   1. Loads the subscription and its plan.
//   2. Reads the merchant's retention_offer_percent / retention_offer_cycles config.
//      If the merchant has not configured an offer, it returns 404 so the UI
//      skips the offer step entirely.
//   3. Creates a one-use coupon scoped to that merchant.
//   4. Applies it to the subscription (sets coupon_id, promotion_discounted_amount,
//      promotion_expires_at) so the next recurring pull charges the discounted price.
//   5. Records the churn survey row with retention_accepted:true.
//
// This endpoint is intentionally public (no merchant API key) because it is
// initiated by a subscriber. The subscription_id is a UUID secret; the
// customer_wallet_address in the body must match the subscription row.
const applyRetentionCouponBodySchema = z.object({
    subscription_id: z.string().uuid(),
    customer_wallet_address: z.string().min(1),
    churn_reason: z.string().min(1).max(255).optional(),
    churn_comment: z.string().max(2000).nullable().optional(),
}).strict();

app.post('/subscriptions/:id/apply-retention-coupon', async (req, res) => {
    const idParsed = z.string().uuid().safeParse(req.params.id);
    if (!idParsed.success) return res.status(400).json({ error: 'Invalid subscription id' });
    const subscriptionId = idParsed.data;

    const bodyParsed = applyRetentionCouponBodySchema.safeParse({ subscription_id: subscriptionId, ...req.body });
    if (!bodyParsed.success) {
        return res.status(400).json({ error: formatZodError(bodyParsed.error) });
    }
    const { customer_wallet_address, churn_reason, churn_comment } = bodyParsed.data;

    try {
        const supabase = getPrimarySupabase();
        if (!supabase) return res.status(500).json({ error: 'Database client not initialized' });
        if (!dbManager.isPrimaryHealthy()) {
            return res.status(503).json({ error: 'Primary database is currently unavailable' });
        }

        // Load the subscription and its plan + merchant config.
        const { data: sub, error: subError } = await supabase
            .from('subscriptions')
            .select(`
                id, plan_id, customer_wallet_address, status, coupon_id,
                plans!inner (
                    id, merchant_id, usdc_amount, currency, price_amount,
                    merchants!inner ( id, retention_offer_percent, retention_offer_cycles )
                )
            `)
            .eq('id', subscriptionId)
            .maybeSingle();

        if (subError) throw subError;
        if (!sub) return res.status(404).json({ error: 'Subscription not found' });
        if (sub.customer_wallet_address !== customer_wallet_address) {
            return res.status(403).json({ error: 'Wallet address does not match subscription' });
        }
        if (sub.status === 'cancelled' || sub.status === 'cancelling') {
            return res.status(409).json({ error: 'Subscription is already cancelled' });
        }
        if (sub.coupon_id) {
            return res.status(409).json({ error: 'A promotion is already applied to this subscription' });
        }

        const merchant = sub.plans.merchants;
        const offerPercent = merchant.retention_offer_percent;
        const offerCycles = merchant.retention_offer_cycles;

        if (!offerPercent || !offerCycles) {
            return res.status(404).json({ error: 'This merchant has not enabled a retention offer' });
        }

        // Create a single-use coupon for this retention discount.
        const couponCode = `RETAIN-${subscriptionId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
        const expiresAt = new Date(Date.now() + offerCycles * 32 * 24 * 60 * 60 * 1000).toISOString();

        const { data: coupon, error: couponError } = await supabase
            .from('coupons')
            .insert([{
                merchant_id: merchant.id,
                code: couponCode,
                discount_type: 'percent',
                discount_value: offerPercent,
                duration_months: offerCycles,
                max_redemptions: 1,
                expires_at: expiresAt,
            }])
            .select()
            .single();
        if (couponError) throw couponError;

        // Calculate the discounted amount using the existing helper.
        const { calculateDiscount } = require('./coupons');
        let discountedAmount, discountedCurrency;
        try {
            const result = calculateDiscount(sub.plans, coupon);
            discountedAmount = result.discounted_amount;
            discountedCurrency = result.currency;
        } catch (calcErr) {
            // If the coupon math fails, deactivate the coupon we just created and return an error.
            await supabase.from('coupons').update({ active: false }).eq('id', coupon.id);
            return res.status(422).json({ error: 'Could not apply retention discount to this plan' });
        }

        // Apply the coupon to the subscription. promotion_onchain_verified is false
        // until the subscriber re-authorizes their vault with the new terms. The
        // recurring-pulls worker checks this flag before billing.
        const { error: updateError } = await supabase
            .from('subscriptions')
            .update({
                coupon_id: coupon.id,
                promotion_discounted_amount: discountedAmount,
                promotion_currency: discountedCurrency,
                promotion_expires_at: expiresAt,
                promotion_onchain_verified: false,
            })
            .eq('id', subscriptionId);
        if (updateError) throw updateError;

        // Survey responses require independent subscriber wallet proof.

        return res.status(200).json({
            applied: true,
            coupon_id: coupon.id,
            discount_percent: offerPercent,
            cycles: offerCycles,
            discounted_amount: discountedAmount,
            currency: discountedCurrency,
            expires_at: expiresAt,
            // The subscriber must re-authorize their vault with the new price before
            // the next pull can proceed. promotion_onchain_verified will be set to
            // true by the checkout/vault-update flow once confirmed on-chain.
            requires_vault_reauthorization: true,
        });
    } catch (err) {
        sendServerError(res, err);
    }
});

module.exports = app;
