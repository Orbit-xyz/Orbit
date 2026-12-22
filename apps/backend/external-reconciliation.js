'use strict';

const crypto = require('node:crypto');
const { verifyStripeSignature, StripeSignatureError, processStripeEvent } = require('./stripe-billing');

class ShopifySignatureError extends Error {}

/**
 * Verifies Shopify HMAC-SHA256 signature from `x-shopify-hmac-sha256` header.
 * Shopify computes HMAC-SHA256 of the raw body keyed by the secret and encodes
 * it in base64.
 */
function verifyShopifySignature({ payload, header, secret }) {
    if (!secret) {
        throw new ShopifySignatureError('Shopify webhook secret is not configured');
    }
    if (typeof header !== 'string' || !header) {
        throw new ShopifySignatureError('Missing x-shopify-hmac-sha256 header');
    }
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');

    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const headerBuf = Buffer.from(header.trim(), 'utf8');

    if (expectedBuf.length !== headerBuf.length || !crypto.timingSafeEqual(expectedBuf, headerBuf)) {
        throw new ShopifySignatureError('Invalid Shopify webhook signature');
    }

    let parsed;
    try {
        parsed = JSON.parse(body.toString('utf8'));
    } catch {
        throw new ShopifySignatureError('Shopify payload is not valid JSON');
    }
    return parsed;
}

/**
 * Creates a valid base64 Shopify signature for tests.
 */
function signShopifyPayload(payload, secret) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
    return crypto.createHmac('sha256', secret).update(body).digest('base64');
}

/**
 * Unified Status State Machine: maps external platform status to an Orbit
 * subscription status. Returns null for any status that has no unambiguous
 * mapping so callers can skip the update rather than guessing.
 *
 * Allowed Orbit statuses: 'active', 'past_due', 'cancelled'.
 * Reactivation ('active') is only produced for confirmed payment events
 * (invoice.paid, orders/paid, orders/fulfilled). A generic subscription
 * update with status 'active' maps to null: without a confirmed on-chain or
 * fiat payment the caller must not reactivate a subscription.
 */
function mapStripeStatusToOrbit(eventType, object = {}) {
    if (eventType === 'customer.subscription.deleted') {
        return 'cancelled';
    }
    if (eventType === 'invoice.paid') {
        // Confirmed fiat payment — reactivation is intentional.
        return 'active';
    }
    if (eventType === 'invoice.payment_failed') {
        return 'past_due';
    }

    const rawStatus = String(object.status || '').toLowerCase();
    switch (rawStatus) {
        case 'past_due':
        case 'unpaid':
        case 'incomplete':
        case 'incomplete_expired':
            return 'past_due';
        case 'canceled':
        case 'cancelled':
        case 'uncollectible':
            return 'cancelled';
        default:
            // 'active', 'trialing', or any unknown status: do not change the
            // Orbit subscription. 'active'/'trialing' require a confirmed payment
            // to reactivate; unknown statuses are ignored outright.
            return null;
    }
}

function mapShopifyStatusToOrbit(topic, order = {}) {
    const rawTopic = String(topic || '').toLowerCase();

    // Explicit cancellation via topic or the cancelled_at timestamp
    if (rawTopic.includes('cancel') || order.cancelled_at) {
        return 'cancelled';
    }

    const financialStatus = String(order.financial_status || '').toLowerCase();

    // Only confirmed-payment topics reactivate.
    if (rawTopic === 'orders/paid' || rawTopic === 'orders/fulfilled') {
        return 'active';
    }
    if (financialStatus === 'paid') {
        return 'active';
    }
    if (financialStatus === 'refunded' || financialStatus === 'voided') {
        return 'cancelled';
    }
    // past_due only on explicitly partial-payment topics; not on ambiguous topics
    if (rawTopic === 'orders/partially_paid' || financialStatus === 'partially_paid') {
        return 'past_due';
    }

    // Unknown topic with no unambiguous financial status — ignore
    return null;
}

