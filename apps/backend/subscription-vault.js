'use strict';

// On-chain vault verification for new subscriptions (#498).
//
// POST /subscriptions used to prove only that the caller controls the wallet; a
// wallet with no vault, approval or USDC still became an `active` subscriber, the
// merchant got a subscription.created webhook, credentials could be issued and a
// limited coupon lost a redemption. Now:
//
//   1. The checkout sends the hash of the transaction that created the vault.
//   2. verifySubscriptionVault checks that the transaction succeeded and called an
//      Orbit `create_vault*` entrypoint for this customer and merchant, then reads
//      the vault (get_vault) and compares its amount, interval and token with the
//      plan (vault-terms.js).
//   3. A subscription is stored as `pending_vault` until that check passes, and is
//      activated exactly once (a compare-and-swap, or activate_coupon_subscription
//      for coupon checkouts). Only activation sends subscription.created, counts
//      the coupon redemption and makes the subscription eligible for credentials.
//   4. When the RPC server is unavailable or the transaction is not final yet, the
//      subscription stays pending and processPendingVaultSubscriptions retries it,
//      so a short outage never loses a real subscription. Pending subscriptions
//      that cannot be verified within VAULT_VERIFICATION_TIMEOUT_MS are cancelled.
//   5. A vault transaction hash is accepted for one subscription only.

const {
    Address, FeeBumpTransaction, Networks, StrKey, TransactionBuilder, scValToNative,
} = require('@stellar/stellar-sdk');
const { compareVaultTerms } = require('./vault-terms');
const { fetchVault } = require('./reconciliation');

const PENDING_VAULT_STATUS = 'pending_vault';
const TX_HASH_RE = /^[a-f0-9]{64}$/i;
const DEFAULT_VERIFICATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const verified = (comparison) => ({ state: 'verified', comparison });
const pending = (reason, detail = null) => ({ state: 'pending', reason, ...(detail ? { detail } : {}) });
const rejected = (code, message, extra = {}) => ({ state: 'rejected', code, message, ...extra });

const readMember = (object, key) => (typeof object?.[key] === 'function' ? object[key]() : object?.[key]);

const contractIdOf = (address) => {
    if (typeof address === 'string') return address;
    if (typeof address?.contractId === 'function') return StrKey.encodeContract(address.contractId());
    if (address?.contractId?.value) return StrKey.encodeContract(address.contractId.value);
    try { return Address.fromScAddress(address).toString(); } catch { return null; }
};

// Every contract call in a (possibly fee-bumped, multi-operation) transaction
function contractCalls(envelopeXdr, networkPassphrase) {
    const envelope = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
    // RPC indexes a sponsored transaction by its fee-bump hash
    const hash = Buffer.from(envelope.hash()).toString('hex');
    const tx = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope;
    const calls = [];
    for (const operation of tx.operations) {
        if (operation.type !== 'invokeHostFunction') continue;
        const call = readMember(operation.func, 'invokeContract');
        if (!call) continue;
        let args;
        try { args = readMember(call, 'args').map((arg) => scValToNative(arg)); } catch { args = []; }
        calls.push({
            contract: contractIdOf(readMember(call, 'contractAddress')),
            fn: String(readMember(call, 'functionName')),
            args,
        });
    }
    return { hash, tx, calls };
}

/**
 * Checks the vault behind a new subscription. Never throws for chain problems:
 * returns { state: 'verified' | 'pending' | 'rejected', ... }.
 *
 * @param server       Soroban RPC server (getTransaction, simulateTransaction)
 * @param contractId   Orbit contract id
 * @param customer     subscriber wallet
 * @param merchantWallet merchant wallet the vault must pay
 * @param plan         plan row (usdc_amount, interval_seconds, currency, price_amount)
 * @param sub          subscription fields used by compareVaultTerms (quoted_rate, coupon fields)
 * @param vaultTxHash  hash of the transaction that created the vault (optional for old clients)
 */
