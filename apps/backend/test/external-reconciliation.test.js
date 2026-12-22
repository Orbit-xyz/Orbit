import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import app from '../index.js';
import {
    verifyShopifySignature,
    signShopifyPayload,
    ShopifySignatureError,
    mapStripeStatusToOrbit,
    mapShopifyStatusToOrbit,
    findMatchingSubscriber,
    reconcileExternalBilling,
} from '../external-reconciliation.js';
import { signStripePayload } from '../stripe-billing.js';
import { createFakeSupabase } from './fakeSupabase.js';

const SHOPIFY_SECRET = 'shpss_test_shopify_secret_456';

// Two merchants, each with a subscriber whose email is alice@example.com.
// Merchant A's subscription is the legitimate target; merchant B's must never
// be touched by an event arriving for merchant A.
const MERCHANT_A = 'aaaa0000-0000-0000-0000-000000000001';
const MERCHANT_B = 'bbbb0000-0000-0000-0000-000000000002';

const SUB_A = 'a1111111-0000-0000-0000-000000000001'; // merchant A, alice@example.com
const SUB_B = 'b2222222-0000-0000-0000-000000000002'; // merchant B, alice@example.com
const SUB_BOB = 'c3333333-0000-0000-0000-000000000003'; // merchant A, bob@example.com

/** Build a fake Supabase seeded with two merchants sharing a customer email. */
function makeDb() {
    return createFakeSupabase(
        {
            merchants: [
                { id: MERCHANT_A, name: 'Merchant A', wallet_address: 'GA_MERCHANT_A' },
                { id: MERCHANT_B, name: 'Merchant B', wallet_address: 'GB_MERCHANT_B' },
            ],
            plans: [
                { id: 'plan-a', merchant_id: MERCHANT_A },
                { id: 'plan-b', merchant_id: MERCHANT_B },
                { id: 'plan-a2', merchant_id: MERCHANT_A },
            ],
            subscriptions: [
                {
                    id: SUB_A,
                    plan_id: 'plan-a',
                    // embed plan so the inner-join filter works in fakeSupabase
                    plans: { merchant_id: MERCHANT_A },
                    customer_wallet_address: 'GCUSTOMER_ALICE_A',
                    status: 'active',
                    metadata: {
                        email: 'alice@example.com',
                        stripe_customer_id: 'cus_alice_A',
                        external_id: 'ext_alice_A',
                    },
                    created_at: '2026-01-01T00:00:00Z',
                },
                {
                    id: SUB_B,
                    plan_id: 'plan-b',
                    plans: { merchant_id: MERCHANT_B },
                    customer_wallet_address: 'GCUSTOMER_ALICE_B',
                    status: 'active',
                    metadata: {
                        email: 'alice@example.com',
                        stripe_customer_id: 'cus_alice_B',
                        external_id: 'ext_alice_B',
                    },
                    created_at: '2026-01-01T00:00:00Z',
                },
                {
                    id: SUB_BOB,
                    plan_id: 'plan-a2',
                    plans: { merchant_id: MERCHANT_A },
                    customer_wallet_address: 'GCUSTOMER_BOB_A',
                    status: 'past_due',
                    metadata: {
                        email: 'bob@example.com',
                        shopify_order_id: '888123456',
                    },
                    created_at: '2026-01-01T00:00:00Z',
                },
            ],
            billing_reconciliations: [],
            merchant_integrations: [
                {
                    merchant_id: MERCHANT_A,
                    platform: 'shopify',
                    shop_domain: 'merchant-a.myshopify.com',
                    webhook_secret: SHOPIFY_SECRET,
                },
            ],
        },
        {
            unique: {
                billing_reconciliations: [['platform', 'event_id']],
            },
        },
    );
}

let db;

beforeEach(() => {
    db = makeDb();
    app.locals.supabase = db;
    app.locals.shopifyWebhookSecret = SHOPIFY_SECRET;
    app.locals.rateLimiters?.ip?.reset?.();
});