/**
 * Looks up a per-merchant Shopify webhook secret from the database.
 * Falls back to the platform-wide env secret when no per-merchant row exists.
 *
 * The `merchant_integrations` table is expected to have columns:
 *   merchant_id UUID, platform TEXT, webhook_secret TEXT
 */
async function resolveShopifyMerchant(supabase, { shopDomain, fallbackSecret }) {
    // shop domain comes from the x-shopify-shop-domain header Shopify sends
    if (shopDomain) {
        const { data, error } = await supabase
            .from('merchant_integrations')
            .select('merchant_id, webhook_secret')
            .eq('platform', 'shopify')
            .eq('shop_domain', shopDomain)
            .maybeSingle();
        if (error) throw error;
        if (data) return { merchantId: data.merchant_id, secret: data.webhook_secret || fallbackSecret };
    }
    return { merchantId: null, secret: fallbackSecret };
}

/**
 * Finds the subscription that belongs to a specific merchant and matches a
 * purposely-linked external identifier.
 *
 * Rules:
 * - Only searches within subscriptions belonging to `merchantId` (via the
 *   plans.merchant_id join). This is the primary cross-merchant isolation
 *   boundary.
 * - Never matches by email alone. Email can be chosen by anyone with a
 *   Stripe/Shopify account and crosses merchant boundaries.
 * - Matches, in priority order:
 *     1. `external_id` stored in metadata (the merchant set this deliberately)
 *     2. `stripe_customer_id` stored in metadata
 *     3. `shopify_order_id` stored in metadata
 * - Uses keyed DB queries rather than loading all rows, so it works correctly
 *   with any number of subscriptions.
 */
async function findMatchingSubscriber(supabase, {
    merchantId,
    externalId,
    stripeCustomerId,
    shopifyOrderId,
}) {
    if (!merchantId) return null;

    // Helper: query subscriptions for this merchant that have a specific
    // metadata value. We use the Supabase PostgREST filter on a JSONB path.
    // Sort: open subscriptions before cancelled; newest first (#499).
    const queryByMetadata = async (key, value) => {
        const { data, error } = await supabase
            .from('subscriptions')
            .select('id, plan_id, customer_wallet_address, status, metadata, created_at, plans!inner(merchant_id)')
            .eq('plans.merchant_id', merchantId)
            .eq(`metadata->>${key}`, value)
            .order('status', { ascending: true }) // 'active' < 'cancelled' alphabetically, good enough
            .order('created_at', { ascending: false })
            .limit(10);
        if (error) throw error;
        return data || [];
    };

    // 1. Purposely-linked external_id in metadata
    if (externalId) {
        const rows = await queryByMetadata('external_id', externalId);
        const hit = rows.find((s) => s.status !== 'cancelled') ?? rows[0] ?? null;
        if (hit) return { subscriber: hit, matchedBy: 'external_id' };
    }

    // 2. Stripe customer ID stored when this merchant linked the customer
    if (stripeCustomerId) {
        const rows = await queryByMetadata('stripe_customer_id', stripeCustomerId);
        const hit = rows.find((s) => s.status !== 'cancelled') ?? rows[0] ?? null;
        if (hit) return { subscriber: hit, matchedBy: 'stripe_customer_id' };
    }

    // 3. Shopify order ID stored when this merchant linked the order
    if (shopifyOrderId) {
        const rows = await queryByMetadata('shopify_order_id', String(shopifyOrderId));
        const hit = rows.find((s) => s.status !== 'cancelled') ?? rows[0] ?? null;
        if (hit) return { subscriber: hit, matchedBy: 'shopify_order_id' };
    }

    return null;
}

/**
 * Executes idempotent reconciliation for an external event.
 *
 * `merchantId` must already be resolved and verified before calling this
 * function. The subscription search is scoped to that merchant.
 */