async function verifySubscriptionVault({
    server,
    contractId,
    networkPassphrase = Networks.TESTNET,
    expectedToken = null,
    customer,
    merchantWallet,
    plan,
    sub = {},
    vaultTxHash = null,
    // Check the transaction and that the vault exists, but leave the terms to
    // checkVaultTerms (used before a coupon checkout knows its discounted price)
    skipTerms = false,
}) {
    if (!server || !StrKey.isValidContract(contractId || '')) return pending('chain_unconfigured');
    if (!merchantWallet) return rejected('merchant_wallet_unknown', 'The plan has no merchant wallet to verify the vault against');

    if (vaultTxHash) {
        if (!TX_HASH_RE.test(vaultTxHash)) return rejected('invalid_vault_tx_hash', 'vault_tx_hash must be a 64-character hex transaction hash');
        let result;
        try {
            result = await server.getTransaction(vaultTxHash.toLowerCase());
        } catch (err) {
            return pending('rpc_unavailable', err.message);
        }
        if (result?.status === 'NOT_FOUND') return pending('transaction_not_final');
        if (result?.status === 'FAILED') return rejected('vault_transaction_failed', 'The vault transaction failed on-chain');
        if (result?.status !== 'SUCCESS') return pending('transaction_not_final', String(result?.status));
        if (!result.envelopeXdr) return pending('rpc_unavailable', 'transaction envelope unavailable');

        let decoded;
        try {
            const envelope = typeof result.envelopeXdr === 'string' ? result.envelopeXdr : result.envelopeXdr.toXDR('base64');
            decoded = contractCalls(envelope, networkPassphrase);
        } catch {
            return rejected('wrong_vault_transaction', 'The vault transaction could not be decoded');
        }
        if (decoded.hash !== vaultTxHash.toLowerCase()) {
            return rejected('wrong_vault_transaction', 'The transaction evidence does not match its hash');
        }
        const vaultCall = decoded.calls.find((call) => call.contract === contractId && call.fn.startsWith('create_vault'));
        if (!vaultCall) {
            return rejected('wrong_vault_transaction', 'The transaction did not create an Orbit vault');
        }
        if (String(vaultCall.args[0]) !== customer || String(vaultCall.args[1]) !== merchantWallet) {
            return rejected('wrong_vault_transaction', 'The vault transaction is for another customer or merchant');
        }
    }

    let vault;
    try {
        vault = await fetchVault(server, { contractId, networkPassphrase }, customer, merchantWallet);
    } catch (err) {
        return pending('rpc_unavailable', err.message);
    }
    if (vault.state === 'missing') return pending('vault_not_found');
    if (vault.state !== 'found') return pending(`vault_${vault.state}`);
    if (skipTerms) return { state: 'verified', vault: vault.vault };
    return checkVaultTerms({ vault: vault.vault, plan, sub, expectedToken });
}

// Compares a found vault with the plan this subscription signed up for
function checkVaultTerms({ vault, plan, sub = {}, expectedToken = null }) {
    const comparison = compareVaultTerms({
        vault,
        // A coupon checkout signs the discounted price: accept it for that subscription
        sub: sub.coupon_id ? { ...sub, promotion_onchain_verified: true } : sub,
        plan,
        expectedToken,
    });
    if (!comparison.ok) {
        return rejected('vault_terms_mismatch', 'The vault terms do not match the plan', { mismatches: comparison.mismatches });
    }
    return { ...verified(comparison), vault };
}

/**
 * Activation and its side effects, shared by POST /subscriptions and the pending
 * subscription worker. Activation happens once; side effects follow it.
 */
