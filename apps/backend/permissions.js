const { ROLES, ROLE_RANK } = require('./organizations');

/**
 * Organization role required by every merchant route (#486).
 *
 *   viewer    – read-only access to the merchant's data
 *   developer – viewer, plus integration work: webhooks, alert channels,
 *               usage reporting and triggering/submitting pulls
 *   admin     – developer, plus business changes: plans, coupons, payment
 *               links, subscriptions, refunds, dunning, invoices, payroll,
 *               compliance and team management
 *   owner     – everything, including merchant API keys, payout
 *               destinations, organization creation, data erasure and
 *               snapshot restore
 *
 * Keys without an organization member (legacy merchant keys and wallet
 * sessions) act as owner. A route missing from this table is refused for
 * every non-owner key; test/permissions.test.js fails if one is missing.
 */
const ROUTE_PERMISSIONS = Object.freeze({
    // Wallet sessions
    'GET /auth/wallet/session': 'viewer',
    'POST /auth/wallet/signout': 'viewer',

    // GraphQL has no mutations: queries and the settlement feed are reads
    'GET /graphql': 'viewer',
    'POST /graphql': 'viewer',

    // Payment links
    'GET /payment-links': 'viewer',
    'GET /payment-links/plans': 'viewer',
    'POST /payment-links': 'admin',

    // Plans and price schedules
    'GET /plans': 'viewer',
    'POST /plans': 'admin',
    'GET /plans/:id/price-schedules': 'viewer',
    'POST /plans/:id/price-schedules': 'admin',
    'DELETE /price-schedules/:id': 'admin',
    'POST /price-schedules/process': 'admin',

    // Subscriptions
    'GET /subscribers': 'viewer',
    'GET /subscriptions/:id/timeline': 'viewer',
    'GET /subscriptions/:id/diagnostics': 'viewer',
    'GET /subscriptions/:id/invoices': 'viewer',
    'POST /subscriptions/:id/recovery-link': 'admin',
    'POST /subscriptions/:id/refund': 'admin',
    'GET /subscriptions/:id/refunds': 'viewer',
    'POST /refunds/:id/submit': 'admin',
    'POST /refunds/:id/cancel': 'admin',
    'POST /subscriptions/:id/cancel': 'admin',
    'POST /subscriptions/:id/cancel/submit': 'admin',
    'POST /subscriptions/:id/cancel/abort': 'admin',
    'POST /subscriptions/:id/balance-reminder': 'admin',
    'POST /subscriptions/:id/waive': 'admin',
    'POST /subscriptions/:id/check-pull': 'developer',

    // Pulls and relaying
    'POST /trigger-pull': 'developer',
    'POST /submit-pull': 'developer',
    'POST /relay/prepare-pull': 'developer',
    'POST /relay/submit-pull': 'developer',
    'GET /relay/budget': 'viewer',
    'GET /admin/failures': 'developer',
    'POST /admin/failures/:id/retry': 'developer',

    // Merchant API keys: these keys act as owner, so only an owner may mint or revoke them
    'GET /api-keys': 'admin',
    'POST /api-keys': 'owner',
    'DELETE /api-keys/:id': 'owner',

    'GET /audit-logs': 'admin',

    // Dunning
    'POST /dunning/process': 'admin',
    'GET /dunning/workflow': 'viewer',
    'PUT /dunning/workflow': 'admin',
    'GET /dunning/analytics': 'viewer',

    // Webhooks (list and delivery reads expose signing secrets and payloads)
    'GET /webhooks': 'developer',
    'POST /webhooks': 'developer',
    'PUT /webhooks/:id': 'developer',
    'DELETE /webhooks/:id': 'developer',
    'GET /webhooks/deliveries': 'developer',
    'POST /webhooks/deliveries/:id/resend': 'developer',
    'GET /webhooks/dead-letters': 'developer',
    'POST /webhooks/dead-letters/:id/replay': 'developer',
    'POST /webhooks/test': 'developer',
    'POST /webhooks/:id/rotate-secret': 'developer',
    'POST /webhooks/:id/verify': 'developer',
    'POST /webhooks/:id/backfill': 'developer',
    'GET /webhook-alert-channels': 'developer',
    'POST /webhook-alert-channels': 'developer',
    'DELETE /webhook-alert-channels/:id': 'developer',

    // Invoices
    'GET /api/verify/invoice/:invoiceId': 'viewer',
    'GET /invoices': 'viewer',
    'GET /invoices/:id/download': 'viewer',

    // Compliance
    'GET /compliance/tax-export': 'admin',
    'GET /compliance/tax-profile': 'admin',
    'PUT /compliance/tax-profile': 'admin',
    'GET /compliance/contractors': 'admin',
    'PUT /compliance/contractors': 'admin',

    // Domains and branding
    'GET /domains': 'viewer',
    'POST /domains': 'admin',
    'POST /domains/:id/verify': 'admin',
    'POST /domains/:id/slugs': 'admin',
    'DELETE /domains/:id/slugs/:slugId': 'admin',
    'DELETE /domains/:id': 'admin',
    'GET /merchant/profile': 'viewer',
    'PATCH /merchant/profile': 'admin',

    // Merchant-managed migrations; subscriber consent routes are public by signed link.
    'GET /plan-migrations': 'viewer',
    'POST /plan-migrations': 'admin',

    // Gift passes
    'POST /gift-passes/create': 'admin',
    'POST /gift-passes/:id/payment': 'admin',
    'POST /gift-passes/confirm-payment': 'admin',
    'POST /gift-passes/revoke': 'admin',
    'GET /gift-passes': 'viewer',
    'POST /gift-passes': 'admin',
    'PATCH /gift-passes/:id': 'admin',
    'DELETE /gift-passes/:id': 'admin',

    // Organizations: member routes also check the role inside the organization
    'POST /organizations': 'owner',
    'GET /organizations': 'viewer',
    'GET /organizations/:organizationId/members': 'viewer',
    'POST /organizations/:organizationId/members': 'admin',
    'PATCH /organizations/:organizationId/members/:walletAddress': 'admin',
    'DELETE /organizations/:organizationId/members/:walletAddress': 'admin',
    'POST /organizations/:organizationId/api-keys': 'admin',

    'POST /privacy/erasure-request': 'owner',

    // Usage-based billing
    'POST /usage-records': 'developer',
    'GET /usage-reconciliation/:subscriptionId': 'viewer',
    'POST /usage-rollups/run': 'developer',

    'GET /analytics/cohorts': 'viewer',
    'GET /churn-surveys': 'viewer',
    'GET /api/notifications': 'viewer',
    'GET /api/notifications/unread-count': 'viewer',
    'POST /api/notifications/mark-read': 'developer',
    'DELETE /api/notifications/:notification_id': 'developer',
    'GET /api/notifications/preferences': 'viewer',
    'POST /api/notifications/preferences': 'admin',
    'GET /api/churn-survey/aggregates': 'viewer',
    'GET /api/churn-survey/export': 'viewer',
    'GET /api/churn-survey/responses-by-reason': 'viewer',
    'GET /billing/unified-summary': 'viewer',
    'GET /reports/transactions/export': 'viewer',

    // Notification templates
    'GET /notification-templates': 'viewer',
    'PUT /notification-templates/:type': 'admin',
    'POST /notification-templates/:type/test': 'admin',

    'POST /proofs/mrr-attestation': 'admin',

    // Transaction signing
    'POST /signing-sessions': 'admin',
    'POST /signing-sessions/:id/signatures': 'admin',
    'GET /multisig/proposals': 'viewer',
    'POST /multisig/proposals': 'admin',
    'POST /multisig/:id/signatures': 'admin',
    'POST /multisig/:id/broadcast': 'admin',

    // Coupons
    'GET /coupons': 'viewer',
    'POST /coupons': 'admin',
    'PATCH /coupons/:id': 'admin',

    // Payout destinations decide where the money goes
    'GET /payout-splits': 'viewer',
    'POST /payout-splits': 'owner',
    'PATCH /payout-splits/:id': 'owner',
    'DELETE /payout-splits/:id': 'owner',
    'GET /payout-distributions': 'viewer',
    'POST /payout-distributions/reconcile': 'admin',

    // Contract state snapshots
    'GET /snapshots': 'viewer',
    'POST /snapshots/export': 'developer',
    'POST /snapshots/restore': 'owner',

    // Credentials
    'POST /credentials': 'admin',
    'POST /credentials/:jti/revoke': 'admin',

    // Payroll
    'GET /payroll/batches': 'viewer',
    'POST /payroll/batches': 'admin',
    'GET /payroll/streams': 'viewer',
    'POST /payroll/streams/claim': 'admin',
    'GET /payroll/contacts': 'admin',
    'POST /payroll/contacts': 'admin',
    'DELETE /payroll/contacts/:id': 'admin',
});