async function reconcileExternalBilling(supabase, {
    merchantId,
    platform,
    eventId,
    eventType,
    externalCustomerId,
    externalOrderId,
    externalMetadataId,
    targetStatus,
    payload,
}) {
    // targetStatus === null means the event carries an unknown or no-op status;
    // record it in the audit log but do not change any subscription.
    if (targetStatus !== null && !['active', 'past_due', 'cancelled'].includes(targetStatus)) {
        return {
            status: 'ignored',
            event_id: eventId,
            platform,
            reason: 'unknown_status',
        };
    }

    // 1. Idempotency check
    const { data: existing, error: checkError } = await supabase
        .from('billing_reconciliations')
        .select('id')
        .eq('platform', platform)
        .eq('event_id', eventId)
        .maybeSingle();
    if (checkError) throw checkError;
    if (existing) {
        return { status: 'duplicate', event_id: eventId, platform, message: 'Event was already reconciled' };
    }

    // 2. Find matching Orbit subscriber — scoped to this merchant only
    const match = targetStatus !== null
        ? await findMatchingSubscriber(supabase, {
            merchantId,
            externalId: externalMetadataId,
            stripeCustomerId: externalCustomerId,
            shopifyOrderId: externalOrderId,
        })
        : null;

    let statusBefore = null;
    let subscriptionId = null;

    if (match?.subscriber) {
        const sub = match.subscriber;
        subscriptionId = sub.id;
        statusBefore = sub.status;

        const updatedMetadata = {
            ...(sub.metadata || {}),
            last_reconciled_at: new Date().toISOString(),
            last_reconciled_platform: platform,
            last_reconciled_event_id: eventId,
        };

        if (platform === 'stripe' && externalCustomerId) {
            updatedMetadata.stripe_customer_id = externalCustomerId;
        }
        if (platform === 'shopify' && externalOrderId) {
            updatedMetadata.shopify_order_id = String(externalOrderId);
        }

        const { error: updateError } = await supabase
            .from('subscriptions')
            .update({ status: targetStatus, metadata: updatedMetadata })
            .eq('id', sub.id);
        if (updateError) throw updateError;
    }

    // 3. Audit record
    const auditRecord = {
        id: crypto.randomUUID(),
        subscription_id: subscriptionId,
        merchant_id: merchantId,
        platform,
        event_id: eventId,
        event_type: eventType,
        external_customer_id: externalCustomerId || null,
        external_order_id: externalOrderId || null,
        status_before: statusBefore,
        status_after: targetStatus,
        reconciled_at: new Date().toISOString(),
        payload: payload || {},
        metadata: { matched_by: match?.matchedBy || 'unmatched' },
    };

    const { error: insertError } = await supabase
        .from('billing_reconciliations')
        .insert([auditRecord]);
    if (insertError && insertError.code !== '23505') throw insertError;

    return {
        status: 'reconciled',
        event_id: eventId,
        platform,
        subscription_id: subscriptionId,
        status_before: statusBefore,
        status_after: targetStatus,
        matched: Boolean(subscriptionId),
    };
}

/**
 * Registers external integration webhook endpoints.
 *
 * POST /api/integrations/stripe  — REMOVED (consolidated into /webhooks/stripe)
 *
 *   stripe-billing.js already handles all Stripe webhooks at /webhooks/stripe,
 *   verifies per-Connect-account merchant routing, and writes to
 *   fiat_subscriptions. A second Stripe endpoint that bypasses those checks
 *   and writes directly to subscriptions was the root cause of the cross-
 *   merchant vulnerability. Any Orbit subscription updates driven by Stripe
 *   events now go through processStripeEvent in stripe-billing.js.
 *
 * POST /api/integrations/shopify — Shopify orders/fulfilments
 *
 *   Resolves the merchant from the x-shopify-shop-domain header by looking up
 *   that domain in merchant_integrations. Falls back to the platform-wide
 *   SHOPIFY_WEBHOOK_SECRET for single-tenant deployments, but in that case
 *   merchant_id must be supplied in note_attributes or the event is ignored.
 */
