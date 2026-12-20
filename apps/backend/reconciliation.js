// Reconciliation worker: keeps Supabase subscription state in sync with the Soroban ledger.
//
// Each run has two passes:
//   1. Event ingestion: reads vault_created / vault_cancelled / funds_pulled events from
//      Soroban RPC getEvents, resuming from a cursor persisted in reconciliation_state.
//   2. State sweep: calls get_vault for every active / past_due / cancelling subscription, so
//      drift is repaired even when the matching events fall outside the RPC's retention window.
//   3. Open-vault report (#501): a cancelled subscription whose vault is still open on-chain,
//      and that no other open subscription of the wallet with that merchant needs, can still
//      be charged with pull_funds. It is reported, never changed.
// The ledger is the source of truth: a vault missing on-chain cancels the subscription and
// next_billing_date is realigned to last_pull_timestamp + interval_seconds.
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const {
    rpc, xdr, Networks, TransactionBuilder, Contract, Address, Account, scValToNative,
} = require('@stellar/stellar-sdk');
const { withBillingLock } = require('./idempotency');
const { compareVaultTerms, reportVaultTermsMismatch } = require('./vault-terms');
const { dispatchWebhookEvent } = require('./webhooks');
const { createNotification } = require('./merchant-notifications');
const { markSubscriptionPastDue } = require('./dunning');

// merchant_vault_cancelled is emitted by merchant_cancel_vault (#501)
const TRACKED_EVENTS = ['vault_created', 'vault_cancelled', 'merchant_vault_cancelled', 'funds_pulled'];
const CANCELLATION_EVENTS = ['vault_cancelled', 'merchant_vault_cancelled'];
// Statuses that imply a live vault exists on-chain. 'cancelling' (#501) waits for the
// merchant_cancel_vault transaction: once the vault is gone it becomes 'cancelled'.
const RECONCILED_STATUSES = ['active', 'past_due', 'cancelling'];
const EVENT_CURSOR_ID = 'soroban_events';

const DEFAULTS = {
    intervalMs: 60 * 1000,
    // ~1 day of ledgers at ~5s each; used when no cursor is stored or it fell out of retention
    eventLookbackLedgers: 17280,
    eventPageLimit: 200,
    maxEventPagesPerRun: 10,
    subscriptionPageSize: 100,
    // Subscriptions newer than this may be ahead of the RPC node that serves get_vault
    graceSeconds: 300,
    lockTtlSeconds: 60,
    checkCancelledVaults: true,
};

const SUBSCRIPTION_COLUMNS = `
    id, plan_id, status, next_billing_date, customer_wallet_address, created_at,
    coupon_id, promotion_onchain_verified, promotion_discounted_amount, promotion_currency,
    promotion_expires_at, quoted_rate, last_failure, metadata,
    plans!inner ( id, merchant_id, interval_seconds, usdc_amount, currency, price_amount,
        merchants!inner ( id, wallet_address ) )
    id, status, next_billing_date, customer_wallet_address, created_at, agreed_usdc_amount,
    plans!inner ( interval_seconds, merchants!inner ( wallet_address ) )
`;

const vaultKey = (user, merchant) => `${user}|${merchant}`;
const toUnixSeconds = (value) => Math.floor(new Date(value).getTime() / 1000);
const unixToIso = (seconds) => new Date(Number(seconds) * 1000).toISOString();

const jsonLogger = {
    info: (event, fields) => console.log(JSON.stringify({ level: 'info', event, ...fields })),
    warn: (event, fields) => console.warn(JSON.stringify({ level: 'warn', event, ...fields })),
    error: (event, fields) => console.error(JSON.stringify({ level: 'error', event, ...fields })),
};