afterAll(() => {
    delete app.locals.shopifyWebhookSecret;
    delete app.locals.supabase;
});

// ---------------------------------------------------------------------------
// Shopify signature verification
// ---------------------------------------------------------------------------
describe('Shopify Signature Verification', () => {
    const payload = JSON.stringify({ id: 1001, email: 'bob@example.com', financial_status: 'paid' });

    it('accepts a valid HMAC-SHA256 signature', () => {
        const signature = signShopifyPayload(payload, SHOPIFY_SECRET);
        const parsed = verifyShopifySignature({ payload, header: signature, secret: SHOPIFY_SECRET });
        expect(parsed.id).toBe(1001);
    });

    it('rejects a tampered payload', () => {
        const signature = signShopifyPayload(payload, SHOPIFY_SECRET);
        expect(() =>
            verifyShopifySignature({
                payload: payload.replace('1001', '9999'),
                header: signature,
                secret: SHOPIFY_SECRET,
            }),
        ).toThrow(ShopifySignatureError);
    });

    it('rejects when secret or header is missing', () => {
        expect(() => verifyShopifySignature({ payload, header: 'abc', secret: '' })).toThrow(/not configured/);
        expect(() => verifyShopifySignature({ payload, header: '', secret: SHOPIFY_SECRET })).toThrow(/Missing/);
    });
});