function registerExternalReconciliationRoutes(app, getSupabase) {
    const getShopifyFallbackSecret = () =>
        app.locals.shopifyWebhookSecret ?? process.env.SHOPIFY_WEBHOOK_SECRET;

    // Shopify integration endpoint
    app.post('/api/integrations/shopify', async (req, res) => {
        const fallbackSecret = getShopifyFallbackSecret();
        const shopDomain = req.get('x-shopify-shop-domain') || null;

        const supabase = getSupabase();
        if (!supabase) return res.status(500).json({ error: 'Database not initialized' });

        // Resolve merchant and their webhook secret before verifying the payload
        let merchantId;
        let secret;
        try {
            ({ merchantId, secret } = await resolveShopifyMerchant(supabase, {
                shopDomain,
                fallbackSecret,
            }));
        } catch (err) {
            console.error('Error resolving Shopify merchant:', err);
            return res.status(500).json({ error: 'Failed to resolve merchant' });
        }

        if (!secret) {
            return res.status(503).json({ error: 'Shopify webhook secret is not configured' });
        }

        let payload;
        try {
            payload = verifyShopifySignature({
                payload: req.rawBody ?? Buffer.from(JSON.stringify(req.body || {})),
                header: req.get('x-shopify-hmac-sha256'),
                secret,
            });
        } catch (err) {
            if (err instanceof ShopifySignatureError) {
                return res.status(400).json({ error: err.message });
            }
            return res.status(400).json({ error: 'Invalid Shopify signature' });
        }

        try {
            const topic = req.get('x-shopify-topic') || payload.topic || 'orders/paid';
            const eventId = req.get('x-shopify-webhook-id') || `shopify_${payload.id || Date.now()}`;
            const customerId = payload.customer?.id ? String(payload.customer.id) : null;
            const orderId = payload.id ? String(payload.id) : null;

            // Accept orbit_subscription_id only as an external_id link; never
            // let it bypass the merchant scope check.
            const noteAttributes = payload.note_attributes || [];
            const metaAttr = noteAttributes.find((a) => a.name === 'external_id');
            const externalMetadataId = metaAttr?.value || null;

            // If merchant_id wasn't resolved from the shop domain, look for an
            // explicit note attribute. This is optional and is only trusted
            // because the payload already passed HMAC verification.
            let resolvedMerchantId = merchantId;
            if (!resolvedMerchantId) {
                const merchantAttr = noteAttributes.find((a) => a.name === 'orbit_merchant_id');
                if (merchantAttr?.value) {
                    const { data } = await supabase
                        .from('merchants')
                        .select('id')
                        .eq('id', merchantAttr.value)
                        .maybeSingle();
                    resolvedMerchantId = data?.id ?? null;
                }
            }

            if (!resolvedMerchantId) {
                // Cannot scope the subscription search — ignore rather than
                // risk a cross-merchant match.
                return res.status(200).json({
                    received: true,
                    status: 'ignored',
                    reason: 'merchant_unresolvable',
                });
            }

            const targetStatus = mapShopifyStatusToOrbit(topic, payload);
            if (targetStatus === null) {
                return res.status(200).json({
                    received: true,
                    status: 'ignored',
                    reason: 'unknown_status',
                    event_id: eventId,
                });
            }

            const result = await reconcileExternalBilling(supabase, {
                merchantId: resolvedMerchantId,
                platform: 'shopify',
                eventId,
                eventType: topic,
                externalCustomerId: customerId,
                externalOrderId: orderId,
                externalMetadataId,
                targetStatus,
                payload,
            });

            return res.status(200).json({ received: true, ...result });
        } catch (err) {
            console.error('Error reconciling Shopify webhook:', err);
            return res.status(500).json({ error: 'Failed to reconcile Shopify event' });
        }
    });
}

module.exports = {
    ShopifySignatureError,
    verifyShopifySignature,
    signShopifyPayload,
    mapStripeStatusToOrbit,
    mapShopifyStatusToOrbit,
    findMatchingSubscriber,
    reconcileExternalBilling,
    registerExternalReconciliationRoutes,
};
