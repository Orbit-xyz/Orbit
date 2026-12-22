import { describe, it, expect } from 'vitest';
import portal from '../customer-portal.js';
// The shared portal contract used by the frontend page (#490).
import {
    CUSTOMER_PORTAL_ROUTES,
    PORTAL_SUBSCRIPTION_FIELDS,
    PORTAL_PLAN_FIELDS,
} from '../../frontend/src/lib/customer-portal-api.ts';

// Records every route the portal registers, without starting a server.
function registeredRoutes() {
    const routes = [];
    const app = { locals: {} };
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        app[method] = (path) => { routes.push(`${method.toUpperCase()} ${path}`); };
    }
    portal.registerCustomerPortalRoutes(app, () => null, () => null);
    return routes;
}

describe('customer portal API contract (#490)', () => {
    const routes = registeredRoutes();
    const paths = routes.map((route) => route.split(' ')[1]);

    it('serves every route the frontend uses', () => {
        for (const route of Object.values(CUSTOMER_PORTAL_ROUTES)) {
            expect(paths, `missing backend route ${route}`).toContain(route);
        }
    });

    it('serves the retry route and no longer serves a free-amount modify route', () => {
        expect(routes).toContain('POST /customer-portal/retry');
        expect(routes).toContain('POST /customer-portal/change-plan');
        expect(paths).not.toContain('/customer-portal/modify');
    });

    it('serializes a subscription into exactly the shared fields', () => {
        const row = {
            id: 'sub-1', plan_id: 'plan-1', status: 'past_due', customer_wallet_address: 'GABC',
            next_billing_date: '2026-12-01T00:00:00Z', created_at: '2026-10-01T00:00:00Z',
            retry_count: 1, next_dunning_retry_at: '2026-12-05T00:00:00Z',
            last_failure: { code: 'insufficient_allowance', occurred_at: '2026-12-01T00:00:00Z', message: 'x' },
            metadata: { pending_plan_change: { plan_id: 'plan-2', requested_at: '2026-12-02T00:00:00Z' } },
            plans: { id: 'plan-1', name: 'Pro', usdc_amount: 100, interval_seconds: 60, currency: 'USDC',
                merchants: { name: 'Acme', wallet_address: 'GMERCHANT' } },
        };
        const serialized = portal.toPortalSubscription(row);
        expect(Object.keys(serialized).sort()).toEqual([...PORTAL_SUBSCRIPTION_FIELDS].sort());
        expect(serialized.failure.code).toBe('insufficient_allowance');
        expect(serialized.access_ends_at).toEqual(expect.any(String));
        expect(serialized.pending_plan_change.plan_id).toBe('plan-2');

        const active = portal.toPortalSubscription({ ...row, status: 'active', metadata: null, plans: null });
        expect(Object.keys(active).sort()).toEqual([...PORTAL_SUBSCRIPTION_FIELDS].sort());
        expect(active.failure).toBeNull();
        expect(active.access_ends_at).toBeNull();
    });

    it('serializes a plan into exactly the shared fields', () => {
        const plan = portal.toPortalPlan({ id: 'p', name: 'Lite', usdc_amount: 5, interval_seconds: 60, currency: 'USDC', merchant_id: 'm' });
        expect(Object.keys(plan).sort()).toEqual([...PORTAL_PLAN_FIELDS].sort());
    });
});
