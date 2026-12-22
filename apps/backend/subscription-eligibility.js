// One open subscription per plan and wallet (#499).
//
// A cancelled subscription is history: it keeps its payments and audit trail,
// and the same wallet may subscribe to the plan again. Every other status
// (active, past_due, pending_promo, cancelling, ...) still holds the plan, so a
// second subscription is refused, before the customer signs anything.

const CLOSED_SUBSCRIPTION_STATUSES = Object.freeze(['cancelled']);

const isOpenSubscription = (subscription) =>
    Boolean(subscription) && !CLOSED_SUBSCRIPTION_STATUSES.includes(subscription.status);

const customerPortalUrl = (frontendUrl = process.env.FRONTEND_URL) =>
    `${String(frontendUrl || 'https://useorbit.xyz').replace(/\/+$/, '')}/portal`;

// Newest open subscription of this wallet to this plan, or null.
async function findOpenSubscription(supabase, { planId, wallet }) {
    const { data, error } = await supabase
        .from('subscriptions')
        .select('id, status, created_at')
        .eq('plan_id', planId)
        .eq('customer_wallet_address', wallet)
        .neq('status', 'cancelled')
        .order('created_at', { ascending: false })
        .limit(1);
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    return isOpenSubscription(row) ? row : null;
}

// A Soroban vault is keyed by wallet and merchant, not plan. Refuse a second
// open subscription under another plan before the customer signs a new vault.
async function findOpenMerchantSubscription(supabase, { merchantId, wallet }) {
    const { data: plans, error: plansError } = await supabase
        .from('plans')
        .select('id')
        .eq('merchant_id', merchantId);
    if (plansError) throw plansError;

    const planIds = (plans || []).map((plan) => plan.id);
    if (planIds.length === 0) return null;

    const { data, error } = await supabase
        .from('subscriptions')
        .select('id, status, plan_id, created_at')
        .eq('customer_wallet_address', wallet)
        .in('plan_id', planIds)
        .neq('status', 'cancelled')
        .order('created_at', { ascending: false })
        .limit(1);
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    return isOpenSubscription(row) ? row : null;
}

const alreadySubscribedBody = (subscription = null) => ({
    error: 'This wallet already has an open subscription to this plan. You can manage it in the customer portal.',
    code: 'already_subscribed',
    ...(subscription?.id ? { subscription_id: subscription.id, subscription_status: subscription.status } : {}),
    portal_url: customerPortalUrl(),
});

const merchantVaultAlreadyExistsBody = (subscription = null) => ({
    error: 'This wallet already has an open subscription with this merchant. Each customer can have one vault per merchant.',
    code: 'merchant_vault_already_exists',
    ...(subscription?.id ? { subscription_id: subscription.id, subscription_status: subscription.status } : {}),
    portal_url: customerPortalUrl(),
});

module.exports = {
    CLOSED_SUBSCRIPTION_STATUSES,
    isOpenSubscription,
    customerPortalUrl,
    findOpenSubscription,
    findOpenMerchantSubscription,
    alreadySubscribedBody,
    merchantVaultAlreadyExistsBody,
};