// ---------------------------------------------------------------------------
// Status state machine
// ---------------------------------------------------------------------------
describe('Unified Status State Machine', () => {
    it('maps confirmed-payment Stripe events to active', () => {
        expect(mapStripeStatusToOrbit('invoice.paid', {})).toBe('active');
    });

    it('maps payment failure and dunning statuses to past_due', () => {
        expect(mapStripeStatusToOrbit('invoice.payment_failed', {})).toBe('past_due');
        expect(mapStripeStatusToOrbit('customer.subscription.updated', { status: 'past_due' })).toBe('past_due');
        expect(mapStripeStatusToOrbit('customer.subscription.updated', { status: 'unpaid' })).toBe('past_due');
    });

    it('maps subscription deletion to cancelled', () => {
        expect(mapStripeStatusToOrbit('customer.subscription.deleted', {})).toBe('cancelled');
        expect(mapStripeStatusToOrbit('customer.subscription.updated', { status: 'canceled' })).toBe('cancelled');
    });

    it('returns null for unknown or ambiguous Stripe statuses (no reactivation without confirmed payment)', () => {
        // A generic update with status 'active' must NOT reactivate — it has no
        // confirmed payment behind it.
        expect(mapStripeStatusToOrbit('customer.subscription.updated', { status: 'active' })).toBeNull();
        expect(mapStripeStatusToOrbit('customer.subscription.updated', { status: 'trialing' })).toBeNull();
        expect(mapStripeStatusToOrbit('some.unknown.event', { status: 'whatever' })).toBeNull();
    });

    it('maps Shopify paid and fulfilled orders to active', () => {
        expect(mapShopifyStatusToOrbit('orders/paid', { financial_status: 'paid' })).toBe('active');
        expect(mapShopifyStatusToOrbit('orders/fulfilled', {})).toBe('active');
    });

    it('maps Shopify partial payment to past_due', () => {
        expect(mapShopifyStatusToOrbit('orders/partially_paid', { financial_status: 'partially_paid' })).toBe('past_due');
    });

    it('maps Shopify cancellation to cancelled', () => {
        expect(mapShopifyStatusToOrbit('orders/cancelled', { cancelled_at: '2026-11-21T00:00:00Z' })).toBe('cancelled');
        expect(mapShopifyStatusToOrbit('orders/updated', { financial_status: 'refunded' })).toBe('cancelled');
    });

    it('returns null for an unknown Shopify topic with no financial status', () => {
        expect(mapShopifyStatusToOrbit('orders/edited', {})).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// findMatchingSubscriber — merchant isolation
// ---------------------------------------------------------------------------
describe('findMatchingSubscriber', () => {
    it('finds a subscription by external_id scoped to the correct merchant', async () => {
        const match = await findMatchingSubscriber(db, {
            merchantId: MERCHANT_A,
            externalId: 'ext_alice_A',
        });
        expect(match?.subscriber.id).toBe(SUB_A);
        expect(match?.matchedBy).toBe('external_id');
    });

    it('does NOT return a subscription belonging to a different merchant even if external_id matches', async () => {
        // ext_alice_B belongs to merchant B; searching as merchant A must find nothing
        const match = await findMatchingSubscriber(db, {
            merchantId: MERCHANT_A,
            externalId: 'ext_alice_B',
        });
        expect(match).toBeNull();
    });

    it('finds a subscription by stripe_customer_id scoped to the correct merchant', async () => {
        const match = await findMatchingSubscriber(db, {
            merchantId: MERCHANT_A,
            stripeCustomerId: 'cus_alice_A',
        });
        expect(match?.subscriber.id).toBe(SUB_A);
        expect(match?.matchedBy).toBe('stripe_customer_id');
    });

    it('does NOT match by stripe_customer_id across merchants', async () => {
        const match = await findMatchingSubscriber(db, {
            merchantId: MERCHANT_A,
            stripeCustomerId: 'cus_alice_B',
        });
        expect(match).toBeNull();
    });

    it('finds a subscription by shopify_order_id scoped to the correct merchant', async () => {
        const match = await findMatchingSubscriber(db, {
            merchantId: MERCHANT_A,
            shopifyOrderId: '888123456',
        });
        expect(match?.subscriber.id).toBe(SUB_BOB);
        expect(match?.matchedBy).toBe('shopify_order_id');
    });

    it('returns null when merchantId is missing', async () => {
        const match = await findMatchingSubscriber(db, { externalId: 'ext_alice_A' });
        expect(match).toBeNull();
    });

    it('prefers the open subscription when a customer has cancelled and re-subscribed (#499)', async () => {
        const returningDb = createFakeSupabase({
            subscriptions: [
                {
                    id: 'old',
                    plan_id: 'plan-a',
                    plans: { merchant_id: MERCHANT_A },
                    customer_wallet_address: 'GA',
                    status: 'cancelled',
                    metadata: { external_id: 'carol_ext' },
                    created_at: '2026-01-01T00:00:00Z',
                },
                {
                    id: 'new',
                    plan_id: 'plan-a',
                    plans: { merchant_id: MERCHANT_A },
                    customer_wallet_address: 'GA',
                    status: 'active',
                    metadata: { external_id: 'carol_ext' },
                    created_at: '2026-03-01T00:00:00Z',
                },
            ],
        });
        const match = await findMatchingSubscriber(returningDb, {
            merchantId: MERCHANT_A,
            externalId: 'carol_ext',
        });
        expect(match?.subscriber.id).toBe('new');
    });
});

// ---------------------------------------------------------------------------
// Two merchants, same customer email — the core isolation scenario
// ---------------------------------------------------------------------------
describe('Cross-merchant isolation', () => {
    it('a reconciliation event for merchant A does not touch merchant B\'s subscription', async () => {
        // Fire a "cancelled" event that is scoped to merchant A with alice's
        // stripe_customer_id as known by merchant A.
        const result = await reconcileExternalBilling(db, {
            merchantId: MERCHANT_A,
            platform: 'stripe',
            eventId: 'evt_isolation_test_1',
            eventType: 'customer.subscription.deleted',
            externalCustomerId: 'cus_alice_A',
            externalOrderId: null,
            externalMetadataId: null,
            targetStatus: 'cancelled',
            payload: {},
        });

        expect(result.status).toBe('reconciled');
        expect(result.subscription_id).toBe(SUB_A);

        // Merchant A's subscription is cancelled
        const subA = db.tables.subscriptions.find((s) => s.id === SUB_A);
        expect(subA.status).toBe('cancelled');

        // Merchant B's subscription is completely untouched
        const subB = db.tables.subscriptions.find((s) => s.id === SUB_B);
        expect(subB.status).toBe('active');
    });

    it('an event with an unknown status changes nothing', async () => {
        const before = db.tables.subscriptions.find((s) => s.id === SUB_A).status;

        const result = await reconcileExternalBilling(db, {
            merchantId: MERCHANT_A,
            platform: 'stripe',
            eventId: 'evt_unknown_status_1',
            eventType: 'customer.subscription.updated',
            externalCustomerId: 'cus_alice_A',
            externalOrderId: null,
            externalMetadataId: null,
            targetStatus: null, // mapStripeStatusToOrbit returned null
            payload: {},
        });

        expect(result.status).toBe('reconciled');
        expect(result.subscription_id).toBeNull();
        expect(result.matched).toBe(false);

        // Status unchanged
        const after = db.tables.subscriptions.find((s) => s.id === SUB_A).status;
        expect(after).toBe(before);
    });

    it('two merchants with the same customer email are matched independently', async () => {
        // Merchant A cancels their alice subscription
        const resA = await reconcileExternalBilling(db, {
            merchantId: MERCHANT_A,
            platform: 'stripe',
            eventId: 'evt_cancel_alice_A',
            eventType: 'customer.subscription.deleted',
            externalCustomerId: 'cus_alice_A',
            externalOrderId: null,
            externalMetadataId: null,
            targetStatus: 'cancelled',
            payload: {},
        });
        expect(resA.subscription_id).toBe(SUB_A);

        // Merchant B activates their alice subscription
        const resB = await reconcileExternalBilling(db, {
            merchantId: MERCHANT_B,
            platform: 'stripe',
            eventId: 'evt_activate_alice_B',
            eventType: 'invoice.paid',
            externalCustomerId: 'cus_alice_B',
            externalOrderId: null,
            externalMetadataId: null,
            targetStatus: 'active',
            payload: {},
        });
        expect(resB.subscription_id).toBe(SUB_B);

        // Final state: A cancelled, B active
        expect(db.tables.subscriptions.find((s) => s.id === SUB_A).status).toBe('cancelled');
        expect(db.tables.subscriptions.find((s) => s.id === SUB_B).status).toBe('active');
    });
});

// ---------------------------------------------------------------------------
// POST /api/integrations/shopify (HTTP route)
// ---------------------------------------------------------------------------
describe('POST /api/integrations/shopify', () => {
    it('resolves merchant from x-shopify-shop-domain and reconciles a paid order', async () => {
        const payload = {
            id: 888123456,
            email: 'bob@example.com',
            financial_status: 'paid',
            customer: { id: 777123, email: 'bob@example.com' },
            note_attributes: [],
        };
        const body = JSON.stringify(payload);
        const signature = signShopifyPayload(body, SHOPIFY_SECRET);

        const res = await request(app)
            .post('/api/integrations/shopify')
            .set('Content-Type', 'application/json')
            .set('x-shopify-hmac-sha256', signature)
            .set('x-shopify-topic', 'orders/paid')
            .set('x-shopify-webhook-id', 'wh_shopify_order_1')
            .set('x-shopify-shop-domain', 'merchant-a.myshopify.com')
            .send(body);

        expect(res.status).toBe(200);
        expect(res.body.received).toBe(true);
        expect(res.body.status).toBe('reconciled');
        expect(res.body.subscription_id).toBe(SUB_BOB);
        expect(res.body.status_after).toBe('active');

        const updatedSub = db.tables.subscriptions.find((s) => s.id === SUB_BOB);
        expect(updatedSub.status).toBe('active');
        expect(updatedSub.metadata.shopify_order_id).toBe('888123456');

        const audit = db.tables.billing_reconciliations.find((r) => r.event_id === 'wh_shopify_order_1');
        expect(audit).toBeDefined();
        expect(audit.platform).toBe('shopify');
        expect(audit.merchant_id).toBe(MERCHANT_A);
    });

    it('ignores an event when the merchant cannot be resolved', async () => {
        const payload = { id: 999, financial_status: 'paid', note_attributes: [] };
        const body = JSON.stringify(payload);
        const signature = signShopifyPayload(body, SHOPIFY_SECRET);

        const res = await request(app)
            .post('/api/integrations/shopify')
            .set('Content-Type', 'application/json')
            .set('x-shopify-hmac-sha256', signature)
            .set('x-shopify-topic', 'orders/paid')
            .set('x-shopify-webhook-id', 'wh_no_merchant')
            // No shop domain, no orbit_merchant_id in note_attributes
            .send(body);

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('ignored');
        expect(res.body.reason).toBe('merchant_unresolvable');
    });

    it('ignores an event with an unknown status', async () => {
        const payload = {
            id: 1234,
            financial_status: 'pending',
            note_attributes: [{ name: 'orbit_merchant_id', value: MERCHANT_A }],
        };
        const body = JSON.stringify(payload);
        const signature = signShopifyPayload(body, SHOPIFY_SECRET);

        const res = await request(app)
            .post('/api/integrations/shopify')
            .set('Content-Type', 'application/json')
            .set('x-shopify-hmac-sha256', signature)
            .set('x-shopify-topic', 'orders/edited') // maps to null
            .set('x-shopify-webhook-id', 'wh_unknown_status')
            .send(body);

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('ignored');
        expect(res.body.reason).toBe('unknown_status');
    });

    it('rejects a request with an invalid Shopify signature', async () => {
        const body = JSON.stringify({ id: 999 });
        const res = await request(app)
            .post('/api/integrations/shopify')
            .set('Content-Type', 'application/json')
            .set('x-shopify-hmac-sha256', 'aW52YWxpZF9zaWduYXR1cmU=')
            .set('x-shopify-shop-domain', 'merchant-a.myshopify.com')
            .send(body);

        expect(res.status).toBe(400);
        expect(res.body.error).toContain('signature');
    });

    it('processes duplicate Shopify webhooks idempotently', async () => {
        const payload = {
            id: 777000,
            financial_status: 'paid',
            note_attributes: [{ name: 'orbit_merchant_id', value: MERCHANT_A }],
        };
        const body = JSON.stringify(payload);
        const signature = signShopifyPayload(body, SHOPIFY_SECRET);
        const headers = {
            'Content-Type': 'application/json',
            'x-shopify-hmac-sha256': signature,
            'x-shopify-topic': 'orders/paid',
            'x-shopify-webhook-id': 'wh_idempotent_1',
        };

        const r1 = await request(app).post('/api/integrations/shopify').set(headers).send(body);
        expect(r1.status).toBe(200);
        expect(r1.body.status).toBe('reconciled');

        const r2 = await request(app).post('/api/integrations/shopify').set(headers).send(body);
        expect(r2.status).toBe(200);
        expect(r2.body.status).toBe('duplicate');
        expect(db.tables.billing_reconciliations.filter((r) => r.event_id === 'wh_idempotent_1')).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
// POST /api/integrations/stripe — route must not exist any more
// ---------------------------------------------------------------------------
describe('POST /api/integrations/stripe (removed)', () => {
    it('returns 404 — Stripe events are handled by /webhooks/stripe', async () => {
        const body = JSON.stringify({ id: 'evt_x', type: 'invoice.paid', data: { object: {} } });
        const res = await request(app)
            .post('/api/integrations/stripe')
            .set('Content-Type', 'application/json')
            .send(body);

        expect(res.status).toBe(404);
    });
});
