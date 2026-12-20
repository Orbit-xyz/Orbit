import { describe, it, expect, vi } from 'vitest';
import { compareVaultTerms, missingVaultComparison, reportVaultTermsMismatch } from '../vault-terms.js';

// #489: the vault a customer controls must match the plan the merchant sells.
const TOKEN = 'CUSDC';
const NOW = new Date('2026-12-01T00:00:00Z');
const plan = { usdc_amount: 1000000000, interval_seconds: 2592000, currency: 'USDC' };
const vault = (overrides = {}) => ({ amountPerInterval: '1000000000', intervalSeconds: 2592000, token: TOKEN, ...overrides });

describe('compareVaultTerms (#489)', () => {
    it('accepts a vault that carries the exact plan terms', () => {
        const result = compareVaultTerms({ vault: vault(), sub: {}, plan, now: NOW, expectedToken: TOKEN });
        expect(result.ok).toBe(true);
        expect(result.matched).toBe('plan_price');
    });

    it('reports a customer-lowered price as a mismatch', () => {
        const result = compareVaultTerms({ vault: vault({ amountPerInterval: '1' }), sub: {}, plan, now: NOW });
        expect(result.ok).toBe(false);
        expect(result.mismatches.map((m) => m.field)).toEqual(['amount_per_interval']);
        expect(result.actual.amount_per_interval).toBe('1');
    });

    it('reports a raised price, a changed interval and a foreign token', () => {
        const result = compareVaultTerms({
            vault: vault({ amountPerInterval: '2000000000', intervalSeconds: 60, token: 'CEVIL' }),
            sub: {}, plan, now: NOW, expectedToken: TOKEN,
        });
        expect(result.mismatches.map((m) => m.field)).toEqual(['amount_per_interval', 'interval_seconds', 'token']);
    });

    it('accepts snake_case get_vault results', () => {
        const raw = { amount_per_interval: 1000000000n, interval_seconds: 2592000n, token: TOKEN };
        expect(compareVaultTerms({ vault: raw, sub: {}, plan, now: NOW, expectedToken: TOKEN }).ok).toBe(true);
    });

    it('accepts an active coupon verified on-chain, and only while it is active', () => {
        const sub = {
            coupon_id: 'coupon-1', promotion_onchain_verified: true,
            promotion_discounted_amount: 800000000, promotion_currency: 'USDC',
            promotion_expires_at: '2027-01-01T00:00:00Z',
        };
        const discounted = vault({ amountPerInterval: '800000000' });
        expect(compareVaultTerms({ vault: discounted, sub, plan, now: NOW }).matched).toBe('coupon');
        expect(compareVaultTerms({ vault: discounted, sub: { ...sub, promotion_onchain_verified: false }, plan, now: NOW }).ok).toBe(false);
        expect(compareVaultTerms({ vault: discounted, sub, plan, now: new Date('2027-02-01T00:00:00Z') }).ok).toBe(false);
        // The coupon allows its own price, not any lower one.
        expect(compareVaultTerms({ vault: vault({ amountPerInterval: '700000000' }), sub, plan, now: NOW }).ok).toBe(false);
    });

    it('accepts a fiat plan inside the oracle slippage tolerance and rejects it outside', () => {
        const fiatPlan = { usdc_amount: 1080000000, price_amount: 100, currency: 'EUR', interval_seconds: 2592000 };
        const sub = { quoted_rate: 1.08 };
        // Exactly 100 EUR * 1.08 = 108 USDC.
        expect(compareVaultTerms({ vault: vault({ amountPerInterval: '1080000000' }), sub, plan: fiatPlan, now: NOW, slippageBps: 200 }).matched).toBe('fiat_quote');
        // 1.5% below the quote: within 2%.
        expect(compareVaultTerms({ vault: vault({ amountPerInterval: '1063800000' }), sub, plan: fiatPlan, now: NOW, slippageBps: 200 }).ok).toBe(true);
        // 10% below the quote: a mismatch.
        expect(compareVaultTerms({ vault: vault({ amountPerInterval: '972000000' }), sub, plan: fiatPlan, now: NOW, slippageBps: 200 }).ok).toBe(false);
    });

    it('does not treat a vault with a loyalty schedule as a mismatch', () => {
        // The contract applies loyalty discounts at pull time; the stored amount stays the plan price.
        const loyal = vault({ loyalty_discount_schedule: [{ min_cycles: 3, discount_bps: 1000 }] });
        expect(compareVaultTerms({ vault: loyal, sub: {}, plan, now: NOW }).ok).toBe(true);
    });

    it('describes a missing vault as a mismatch', () => {
        expect(missingVaultComparison().ok).toBe(false);
    });
});

describe('reportVaultTermsMismatch (#489)', () => {
    const fakeSupabase = () => {
        const updates = [];
        return {
            updates,
            from: () => ({
                update: (fields) => ({ eq: async (column, id) => { updates.push({ id, fields }); return { error: null }; } }),
            }),
        };
    };

    it('marks the subscription past due and tells the merchant, once per vault state', async () => {
        const supabase = fakeSupabase();
        const dispatchWebhookEvent = vi.fn(async () => []);
        const createNotification = vi.fn(async () => ({}));
        const markPastDue = vi.fn(async () => {});
        const sub = { id: 'sub-1', status: 'active', customer_wallet_address: 'GUSER', plans: { merchant_id: 'm-1' } };
        const comparison = compareVaultTerms({ vault: vault({ amountPerInterval: '1' }), sub: {}, plan, now: NOW });

        const first = await reportVaultTermsMismatch({ supabase, sub, comparison, dispatchWebhookEvent, createNotification, markPastDue, now: NOW });
        expect(first.reported).toBe(true);
        expect(markPastDue).toHaveBeenCalledWith('sub-1');
        expect(supabase.updates[0].fields).toMatchObject({ status: 'past_due', last_failure: { code: 'vault_terms_mismatch' } });
        expect(dispatchWebhookEvent).toHaveBeenCalledWith(supabase, expect.objectContaining({
            merchantId: 'm-1', eventType: 'subscription.terms_mismatch',
        }));
        expect(createNotification).toHaveBeenCalledTimes(1);

        const flagged = { ...sub, status: 'past_due', last_failure: supabase.updates[0].fields.last_failure };
        const second = await reportVaultTermsMismatch({ supabase, sub: flagged, comparison, dispatchWebhookEvent, createNotification, markPastDue, now: NOW });
        expect(second.reported).toBe(false);
        expect(dispatchWebhookEvent).toHaveBeenCalledTimes(1);
    });
});