// ==========================================
// SUPABASE STORE
// ==========================================
const createSupabaseStore = (supabase, { lockTtlSeconds = DEFAULTS.lockTtlSeconds } = {}) => ({
    async listSubscriptions({ offset, limit }) {
        const { data, error } = await supabase
            .from('subscriptions')
            .select(SUBSCRIPTION_COLUMNS)
            .in('status', RECONCILED_STATUSES)
            .order('id')
            .range(offset, offset + limit - 1);
        if (error) throw error;
        return data ?? [];
    },

    async listCancelledSubscriptions({ offset, limit }) {
        const { data, error } = await supabase
            .from('subscriptions')
            .select(SUBSCRIPTION_COLUMNS)
            .eq('status', 'cancelled')
            .order('id')
            .range(offset, offset + limit - 1);
        if (error) throw error;
        return data ?? [];
    },

    // One vault (user, merchant) backs every subscription the wallet holds with that merchant.
    // Cancelled rows are history (#499): an event must never touch them.
    async findSubscriptionsByVault(user, merchant) {
        const { data, error } = await supabase
            .from('subscriptions')
            .select(SUBSCRIPTION_COLUMNS)
            .eq('customer_wallet_address', user)
            .eq('plans.merchants.wallet_address', merchant)
            .in('status', RECONCILED_STATUSES);
        if (error) throw error;
        return data ?? [];
    },

    async updateSubscription(id, fields) {
        const { error } = await supabase.from('subscriptions').update(fields).eq('id', id);
        if (error) throw error;
    },

    // Runs fn under the subscription's billing lease; returns { skipped: true } if a pull holds it
    async withSubscriptionLock(subscriptionId, fn) {
        const result = await withBillingLock({ supabase, subscriptionId, ttlSeconds: lockTtlSeconds }, async () => {
            await fn();
            return { status: 200 };
        });
        return { skipped: result.status === 409 };
    },

    // #489: a plan of the same merchant, used to adopt a customer plan change.
    async getMerchantPlan(planId, merchantId) {
        const { data, error } = await supabase
            .from('plans')
            .select('id, merchant_id, interval_seconds, usdc_amount, currency, price_amount')
            .eq('id', planId)
            .eq('merchant_id', merchantId)
            .maybeSingle();
        if (error) throw error;
        return data ?? null;
    },

    // #489: the vault differs from the plan. Marks the subscription past_due and
    // notifies the merchant once per distinct set of vault terms.
    async reportTermsMismatch(sub, comparison) {
        return reportVaultTermsMismatch({
            supabase,
            sub,
            comparison,
            markPastDue: (id) => markSubscriptionPastDue(supabase, id),
            dispatchWebhookEvent,
            createNotification,
        });
    },

    async loadEventCursor() {
        const { data, error } = await supabase
            .from('reconciliation_state')
            .select('event_cursor')
            .eq('id', EVENT_CURSOR_ID)
            .maybeSingle();
        if (error) throw error;
        return data?.event_cursor ?? null;
    },

    async saveEventCursor(cursor, latestLedger) {
        const { error } = await supabase
            .from('reconciliation_state')
            .upsert({
                id: EVENT_CURSOR_ID,
                event_cursor: cursor,
                last_ledger: latestLedger,
                updated_at: new Date().toISOString(),
            });
        if (error) throw error;
    },
});

// ==========================================
// SOROBAN LEDGER ACCESS
// ==========================================
const eventTopicFilters = () =>
    TRACKED_EVENTS.map((name) => [xdr.ScVal.scvSymbol(name).toXDR('base64'), '*', '*']);

// Decodes a raw contract event into { name, user, merchant, ... }, or null if it is not tracked
const parseVaultEvent = (event) => {
    if (event.inSuccessfulContractCall === false || !event.topic || event.topic.length < 3) return null;
    const name = scValToNative(event.topic[0]);
    if (!TRACKED_EVENTS.includes(name)) return null;

    const parsed = {
        name,
        user: scValToNative(event.topic[1]),
        merchant: scValToNative(event.topic[2]),
        ledger: event.ledger,
        // Close time of the event's ledger; compared with a subscription's created_at
        closedAt: event.ledgerClosedAt ? Date.parse(event.ledgerClosedAt) : null,
        txHash: event.txHash,
    };
    if (name === 'funds_pulled') {
        // Event value is (amount_per_interval, ledger timestamp of the pull)
        const [amount, pulledAt] = scValToNative(event.value);
        parsed.amount = amount.toString();
        parsed.pulledAt = Number(pulledAt);
    }
    return parsed;
};

