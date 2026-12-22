import type { PaymentLink } from "../components/dashboard/dashboard-types";
const DAY_SECONDS = 86_400;
/** Same as USDC_DECIMALS in ./usdc; kept local so this module has no runtime imports (node --test). */
const USDC_DECIMALS = 7;

function fromRawUsdc(raw: number | string | null | undefined): number {
  const value = Number(raw ?? 0);
  return Number.isFinite(value) ? value / 10 ** USDC_DECIMALS : 0;
}

/** Plan fields returned with a payment link (`plans!inner(...)` in the API). */
export interface ApiPaymentLinkPlan {
  id: string;
  name: string;
  /** Raw token units (7 decimals). */
  usdc_amount: number | string;
  interval_seconds: number | string;
  currency?: string | null;
}

/** A payment link as returned by `GET /payment-links` and `POST /payment-links`. */
export interface ApiPaymentLink {
  id: string;
  plan_id: string;
  title: string;
  headline?: string | null;
  logo_url?: string | null;
  terms_url?: string | null;
  cta_text: string;
  accent_color: string;
  redirect_url: string | null;
  collect_email: boolean;
  collect_discord: boolean;
  active: boolean;
  created_at?: string;
  plans?: ApiPaymentLinkPlan | null;
}

/** Public URL of the hosted checkout page for a link. */
export function hostedLinkUrl(id: string, origin?: string): string {
  const base = origin ?? (typeof window !== "undefined" ? window.location.origin : "https://orbit.network");
  return `${base}/pay/${id}`;
}

/**
 * Maps an API payment link to the dashboard row. The API does not track visits
 * or conversions yet, so both start at 0. Every link is backed by a recurring
 * plan, so the type is always "recurring".
 */
export function mapApiPaymentLink(link: ApiPaymentLink, origin?: string): PaymentLink {
  const intervalSeconds = Number(link.plans?.interval_seconds ?? 0);
  return {
    id: link.id,
    title: link.title,
    amount: fromRawUsdc(link.plans?.usdc_amount),
    currency: link.plans?.currency || "USDC",
    type: "recurring",
    intervalDays: intervalSeconds > 0 ? Math.max(1, Math.round(intervalSeconds / DAY_SECONDS)) : undefined,
    url: hostedLinkUrl(link.id, origin),
    clicks: 0,
    conversions: 0,
    network: "stellar-testnet",
    status: link.active ? "active" : "disabled",
  };
}
