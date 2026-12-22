/**
 * Tests for POST /subscriptions/:id/apply-retention-coupon (#510).
 *
 * The endpoint is subscriber-initiated (no merchant API key). It reads the
 * merchant's retention_offer_percent / retention_offer_cycles config and, if
 * present, creates a one-use coupon and applies it to the subscription.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index.js';
import { makeApiKey, withApiKeyRow } from './helpers.js';

const MERCHANT_ID   = 'aaaaaaaa-0000-4000-8000-bbbbbbbbbbbb';
const SUBSCRIPTION_ID = 'cccccccc-1111-4111-8111-dddddddddddd';
const PLAN_ID       = 'eeeeeeee-2222-4222-8222-ffffffffffff';
const WALLET        = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

// Minimal subscription row returned by the join query.
const makeSubRow = (overrides = {}) => ({
  id: SUBSCRIPTION_ID,
  plan_id: PLAN_ID,
  customer_wallet_address: WALLET,
  status: 'active',
  coupon_id: null,
  plans: {
    id: PLAN_ID,
    merchant_id: MERCHANT_ID,
    usdc_amount: 10_000_000,   // 1.0 USDC in 7-decimal raw units
    currency: 'USDC',
    price_amount: null,
    merchants: {
      id: MERCHANT_ID,
      retention_offer_percent: 50,
      retention_offer_cycles: 2,
    },
  },
  ...overrides,
});

const makeMockSupabase = ({ subRow, insertCouponRow, insertSurveyError = null } = {}) => {
  const handlers = {};

  handlers.subscriptions = {
    select: vi.fn().mockReturnThis(),
    eq:     vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: subRow ?? makeSubRow(), error: null }),
    update: vi.fn().mockReturnThis(),
  };
  // Make update().eq() resolve cleanly
  handlers.subscriptions.update.mockReturnValue({
    eq: vi.fn().mockResolvedValue({ data: null, error: null }),
  });

  const couponRow = insertCouponRow ?? {
    id: '11111111-aaaa-4aaa-8aaa-222222222222',
    merchant_id: MERCHANT_ID,
    code: 'RETAIN-TEST',
    discount_type: 'percent',
    discount_value: 50,
    duration_months: 2,
    max_redemptions: 1,
    expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    active: true,
  };

  handlers.coupons = {
    insert: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: couponRow, error: null }),
    update: vi.fn().mockReturnThis(),
    eq:     vi.fn().mockReturnThis(),
  };

  handlers.churn_survey_responses = {
    insert: vi.fn().mockResolvedValue({ data: null, error: insertSurveyError }),
  };

  return {
    from: vi.fn((table) => handlers[table] ?? { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis() }),
    _handlers: handlers,
  };
};

describe('POST /subscriptions/:id/apply-retention-coupon (#510)', () => {
  beforeEach(() => {
    app.locals.rateLimiters?.ip?.reset?.();
  });

  it('returns 400 for a non-UUID subscription id', async () => {
    const res = await request(app)
      .post('/subscriptions/not-a-uuid/apply-retention-coupon')
      .send({ customer_wallet_address: WALLET });
    expect(res.status).toBe(400);
  });

  it('returns 400 when customer_wallet_address is missing', async () => {
    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({});
    expect(res.status).toBe(400);
  });

  it('applies a coupon and returns applied:true when merchant has an offer configured', async () => {
    const mock = makeMockSupabase();
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({
        customer_wallet_address: WALLET,
        churn_reason: 'Too expensive',
      });

    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(true);
    expect(res.body.discount_percent).toBe(50);
    expect(res.body.cycles).toBe(2);
    expect(res.body.requires_vault_reauthorization).toBe(true);
    expect(typeof res.body.coupon_id).toBe('string');
    expect(typeof res.body.expires_at).toBe('string');
  });

  it('writes the coupon to subscriptions with promotion_onchain_verified:false', async () => {
    const mock = makeMockSupabase();
    app.locals.supabase = mock;

    await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET });

    const updateChain = mock._handlers.subscriptions.update;
    expect(updateChain).toHaveBeenCalledWith(
      expect.objectContaining({ promotion_onchain_verified: false }),
    );
  });

  it('records the churn survey with retention_accepted:true', async () => {
    const mock = makeMockSupabase();
    app.locals.supabase = mock;

    await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET, churn_reason: 'Too expensive' });

    expect(mock._handlers.churn_survey_responses.insert).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ retention_accepted: true, merchant_id: MERCHANT_ID }),
      ]),
    );
  });

  it('returns 404 when merchant has no retention offer configured', async () => {
    const noOfferSub = makeSubRow({
      plans: {
        id: PLAN_ID,
        merchant_id: MERCHANT_ID,
        usdc_amount: 10_000_000,
        currency: 'USDC',
        price_amount: null,
        merchants: { id: MERCHANT_ID, retention_offer_percent: null, retention_offer_cycles: null },
      },
    });
    const mock = makeMockSupabase({ subRow: noOfferSub });
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not enabled/);
  });

  it('returns 404 when subscription does not exist', async () => {
    const mock = makeMockSupabase();
    mock._handlers.subscriptions.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET });

    expect(res.status).toBe(404);
  });

  it('returns 403 when wallet address does not match the subscription', async () => {
    const mock = makeMockSupabase();
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGQKFG59COAHXR6SKQJ3V' });

    expect(res.status).toBe(403);
  });

  it('returns 409 when subscription is already cancelled', async () => {
    const mock = makeMockSupabase({ subRow: makeSubRow({ status: 'cancelled' }) });
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/cancel/i);
  });

  it('returns 409 when a coupon is already applied', async () => {
    const mock = makeMockSupabase({
      subRow: makeSubRow({ coupon_id: '99999999-ffff-4fff-8fff-000000000000' }),
    });
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already applied/);
  });

  it('deactivates the coupon and returns 422 when discount math fails', async () => {
    // A plan with 0 usdc_amount will cause calculateDiscount to throw.
    const badSub = makeSubRow({
      plans: {
        id: PLAN_ID,
        merchant_id: MERCHANT_ID,
        usdc_amount: 0,
        currency: 'USDC',
        price_amount: null,
        merchants: { id: MERCHANT_ID, retention_offer_percent: 50, retention_offer_cycles: 2 },
      },
    });

    const mock = makeMockSupabase({ subRow: badSub });
    // The coupon update (deactivate) chain also needs eq
    mock._handlers.coupons.eq = vi.fn().mockResolvedValue({ data: null, error: null });
    app.locals.supabase = mock;

    const res = await request(app)
      .post(`/subscriptions/${SUBSCRIPTION_ID}/apply-retention-coupon`)
      .send({ customer_wallet_address: WALLET });

    expect(res.status).toBe(422);
    // Verify the coupon was deactivated
    expect(mock._handlers.coupons.update).toHaveBeenCalledWith({ active: false });
  });
});