// Reads get_vault through simulation. Returns { state: 'found', vault } | { state: 'missing' } | { state: 'archived' }
const fetchVault = async (server, { contractId, networkPassphrase }, user, merchant) => {
    // Simulation does not check the sequence number, so no getAccount round trip is needed
    const tx = new TransactionBuilder(new Account(merchant, '0'), { fee: '100', networkPassphrase })
        .addOperation(new Contract(contractId).call('get_vault',
            Address.fromString(user).toScVal(),
            Address.fromString(merchant).toScVal(),
        ))
        .setTimeout(30)
        .build();

    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`get_vault simulation failed: ${sim.error}`);
    if (rpc.Api.isSimulationRestore(sim)) return { state: 'archived' };

    const vault = sim.result?.retval ? scValToNative(sim.result.retval) : null;
    if (!vault) return { state: 'missing' };
    return {
        state: 'found',
        vault: {
            intervalSeconds: Number(vault.interval_seconds),
            lastPullTimestamp: Number(vault.last_pull_timestamp),
            amountPerInterval: vault.amount_per_interval === undefined ? null : String(vault.amount_per_interval),
            token: vault.token === undefined ? null : String(vault.token),
            // Raw token units the vault charges per interval (#500)
            amountPerInterval: vault.amount_per_interval === undefined ? null : String(vault.amount_per_interval),
            token: vault.token ? String(vault.token) : null,
        },
    };
};