const ROUTE_SCOPES = Object.freeze({
    'GET /plan-migrations': 'subscribers:read',
    'POST /plan-migrations': 'plans:write',
    'GET /gift-passes': 'subscribers:read',
    'POST /gift-passes/create': 'plans:write',
    'POST /gift-passes/:id/payment': 'plans:write',
    'POST /gift-passes/confirm-payment': 'plans:write',
    'POST /gift-passes/revoke': 'plans:write',
    'DELETE /gift-passes/:id': 'plans:write',
    'PATCH /gift-passes/:id': 'plans:write',
    'POST /trigger-pull': 'pull:execute',
    'POST /submit-pull': 'pull:execute',
    'POST /relay/prepare-pull': 'pull:execute',
    'POST /relay/submit-pull': 'pull:execute',
    'GET /relay/budget': 'pull:execute',
    'POST /plans': 'plans:write',
    'GET /plans': 'plans:write',
    'GET /plans/:id/price-schedules': 'plans:write',
    'POST /plans/:id/price-schedules': 'plans:write',
    'DELETE /price-schedules/:id': 'plans:write',
    'POST /price-schedules/process': 'plans:write',
    'GET /payment-links': 'plans:write',
    'GET /payment-links/plans': 'plans:write',
    'POST /payment-links': 'plans:write',
    'GET /subscribers': 'subscribers:read',
    'GET /subscriptions/:id/timeline': 'subscribers:read',
    'GET /subscriptions/:id/diagnostics': 'subscribers:read',
    'GET /subscriptions/:id/invoices': 'subscribers:read',
    'GET /subscriptions/:id/refunds': 'subscribers:read',
    'GET /invoices': 'subscribers:read',
    'GET /invoices/:id/download': 'subscribers:read',
    'GET /usage-reconciliation/:subscriptionId': 'subscribers:read',
    'GET /webhooks': 'webhooks:admin',
    'POST /webhooks': 'webhooks:admin',
    'PUT /webhooks/:id': 'webhooks:admin',
    'DELETE /webhooks/:id': 'webhooks:admin',
    'GET /webhooks/deliveries': 'webhooks:admin',
    'POST /webhooks/deliveries/:id/resend': 'webhooks:admin',
    'POST /webhooks/test': 'webhooks:admin',
    'POST /webhooks/:id/rotate-secret': 'webhooks:admin',
    'POST /webhooks/:id/verify': 'webhooks:admin',
    'POST /webhooks/:id/backfill': 'webhooks:admin',
});

