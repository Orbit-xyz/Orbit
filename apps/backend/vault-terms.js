'use strict';

// #489: compare the terms stored in a subscriber's on-chain vault with the plan
// the backend bills against. A customer must never be able to keep full access
// after lowering their own price, so the recurring pull worker checks this
// before every pull and the reconciler checks it on every sweep.
//
// Accepted vault amounts:
// - the plan's `usdc_amount` (for fiat plans this is the stored USDC quote);
// - fiat plans: `price_amount` converted at the subscription's `quoted_rate`,
//   within the oracle slippage tolerance (SLIPPAGE_TOLERANCE_BPS);
// - an active coupon whose discounted terms were verified on-chain
//   (`promotion_onchain_verified`), until `promotion_expires_at`.
// Loyalty discounts (staked tiers and the per-vault loyalty schedule, #337) are
// applied by the contract at pull time and never change
// `amount_per_interval`, so a vault with a loyalty schedule still stores the
// plan price and is not a mismatch.

const { isFiatCurrency, SLIPPAGE_TOLERANCE_BPS, USDC_DECIMALS } = require('./oracle');

const BPS = 10000n;

const toBigInt = (value) => {
    if (value === null || value === undefined || value === '') return null;
    try {
        if (typeof value === 'bigint') return value;
        if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
        const text = String(value).trim();
        if (!/^-?\d+(\.0+)?$/.test(text)) return null;
        return BigInt(text.split('.')[0]);
    } catch {
        return null;
    }
};

// Raw USDC units (7 decimals) for a fiat amount at a USDC-per-fiat rate.
const fiatToUnits = (amount, rate) => {
    const fiat = Number(amount);
    const usdcRate = Number(rate);
    if (!Number.isFinite(fiat) || fiat <= 0 || !Number.isFinite(usdcRate) || usdcRate <= 0) return null;
    const units = Math.round(fiat * usdcRate * 10 ** USDC_DECIMALS);
    return Number.isSafeInteger(units) && units > 0 ? BigInt(units) : null;
};

const withTolerance = (units, bps) => {
    const slack = (units * BigInt(bps)) / BPS;
    return { min: units - slack, max: units + slack };
};

// Normalizes the vault from reconciliation.fetchVault ({ amountPerInterval,
// intervalSeconds, token }) or a raw get_vault result (snake_case).
const normalizeVault = (vault) => ({
    amount_per_interval: toBigInt(vault?.amountPerInterval ?? vault?.amount_per_interval),
    interval_seconds: Number(vault?.intervalSeconds ?? vault?.interval_seconds),
    token: vault?.token ? String(vault.token) : null,
});

/**
 * Lists every vault amount that is a valid price for this subscription.
 * Each entry is { source, min, max } in raw USDC units (inclusive).
 */
const acceptedAmounts = ({ sub = {}, plan = {}, now = new Date(), slippageBps = SLIPPAGE_TOLERANCE_BPS }) => {
    const amounts = [];
    const fiat = isFiatCurrency(plan.currency);

    const stored = toBigInt(plan.usdc_amount);
    if (stored !== null && stored > 0n) {
        amounts.push(fiat
            ? { source: 'fiat_quote', ...withTolerance(stored, slippageBps) }
            : { source: 'plan_price', min: stored, max: stored });
    }

    if (fiat && sub.quoted_rate !== null && sub.quoted_rate !== undefined) {
        const quoted = fiatToUnits(plan.price_amount, sub.quoted_rate);
        if (quoted !== null) amounts.push({ source: 'fiat_quote', ...withTolerance(quoted, slippageBps) });
    }

    const expiresAt = sub.promotion_expires_at ? new Date(sub.promotion_expires_at).getTime() : null;
    const couponActive = Boolean(sub.coupon_id) && sub.promotion_onchain_verified === true &&
        (expiresAt === null || (Number.isFinite(expiresAt) && expiresAt > now.getTime()));
    if (couponActive) {
        const promoFiat = isFiatCurrency(sub.promotion_currency || plan.currency);
        if (promoFiat) {
            const discounted = fiatToUnits(sub.promotion_discounted_amount, sub.quoted_rate);
            if (discounted !== null) amounts.push({ source: 'coupon', ...withTolerance(discounted, slippageBps) });
        } else {
            const discounted = toBigInt(sub.promotion_discounted_amount);
            if (discounted !== null && discounted > 0n) amounts.push({ source: 'coupon', min: discounted, max: discounted });
        }
    }
    return amounts;
};

/**
 * Pure comparison of an on-chain vault with the plan the subscription is billed on.
 * Returns { ok, matched, mismatches, expected, actual, fingerprint }.
 */