// ==========================================
// RECONCILER
// ==========================================
const createReconciler = ({
    store,
    server,
    contractId,
    networkPassphrase = Networks.TESTNET,
    // #489: the token every vault must use, when configured (USDC_CONTRACT_ID).
    expectedToken = null,
    logger = jsonLogger,
    now = () => Date.now(),
    options = {},
}) => {
    const opts = { ...DEFAULTS, ...options };
    // Stores without the #489 hooks (older embedders) skip the terms check.
    const checksTerms = typeof store.reportTermsMismatch === 'function';

    const newMetrics = () => ({
        events_ingested: 0,
        subscriptions_checked: 0,
        cancelled: 0,
        billing_dates_updated: 0,
        agreed_amounts_updated: 0,
        skipped_locked: 0,
        terms_mismatches: 0,
        plan_changes_adopted: 0,
        discrepancies: 0,
        open_vaults_after_cancel: 0,
        errors: 0,
    });

    const discrepancy = (metrics, type, fields) => {
        metrics.discrepancies += 1;
        logger.warn('reconciliation.discrepancy', { type, ...fields });
    };

    // Applies a write under the billing lease so it never races an in-flight /submit-pull
    const lockedUpdate = async (metrics, sub, fields) => {
        const { skipped } = await store.withSubscriptionLock(sub.id, () => store.updateSubscription(sub.id, fields));
        if (skipped) {
            metrics.skipped_locked += 1;
            logger.info('reconciliation.skipped_locked', { subscription_id: sub.id });
        }
        return !skipped;
    };

    // An event older than the subscription belongs to an earlier vault of the same
    // wallet and merchant (#499): a returning customer's new subscription must not be
    // cancelled, or realigned, by what happened to the vault they had before.
    const predatesSubscription = (sub, closedAt) => {
        if (!Number.isFinite(closedAt)) return true; // unknown age: leave it to the ledger-state sweep
        const createdAt = Date.parse(sub.created_at);
        return Number.isFinite(createdAt) && createdAt > closedAt;
    };

    const cancelSubscription = async (metrics, sub, source, extra = {}) => {
        if (!RECONCILED_STATUSES.includes(sub.status)) return;
        discrepancy(metrics, 'vault_missing_on_chain', {
            subscription_id: sub.id, source, previous_status: sub.status, ...extra,
        });
        if (await lockedUpdate(metrics, sub, { status: 'cancelled' })) metrics.cancelled += 1;
    };

    const alignBillingDate = async (metrics, sub, lastPullSeconds, intervalSeconds, source, extra = {}) => {
        if (sub.status === 'cancelled' || sub.status === 'cancelling') return;
        const expectedSeconds = lastPullSeconds + intervalSeconds;
        const storedSeconds = toUnixSeconds(sub.next_billing_date);
        if (storedSeconds === expectedSeconds) return;

        const expected = unixToIso(expectedSeconds);
        discrepancy(metrics, 'next_billing_date_drift', {
            subscription_id: sub.id,
            source,
            stored_next_billing_date: sub.next_billing_date,
            ledger_next_billing_date: expected,
            drift_seconds: storedSeconds - expectedSeconds,
            ...extra,
        });
        if (await lockedUpdate(metrics, sub, { next_billing_date: expected })) metrics.billing_dates_updated += 1;
    };

    // #489: compares the vault with the subscription's plan. A pending customer
    // plan change (portal change-plan) is adopted once the vault carries that
    // plan's terms; any other difference is reported to the merchant.
    const checkVaultTerms = async (metrics, sub, vault) => {
        const at = new Date(now());
        const comparison = compareVaultTerms({ vault, sub, plan: sub.plans, now: at, expectedToken });
        const pending = sub.metadata?.pending_plan_change;
        const flagged = sub.last_failure?.code === 'vault_terms_mismatch';

        if (comparison.ok) {
            if (flagged) {
                // The customer restored valid terms: billing may resume.
                await lockedUpdate(metrics, sub, { status: 'active', last_failure: null });
            }
            return;
        }

        if (pending?.plan_id && typeof store.getMerchantPlan === 'function') {
            const plan = await store.getMerchantPlan(pending.plan_id, sub.plans?.merchant_id);
            if (plan && compareVaultTerms({ vault, sub, plan, now: at, expectedToken }).ok) {
                const metadata = { ...(sub.metadata || {}) };
                delete metadata.pending_plan_change;
                const fields = { plan_id: plan.id, metadata };
                if (flagged) Object.assign(fields, { status: 'active', last_failure: null });
                if (await lockedUpdate(metrics, sub, fields)) {
                    metrics.plan_changes_adopted += 1;
                    logger.info('reconciliation.plan_change_adopted', { subscription_id: sub.id, plan_id: plan.id });
                }
                return;
            }
        }

        discrepancy(metrics, 'vault_terms_mismatch', {
            subscription_id: sub.id,
            mismatches: comparison.mismatches.map((m) => m.field),
            actual: comparison.actual,
        });
        const { skipped } = await store.withSubscriptionLock(sub.id, async () => {
            const result = await store.reportTermsMismatch(sub, comparison);
            if (result?.reported) metrics.terms_mismatches += 1;
        });
        if (skipped) metrics.skipped_locked += 1;
    };

    // #500: reports and MRR use agreed_usdc_amount, so keep it equal to what the vault
    // charges. Rows without one (fiat plans, pending promotions) are left alone.
    const alignAgreedAmount = async (metrics, sub, vaultAmount) => {
        if (sub.status === 'cancelling' || vaultAmount === null || vaultAmount === undefined) return;
        if (sub.agreed_usdc_amount === null || sub.agreed_usdc_amount === undefined) return;
        if (BigInt(String(sub.agreed_usdc_amount).split('.')[0]) === BigInt(vaultAmount)) return;
        discrepancy(metrics, 'agreed_amount_drift', {
            subscription_id: sub.id,
            stored_agreed_usdc_amount: String(sub.agreed_usdc_amount),
            vault_amount_per_interval: vaultAmount,
        });
        if (await lockedUpdate(metrics, sub, { agreed_usdc_amount: vaultAmount })) metrics.agreed_amounts_updated += 1;
    };

    // Fetches new events from the stored cursor, falling back to a lookback window when the
    // cursor is missing or no longer inside the RPC's retention window
    const fetchNewEvents = async () => {
        const filters = [{ type: 'contract', contractIds: [contractId], topics: eventTopicFilters() }];
        let cursor = await store.loadEventCursor();
        let request;
        const startFromLookback = async () => {
            const { sequence } = await server.getLatestLedger();
            return { startLedger: Math.max(1, sequence - opts.eventLookbackLedgers) };
        };

        if (cursor) {
            request = { cursor };
        } else {
            request = await startFromLookback();
        }

        const events = [];
        let latestLedger = null;
        for (let page = 0; page < opts.maxEventPagesPerRun; page += 1) {
            let response;
            try {
                response = await server.getEvents({ ...request, filters, limit: opts.eventPageLimit });
            } catch (err) {
                if (!request.cursor || page > 0) throw err;
                logger.warn('reconciliation.event_cursor_reset', { cursor, reason: err.message });
                request = await startFromLookback();
                response = await server.getEvents({ ...request, filters, limit: opts.eventPageLimit });
            }

            events.push(...response.events);
            cursor = response.cursor;
            latestLedger = response.latestLedger;
            if (response.events.length < opts.eventPageLimit) break;
            request = { cursor };
        }
        return { events, cursor, latestLedger };
    };

    const ingestEvents = async (metrics) => {
        const { events, cursor, latestLedger } = await fetchNewEvents();

        // Collapse events to the final ledger state per vault, in ledger order
        const vaults = new Map();
        for (const raw of events) {
            const event = parseVaultEvent(raw);
            if (!event) continue;
            metrics.events_ingested += 1;

            const key = vaultKey(event.user, event.merchant);
            const state = vaults.get(key) ?? { user: event.user, merchant: event.merchant };
            if (event.name === 'vault_created') {
                Object.assign(state, { lifecycle: 'created', lastPull: null, ledger: event.ledger, closedAt: event.closedAt, txHash: event.txHash });
            } else if (CANCELLATION_EVENTS.includes(event.name)) {
                Object.assign(state, { lifecycle: 'cancelled', lastPull: null, ledger: event.ledger, closedAt: event.closedAt, txHash: event.txHash });
            } else {
                state.lastPull = { pulledAt: event.pulledAt, ledger: event.ledger, closedAt: event.closedAt, txHash: event.txHash };
            }
            vaults.set(key, state);
        }

        for (const state of vaults.values()) {
            const subs = await store.findSubscriptionsByVault(state.user, state.merchant);
            if (subs.length === 0) {
                if (state.lifecycle === 'created') {
                    discrepancy(metrics, 'untracked_vault', {
                        customer_wallet_address: state.user,
                        merchant_wallet_address: state.merchant,
                        ledger: state.ledger,
                        tx_hash: state.txHash,
                    });
                }
                continue;
            }

            for (const sub of subs) {
                if (state.lifecycle === 'cancelled') {
                    if (predatesSubscription(sub, state.closedAt)) continue;
                    await cancelSubscription(metrics, sub, 'event', { ledger: state.ledger, tx_hash: state.txHash });
                } else if (state.lastPull) {
                    if (predatesSubscription(sub, state.lastPull.closedAt)) continue;
                    await alignBillingDate(metrics, sub, state.lastPull.pulledAt, Number(sub.plans.interval_seconds), 'event', {
                        ledger: state.lastPull.ledger,
                        tx_hash: state.lastPull.txHash,
                    });
                }
            }
        }

        // Saved only after every event was applied, so a failed run re-reads the same events
        if (cursor) await store.saveEventCursor(cursor, latestLedger);
    };

    const createVaultLookup = () => {
        const vaultCache = new Map();
        return (user, merchant) => {
            const key = vaultKey(user, merchant);
            if (!vaultCache.has(key)) {
                vaultCache.set(key, fetchVault(server, { contractId, networkPassphrase }, user, merchant));
            }
            return vaultCache.get(key);
        };
    };

    // Returns the vault keys that an open subscription still needs
    const sweepSubscriptions = async (metrics, lookup) => {
        const cutoffSeconds = Math.floor(now() / 1000) - opts.graceSeconds;

        // Collect first: cancelling rows while paging by offset would shift later pages
        const subs = [];
        for (let offset = 0; ; offset += opts.subscriptionPageSize) {
            const page = await store.listSubscriptions({ offset, limit: opts.subscriptionPageSize });
            subs.push(...page);
            if (page.length < opts.subscriptionPageSize) break;
        }
        const neededVaults = new Set(subs
            .filter((sub) => sub.status !== 'cancelling')
            .map((sub) => vaultKey(sub.customer_wallet_address, sub.plans?.merchants?.wallet_address)));

        for (const sub of subs) {
            if (sub.created_at && toUnixSeconds(sub.created_at) > cutoffSeconds) continue;
            metrics.subscriptions_checked += 1;
            const merchant = sub.plans?.merchants?.wallet_address;

            try {
                const result = await lookup(sub.customer_wallet_address, merchant);
                if (result.state === 'missing') {
                    await cancelSubscription(metrics, sub, 'ledger_state');
                } else if (result.state === 'archived') {
                    discrepancy(metrics, 'vault_archived', { subscription_id: sub.id });
                } else {
                    if (result.vault.lastPullTimestamp !== 0) {
                        await alignBillingDate(metrics, sub, result.vault.lastPullTimestamp, result.vault.intervalSeconds, 'ledger_state');
                    }
                    if (checksTerms) await checkVaultTerms(metrics, sub, result.vault);
                    await alignAgreedAmount(metrics, sub, result.vault.amountPerInterval);
                }
            } catch (err) {
                // Never cancel on a failed lookup: an RPC outage must not look like a cancellation
                metrics.errors += 1;
                logger.error('reconciliation.subscription_failed', { subscription_id: sub.id, error: err.message });
            }
        }
        return neededVaults;
    };

    // #501: cancelled subscriptions, however old, whose vault the merchant can still pull from
    const reportOpenVaultsOfCancelled = async (metrics, lookup, neededVaults) => {
        const byVault = new Map();
        for (let offset = 0; ; offset += opts.subscriptionPageSize) {
            const page = await store.listCancelledSubscriptions({ offset, limit: opts.subscriptionPageSize });
            for (const sub of page) {
                const merchant = sub.plans?.merchants?.wallet_address;
                const key = vaultKey(sub.customer_wallet_address, merchant);
                // Another open plan of the same merchant still uses this vault (#481)
                if (!merchant || neededVaults.has(key)) continue;
                if (!byVault.has(key)) byVault.set(key, { user: sub.customer_wallet_address, merchant, subs: [] });
                byVault.get(key).subs.push(sub);
            }
            if (page.length < opts.subscriptionPageSize) break;
        }

        for (const { user, merchant, subs } of byVault.values()) {
            try {
                const result = await lookup(user, merchant);
                if (result.state !== 'found') continue;
                metrics.open_vaults_after_cancel += 1;
                discrepancy(metrics, 'cancelled_subscription_vault_open', {
                    subscription_ids: subs.map((sub) => sub.id),
                    customer_wallet_address: user,
                    merchant_wallet_address: merchant,
                });
            } catch (err) {
                metrics.errors += 1;
                logger.error('reconciliation.open_vault_check_failed', { customer_wallet_address: user, error: err.message });
            }
        }
    };

    const runOnce = async () => {
        const startedAt = now();
        const metrics = newMetrics();

        try {
            await ingestEvents(metrics);
        } catch (err) {
            metrics.errors += 1;
            logger.error('reconciliation.event_ingestion_failed', { error: err.message });
        }

        const lookup = createVaultLookup();
        let neededVaults = null;
        try {
            neededVaults = await sweepSubscriptions(metrics, lookup);
        } catch (err) {
            metrics.errors += 1;
            logger.error('reconciliation.sweep_failed', { error: err.message });
        }

        // Without the open subscriptions, a vault another plan still needs could be misreported
        if (opts.checkCancelledVaults && neededVaults && store.listCancelledSubscriptions) {
            try {
                await reportOpenVaultsOfCancelled(metrics, lookup, neededVaults);
            } catch (err) {
                metrics.errors += 1;
                logger.error('reconciliation.open_vault_report_failed', { error: err.message });
            }
        }

        logger.info('reconciliation.run_completed', { ...metrics, duration_ms: now() - startedAt });
        return metrics;
    };

    return { runOnce };
};