function createSubscriptionActivator({
    getSupabase,
    verify,
    dispatchWebhookEvent,
    writeAuditLog = null,
    getFetchImpl = () => globalThis.fetch,
    getEventBus = () => null,
    logger = console,
    now = () => new Date(),
    verificationTimeoutMs = Number(process.env.VAULT_VERIFICATION_TIMEOUT_MS) || DEFAULT_VERIFICATION_TIMEOUT_MS,
}) {
    const PLAN_FIELDS = 'merchant_id, currency, price_amount, usdc_amount, interval_seconds, merchants(wallet_address)';

    const afterActivation = async (supabase, sub, merchantId) => {
        if (writeAuditLog) {
            await writeAuditLog(supabase, {
                merchantId,
                actorAddress: sub.customer_wallet_address,
                action: 'subscription.activate',
                resourceType: 'subscription',
                resourceId: sub.id,
                changesBefore: { status: PENDING_VAULT_STATUS },
                changesAfter: { status: sub.status, vault_tx_hash: sub.vault_tx_hash ?? null },
            }).catch((err) => logger.error?.('Subscription activation audit failed:', err.message));
        }
        if (!merchantId) return;
        await dispatchWebhookEvent(supabase, {
            merchantId,
            eventType: 'subscription.created',
            payload: {
                event: 'subscription.created',
                subscription_id: sub.id,
                customer_wallet_address: sub.customer_wallet_address,
                plan_id: sub.plan_id,
                status: sub.status,
                vault_tx_hash: sub.vault_tx_hash ?? null,
                next_billing_date: sub.next_billing_date,
            },
            fetchImpl: getFetchImpl(),
        });
        getEventBus()?.publish('subscriptionCreated', {
            merchantId, subscriptionId: sub.id, id: sub.id, status: sub.status,
        }).catch?.((error) => logger.error?.('Subscription stream publish failed:', error));
    };

    // Moves a pending_vault subscription to active (or pending_promo for coupons)
    // exactly once. Returns { activated, subscription } or { error }.
    const activate = async (supabase, sub, merchantId) => {
        if (sub.coupon_id) {
            const { data, error } = await supabase.rpc('activate_coupon_subscription', { p_subscription_id: sub.id });
            if (error?.code === 'P7502') {
                await supabase.from('subscriptions')
                    .update({ status: 'cancelled', vault_verification_error: 'coupon_redemption_limit_reached' })
                    .eq('id', sub.id).eq('status', PENDING_VAULT_STATUS);
                return { error: { status: 409, body: { error: 'Coupon redemption limit reached', code: 'coupon_limit_reached' } } };
            }
            if (error) throw error;
            const result = Array.isArray(data) ? data[0] : data;
            if (result?.activated) await afterActivation(supabase, result.subscription, merchantId);
            return { activated: Boolean(result?.activated), subscription: result?.subscription ?? sub };
        }
        const { data, error } = await supabase.from('subscriptions')
            .update({ status: 'active', vault_verified_at: now().toISOString(), vault_verification_error: null })
            .eq('id', sub.id)
            .eq('status', PENDING_VAULT_STATUS)
            .select();
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : data;
        if (!row) return { activated: false, subscription: sub };
        await afterActivation(supabase, row, merchantId);
        return { activated: true, subscription: row };
    };

    // Retries pending subscriptions: activates verified ones, cancels rejected or
    // expired ones, and leaves the rest for the next run.
    const processPending = async ({ limit = 50 } = {}) => {
        const supabase = getSupabase();
        if (!supabase) return { checked: 0, activated: 0, cancelled: 0 };
        const { data: rows, error } = await supabase.from('subscriptions')
            .select(`*, plans!inner(${PLAN_FIELDS})`)
            .eq('status', PENDING_VAULT_STATUS)
            .order('created_at', { ascending: true })
            .limit(limit);
        if (error) throw error;

        let activated = 0;
        let cancelled = 0;
        for (const sub of rows ?? []) {
            const plan = sub.plans || {};
            const merchantWallet = plan.merchants?.wallet_address;
            const result = await verify({
                customer: sub.customer_wallet_address, merchantWallet, plan, sub, vaultTxHash: sub.vault_tx_hash,
            });
            if (result.state === 'verified') {
                const outcome = await activate(supabase, sub, plan.merchant_id);
                if (outcome.activated) activated += 1;
                continue;
            }
            const age = now().getTime() - Date.parse(sub.created_at || 0);
            const expired = Number.isFinite(age) && age >= verificationTimeoutMs;
            if (result.state === 'rejected' || expired) {
                await supabase.from('subscriptions')
                    .update({ status: 'cancelled', vault_verification_error: result.code || `timeout:${result.reason}` })
                    .eq('id', sub.id).eq('status', PENDING_VAULT_STATUS);
                cancelled += 1;
            } else {
                await supabase.from('subscriptions')
                    .update({ vault_verification_error: result.reason })
                    .eq('id', sub.id).eq('status', PENDING_VAULT_STATUS);
            }
        }
        return { checked: (rows ?? []).length, activated, cancelled };
    };

    return { activate, processPending, PLAN_FIELDS };
}

/**
 * Reports active subscriptions whose vault is missing or has other terms, e.g.
 * ones created before #498. Read-only: it changes nothing.
 */
async function findActiveSubscriptionsWithoutVault({ supabase, verify, limit = 1000 }) {
    const { data: rows, error } = await supabase.from('subscriptions')
        .select('id, plan_id, customer_wallet_address, status, quoted_rate, coupon_id, promotion_onchain_verified, promotion_discounted_amount, promotion_currency, promotion_expires_at, created_at, plans!inner(merchant_id, currency, price_amount, usdc_amount, interval_seconds, merchants(wallet_address))')
        .eq('status', 'active')
        .order('created_at', { ascending: true })
        .limit(limit);
    if (error) throw error;
    const report = { checked: 0, missing: [], mismatched: [], unknown: [] };
    for (const sub of rows ?? []) {
        report.checked += 1;
        const result = await verify({
            customer: sub.customer_wallet_address,
            merchantWallet: sub.plans?.merchants?.wallet_address,
            plan: sub.plans,
            sub,
        });
        const entry = { subscription_id: sub.id, merchant_id: sub.plans?.merchant_id, customer_wallet_address: sub.customer_wallet_address };
        if (result.state === 'verified') continue;
        if (result.state === 'pending' && result.reason === 'vault_not_found') report.missing.push(entry);
        else if (result.state === 'rejected') report.mismatched.push({ ...entry, code: result.code, mismatches: result.mismatches });
        else report.unknown.push({ ...entry, reason: result.reason });
    }
    return report;
}

module.exports = {
    PENDING_VAULT_STATUS,
    DEFAULT_VERIFICATION_TIMEOUT_MS,
    contractCalls,
    checkVaultTerms,
    verifySubscriptionVault,
    createSubscriptionActivator,
    findActiveSubscriptionsWithoutVault,
};