const compareVaultTerms = ({ vault, sub = {}, plan = sub.plans || {}, now = new Date(), expectedToken = null, slippageBps }) => {
    const actual = normalizeVault(vault);
    const amounts = acceptedAmounts({ sub, plan, now, slippageBps });
    const interval = Number(plan.interval_seconds);
    const expected = {
        amounts: amounts.map((a) => ({ source: a.source, min: a.min.toString(), max: a.max.toString() })),
        interval_seconds: Number.isFinite(interval) ? interval : null,
        token: expectedToken || null,
    };
    const actualOut = {
        amount_per_interval: actual.amount_per_interval === null ? null : actual.amount_per_interval.toString(),
        interval_seconds: Number.isFinite(actual.interval_seconds) ? actual.interval_seconds : null,
        token: actual.token,
    };

    const mismatches = [];
    const match = actual.amount_per_interval === null ? null
        : amounts.find((a) => actual.amount_per_interval >= a.min && actual.amount_per_interval <= a.max);
    if (!match) {
        mismatches.push({ field: 'amount_per_interval', expected: expected.amounts, actual: actualOut.amount_per_interval });
    }
    if (!Number.isFinite(interval) || actual.interval_seconds !== interval) {
        mismatches.push({ field: 'interval_seconds', expected: expected.interval_seconds, actual: actualOut.interval_seconds });
    }
    if (expectedToken && actual.token !== expectedToken) {
        mismatches.push({ field: 'token', expected: expectedToken, actual: actual.token });
    }

    return {
        ok: mismatches.length === 0,
        matched: match ? match.source : null,
        mismatches,
        expected,
        actual: actualOut,
        fingerprint: `${actualOut.amount_per_interval}:${actualOut.interval_seconds}:${actualOut.token}`,
    };
};

// The vault no longer exists on-chain: nothing can be billed.
const missingVaultComparison = () => ({
    ok: false,
    matched: null,
    mismatches: [{ field: 'vault', expected: 'existing vault', actual: null }],
    expected: null,
    actual: null,
    fingerprint: 'missing',
});

const describeMismatch = (comparison) => comparison.mismatches.map((m) => m.field).join(', ');

/**
 * Stops treating the subscription as fully paid and tells the merchant.
 * Idempotent: when the same vault terms were already reported, nothing is sent again.
 * Returns { reported: boolean }.
 */
const reportVaultTermsMismatch = async ({
    supabase,
    sub,
    comparison,
    now = new Date(),
    markPastDue = null,
    dispatchWebhookEvent = null,
    createNotification = null,
    fetchImpl = globalThis.fetch,
}) => {
    const previous = sub.last_failure;
    if (previous?.code === 'vault_terms_mismatch' && previous.fingerprint === comparison.fingerprint &&
        sub.status === 'past_due') {
        return { reported: false };
    }
    const merchantId = sub.plans?.merchant_id ?? sub.plans?.merchants?.id ?? null;
    const failure = {
        code: 'vault_terms_mismatch',
        message: `The on-chain vault differs from the plan (${describeMismatch(comparison)}). Billing is paused until the vault matches the plan.`,
        occurred_at: now.toISOString(),
        transaction_hash: null,
        expected: comparison.expected,
        actual: comparison.actual,
        mismatches: comparison.mismatches,
        fingerprint: comparison.fingerprint,
    };

    if (sub.status !== 'past_due' && typeof markPastDue === 'function') {
        await markPastDue(sub.id);
    }
    const update = { last_failure: failure };
    if (sub.status !== 'past_due') update.status = 'past_due';
    const { error } = await supabase.from('subscriptions').update(update).eq('id', sub.id);
    if (error) throw error;

    const payload = {
        event: 'subscription.terms_mismatch',
        subscription_id: sub.id,
        customer_wallet_address: sub.customer_wallet_address,
        expected: comparison.expected,
        actual: comparison.actual,
        mismatches: comparison.mismatches,
    };
    if (merchantId && typeof dispatchWebhookEvent === 'function') {
        await dispatchWebhookEvent(supabase, { merchantId, eventType: 'subscription.terms_mismatch', payload, fetchImpl });
    }
    // A security alert: written to the inbox regardless of notification preferences.
    if (merchantId && typeof createNotification === 'function') {
        try {
            await createNotification(supabase, {
                merchantId,
                eventType: 'subscription_terms_mismatch',
                title: 'Subscription vault differs from its plan',
                message: `Subscription ${sub.id}: ${failure.message}`,
                metadata: payload,
            });
        } catch (notifyError) {
            console.error('Merchant terms-mismatch notification failed:', notifyError.message);
        }
    }
    return { reported: true, failure };
};

module.exports = {
    acceptedAmounts,
    compareVaultTerms,
    missingVaultComparison,
    reportVaultTermsMismatch,
};