// Runs the reconciler on a fixed delay; runs never overlap
const startReconciliationWorker = (reconciler, { intervalMs = DEFAULTS.intervalMs } = {}) => {
    let stopped = false;
    let timer = null;
    let current = null;

    const tick = async () => {
        current = reconciler.runOnce();
        await current;
        current = null;
        if (!stopped) timer = setTimeout(tick, intervalMs);
    };
    tick();

    return {
        async stop() {
            stopped = true;
            clearTimeout(timer);
            await current;
        },
    };
};

const reconcilerFromEnv = () => {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ORBIT_CONTRACT_ID } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
    if (!ORBIT_CONTRACT_ID) throw new Error('ORBIT_CONTRACT_ID must be set');

    const envNumber = (name) => (process.env[name] ? Number(process.env[name]) : undefined);
    const options = Object.fromEntries(Object.entries({
        eventLookbackLedgers: envNumber('RECONCILE_EVENT_LOOKBACK_LEDGERS'),
        graceSeconds: envNumber('RECONCILE_GRACE_SECONDS'),
        checkCancelledVaults: process.env.RECONCILE_CHECK_CANCELLED_VAULTS
            ? process.env.RECONCILE_CHECK_CANCELLED_VAULTS !== 'false'
            : undefined,
    }).filter(([, value]) => value !== undefined));

    return createReconciler({
        store: createSupabaseStore(createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)),
        server: new rpc.Server(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org'),
        contractId: ORBIT_CONTRACT_ID,
        networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
        expectedToken: process.env.USDC_CONTRACT_ID || null,
        options,
    });
};

if (require.main === module) {
    const reconciler = reconcilerFromEnv();
    if (process.argv.includes('--once')) {
        reconciler.runOnce().then((metrics) => process.exit(metrics.errors > 0 ? 1 : 0));
    } else {
        const worker = startReconciliationWorker(reconciler, {
            intervalMs: Number(process.env.RECONCILE_INTERVAL_MS) || DEFAULTS.intervalMs,
        });
        const shutdown = () => worker.stop().then(() => process.exit(0));
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
    }
}

module.exports = {
    createReconciler,
    createSupabaseStore,
    startReconciliationWorker,
    parseVaultEvent,
    fetchVault,
    TRACKED_EVENTS,
};