for (const [route, role] of Object.entries(ROUTE_PERMISSIONS)) {
    if (!ROLES.includes(role)) throw new Error(`Unknown role ${role} for ${route}`);
}

/** The permission-table key of the route that is being handled. */
const routeKey = (req) => (req.route
    ? `${req.method} ${req.baseUrl || ''}${req.route.path}`
    : `${req.method} ${req.baseUrl || req.path}`);

const hasRole = (role, minimumRole) => ROLE_RANK[role] !== undefined
    && ROLE_RANK[minimumRole] !== undefined
    && ROLE_RANK[role] <= ROLE_RANK[minimumRole];

/**
 * Runs after authentication on every merchant route. Owner keys pass; any
 * other key needs the role the route declares, and undeclared routes are
 * refused.
 */
const authorizeMerchantRoute = (req, res, next) => {
    const role = req.apiKey?.role || 'owner';
    const required = ROUTE_PERMISSIONS[routeKey(req)];
    const scopes = req.apiKey?.scopes;
    if (Array.isArray(scopes)) {
        const requiredScope = ROUTE_SCOPES[routeKey(req)];
        if (!requiredScope || !scopes.includes(requiredScope)) {
            return res.status(403).json({ error: requiredScope ? `This API key does not include the ${requiredScope} scope` : 'This API key is not scoped for this route', ...(requiredScope ? { required_scope: requiredScope } : {}) });
        }
    }
    if (role === 'owner') return next();
    if (!required) {
        return res.status(403).json({ error: 'This route is limited to owner keys', role });
    }
    if (!hasRole(role, required)) {
        return res.status(403).json({ error: `This route requires the ${required} role`, role, required_role: required });
    }
    next();
};
authorizeMerchantRoute.__merchantAuth = true;

module.exports = { ROUTE_PERMISSIONS, ROUTE_SCOPES, authorizeMerchantRoute, hasRole, routeKey };
