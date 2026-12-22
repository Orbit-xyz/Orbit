// Shared contract between the customer portal page and the backend routes in
// apps/backend/customer-portal.js (#490). The page talks to the backend only
// through these routes and types, so a field the API does not send, or a route
// it does not serve, is caught by `npm run typecheck` and by the route tests
// (apps/frontend/test/customer-portal-routes.test.mjs and
// apps/backend/test/customer-portal-api.test.js).
//
// Keep this file free of runtime imports: the tests load it directly.

export const CUSTOMER_PORTAL_ROUTES = {
  auth: "/customer-portal/auth",
  logout: "/customer-portal/logout",
  subscriptions: "/customer-portal/subscriptions",
  subscriptionPlans: "/customer-portal/subscriptions/:id/plans",
  receipts: "/customer-portal/receipts",
  receiptDownload: "/customer-portal/receipts/:id/download",
  changePlan: "/customer-portal/change-plan",
  retry: "/customer-portal/retry",
  cancel: "/customer-portal/cancel",
} as const;

export type CustomerPortalRoute =
  (typeof CUSTOMER_PORTAL_ROUTES)[keyof typeof CUSTOMER_PORTAL_ROUTES];

/** Fills `:id`-style parameters of a portal route. */
export function portalPath(route: CustomerPortalRoute, params: Record<string, string> = {}): string {
  return route.replace(/:([a-z_]+)/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`Missing route parameter ${name}`);
    return encodeURIComponent(value);
  });
}

export type PortalSubscriptionStatus = "active" | "past_due";

export type PortalFailureCode =
  | "insufficient_balance"
  | "insufficient_allowance"
  | "expired_allowance"
  | "rpc_timeout"
  | "vault_terms_mismatch"
  | "unknown";

export interface PortalFailure {
  code: PortalFailureCode;
  /** Customer-facing explanation of the last failed payment. */
  reason: string;
  occurred_at: string | null;
}

export interface PortalPendingPlanChange {
  plan_id: string;
  requested_at: string | null;
}

/** One entry of GET /customer-portal/subscriptions. */
export interface PortalSubscription {
  id: string;
  plan_id: string | null;
  status: PortalSubscriptionStatus;
  customer_wallet_address: string;
  next_billing_date: string | null;
  created_at: string | null;
  plan_name: string | null;
  /** Plan price in raw USDC units (7 decimals), as a decimal string. */
  amount_usdc_units: string | null;
  interval_seconds: number | null;
  currency: string;
  merchant_name: string | null;
  merchant_wallet_address: string | null;
  /** Set for past_due subscriptions only. */
  failure: PortalFailure | null;
  /** When a past_due subscription is cancelled by dunning; null otherwise. */
  access_ends_at: string | null;
  pending_plan_change: PortalPendingPlanChange | null;
}

// Runtime list of every PortalSubscription field. The type checks below fail
// when a field is added to the interface but not here, or the other way round.
export const PORTAL_SUBSCRIPTION_FIELDS = [
  "id",
  "plan_id",
  "status",
  "customer_wallet_address",
  "next_billing_date",
  "created_at",
  "plan_name",
  "amount_usdc_units",
  "interval_seconds",
  "currency",
  "merchant_name",
  "merchant_wallet_address",
  "failure",
  "access_ends_at",
  "pending_plan_change",
] as const satisfies readonly (keyof PortalSubscription)[];

type MissingField = Exclude<keyof PortalSubscription, (typeof PORTAL_SUBSCRIPTION_FIELDS)[number]>;
export const PORTAL_SUBSCRIPTION_FIELDS_COMPLETE: [MissingField] extends [never] ? true : MissingField = true;

export interface PortalSubscriptionsResponse {
  subscriptions: PortalSubscription[];
  page: number;
  limit: number;
}

/** One entry of GET /customer-portal/subscriptions/:id/plans. */
export interface PortalPlan {
  id: string;
  name: string | null;
  amount_usdc_units: string | null;
  interval_seconds: number;
  currency: string;
}

export const PORTAL_PLAN_FIELDS = [
  "id",
  "name",
  "amount_usdc_units",
  "interval_seconds",
  "currency",
] as const satisfies readonly (keyof PortalPlan)[];

type MissingPlanField = Exclude<keyof PortalPlan, (typeof PORTAL_PLAN_FIELDS)[number]>;
export const PORTAL_PLAN_FIELDS_COMPLETE: [MissingPlanField] extends [never] ? true : MissingPlanField = true;

export interface PortalPlansResponse {
  subscription_id: string;
  plans: PortalPlan[];
}

/** Unsigned transaction the customer signs in their wallet. */
export interface PortalPreparedTransaction {
  transaction_xdr: string;
  network_passphrase: string;
  subscription_id: string;
  message?: string;
}

/** POST /customer-portal/retry success (200) or accepted (202). */
export interface PortalRetryResult {
  status: "settled" | "pending";
  subscription_id?: string;
  transaction_hash?: string | null;
  message?: string;
}

/** POST /customer-portal/retry 402: what the customer must fix first. */
export interface PortalRetryShortfall {
  error: string;
  code: "insufficient_funds";
  message: string;
  token: string;
  required_amount: string;
  balance: string;
  allowance: string;
  balance_shortfall: string;
  allowance_shortfall: string;
  approval: {
    transaction_xdr: string;
    network_passphrase: string;
    amount: string;
    expiration_ledger: number;
  } | null;
}

export interface PortalReceipt {
  id: string;
  subscription_id?: string;
  plan_name?: string;
  merchant_name?: string;
  created_at: string;
  tx_hash: string;
  transaction_url?: string | null;
  download_url?: string;
}
