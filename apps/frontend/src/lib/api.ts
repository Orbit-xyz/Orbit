import { FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { getWalletAdapter, type WalletProvider } from "@/lib/wallet-adapters";
import { STELLAR_NETWORK_PASSPHRASE } from "@/lib/stellar-network";
import {
  SubscriberRecord,
  SubscriptionPlan,
  WebhookEndpoint,
  WebhookDeliveryLog,
  PaymentTimelineEvent,
  ApiKeyRecord,
} from "@/components/dashboard/dashboard-types";
import { fromRawUsdc } from "@/lib/usdc";
import type { ApiPaymentLink, ApiPaymentLinkPlan } from "@/lib/payment-links";
import type { ApiOrganizationMember } from "@/lib/team-roles";
import type { CustomDomain, GiftPass } from "@/components/dashboard/dashboard-types";
import type { ContractorTaxRecord, MerchantTaxProfile, SettledBatchDisbursement } from "@/lib/tax-compliance";

export const ORBIT_API_URL =
  process.env.NEXT_PUBLIC_ORBIT_API_URL || "http://localhost:3001";

// Keep the merchant credential in memory; never place a secret in localStorage.
let merchantApiKey = "";
let merchantSessionToken = "";
export function setMerchantApiKey(key: string) { merchantApiKey = key.trim(); }
export function setMerchantSessionToken(token: string) { merchantSessionToken = token.trim(); }
export function merchantRequestHeaders(): Record<string, string> {
  const credential = merchantSessionToken || merchantApiKey;
  return { "Content-Type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) };
}

export const API_KEY_SCOPES = [
  "pull:execute",
  "plans:write",
  "subscribers:read",
  "webhooks:admin",
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string;
  environment: "test" | "live";
  scopes?: string[] | null;
  last_used_at?: string | null;
  created_at: string;
}

function formatLastUsed(value?: string | null): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Never";
  return date.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

function mapApiKey(row: ApiKeyRow, secret = ""): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    fullKeyPreview: secret,
    environment: row.environment,
    scopes: row.scopes || [],
    lastUsed: formatLastUsed(row.last_used_at),
    createdAt: row.created_at,
  };
}

export async function fetchApiKeys(signal?: AbortSignal): Promise<ApiKeyRecord[]> {
  const response = await fetch(new URL("/api-keys", ORBIT_API_URL), {
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ api_keys?: ApiKeyRow[] }>(response, "Failed to load API keys");
  return (data.api_keys || []).map((row) => mapApiKey(row));
}

export async function createApiKey(input: {
  name: string;
  environment: "test" | "live";
  scopes: ApiKeyScope[];
}): Promise<ApiKeyRecord> {
  const response = await fetch(new URL("/api-keys", ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(input),
  });
  const data = await handleResponse<{ api_key: ApiKeyRow; secret: string }>(response, "Failed to create API key");
  return mapApiKey(data.api_key, data.secret);
}

export async function revokeApiKey(id: string): Promise<void> {
  const response = await fetch(new URL(`/api-keys/${encodeURIComponent(id)}`, ORBIT_API_URL), {
    method: "DELETE",
    headers: merchantRequestHeaders(),
  });
  await handleResponse(response, "Failed to revoke API key");
}

export async function fetchPayrollProposal<T>(id: string): Promise<T | null> {
  const response = await fetch(new URL(`/payroll/proposals/${encodeURIComponent(id)}`, ORBIT_API_URL), {
    headers: merchantRequestHeaders(),
  });
  if (response.status === 404) return null;
  return handleResponse<T>(response, "Failed to load payroll proposal");
}

export async function submitVaultLifecycleAction(
  action: "pause" | "resume" | "cancel",
  input: { walletAddress: string; merchantId: string }
): Promise<{ txHash?: string }> {
  const response = await fetch(new URL("/vault/lifecycle", ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({ action, wallet_address: input.walletAddress, merchant_id: input.merchantId }),
  });
  return handleResponse(response, "Failed to update vault lifecycle");
}

export async function fetchSettledDisbursements(year: number): Promise<SettledBatchDisbursement[]> {
  const response = await fetch(new URL(`/payroll/disbursements/settled?year=${year}`, ORBIT_API_URL), {
    headers: merchantRequestHeaders(),
  });
  const data = await handleResponse<{ disbursements?: SettledBatchDisbursement[] }>(response, "Failed to load settled disbursements");
  return data.disbursements || [];
}

export interface WalletAuthUser {
  id: string;
  name: string;
  wallet_address: string;
  created_at: string;
}

export async function requestWalletChallenge(address: string): Promise<{ nonce: string; message: string; expires_at: string }> {
  const response = await fetch(new URL("/auth/wallet/challenge", ORBIT_API_URL), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  return handleResponse(response, "Could not start wallet sign-in");
}

export async function verifyWalletChallenge(
  nonce: string,
  signature: string,
  name?: string
): Promise<{ token: string; expires_at: string; user: WalletAuthUser }> {
  const response = await fetch(new URL("/auth/wallet/verify", ORBIT_API_URL), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce, signature, name }),
  });
  return handleResponse(response, "Could not verify wallet signature");
}

export async function fetchWalletSession(): Promise<{ user: WalletAuthUser }> {
  const response = await fetch(new URL("/auth/wallet/session", ORBIT_API_URL), {
    headers: merchantRequestHeaders(),
  });
  if (response.status === 401) throw new Error("Wallet session expired");
  return handleResponse(response, "Wallet session expired");
}

export async function revokeWalletSession(): Promise<void> {
  const response = await fetch(new URL("/auth/wallet/signout", ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
  });
  if (!response.ok) await handleResponse(response, "Could not sign out");
}

export async function recordPayrollBatch(input: {
  contract_id: string;
  token_id: string;
  recipients: Array<{ wallet_address: string; amount: string }>;
  total_amount: string;
  tx_hash: string;
}): Promise<{ batch: { id: string; tx_hash: string } }> {
  const response = await fetch(new URL("/payroll/batches", ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse(response, "Could not save confirmed payroll batch");
}

export interface ApiMultisigProposal {
  id: string;
  title: string;
  unsigned_envelope_xdr: string;
  signed_envelope_xdr?: string | null;
  signers: Array<{ wallet_address: string; weight: number }>;
  signatures?: Array<{ wallet_address: string; created_at: string }>;
  threshold: number;
  collected_weight: number;
  status: "collecting" | "ready" | "pending" | "broadcast" | "failed";
  tx_hash?: string | null;
  created_at: string;
  expires_at?: string;
}

export async function fetchMultisigProposals(): Promise<ApiMultisigProposal[]> {
  const response = await fetch(new URL("/multisig/proposals", ORBIT_API_URL), {
    headers: merchantRequestHeaders(),
  });
  const data = await handleResponse<{ proposals: ApiMultisigProposal[] }>(response, "Could not load multisig proposals");
  return data.proposals;
}

export async function createMultisigProposal(title: string, unsigned_envelope_xdr: string): Promise<ApiMultisigProposal> {
  const response = await fetch(new URL("/multisig/proposals", ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({ title, unsigned_envelope_xdr }),
  });
  const data = await handleResponse<{ proposal: ApiMultisigProposal }>(response, "Could not create multisig proposal");
  return data.proposal;
}

export async function submitMultisigSignature(id: string, signed_envelope_xdr: string): Promise<void> {
  const response = await fetch(new URL(`/multisig/${encodeURIComponent(id)}/signatures`, ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({ signed_envelope_xdr }),
  });
  await handleResponse(response, "Could not submit multisig signature");
}

export async function broadcastMultisigProposal(id: string): Promise<{ tx_hash: string; status: string }> {
  const response = await fetch(new URL(`/multisig/${encodeURIComponent(id)}/broadcast`, ORBIT_API_URL), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({}),
  });
  return handleResponse(response, "Could not broadcast multisig proposal");
}

export interface ApiSubscriptionItem {
  id: string;
  plan_id: string;
  customer_wallet_address: string;
  status: string;
  next_billing_date: string;
  created_at: string;
  retry_count?: number;
  dunning_status?: string;
  next_dunning_retry_at?: string;
  last_failure?: { code: string; message: string; occurred_at?: string; transaction_hash?: string };
  metadata?: {
    customer_email?: string;
    /** Raw token units, written by the backend pre-billing monitor (#298). */
    liquidity?: { balance?: string | number; allowance?: string | number; checked_at?: string };
    last_balance_reminder_at?: string;
    [key: string]: unknown;
  };
  plans?: {
    merchant_id?: string;
    name?: string;
    usdc_amount?: number | string;
    interval_seconds?: number | string;
  };
}

export interface GetSubscribersResponse {
  subscribers: ApiSubscriptionItem[];
}

/**
 * Helper to parse JSON or fallback error message
 */
async function handleResponse<T>(res: Response, fallbackError: string): Promise<T> {
  if (!res.ok) {
    if (res.status === 401 && merchantSessionToken && typeof window !== "undefined") {
      merchantSessionToken = "";
      window.sessionStorage.removeItem("orbit_merchant_session");
      if (!window.location.pathname.startsWith("/signin")) {
        window.location.assign("/signin?expired=1");
      }
    }
    let errorMsg = `${fallbackError} (${res.status} ${res.statusText})`;
    try {
      const errorJson = await res.json();
      if (errorJson && typeof errorJson.error === "string") {
        errorMsg = errorJson.error;
      }
    } catch {
      // Fallback
    }
    throw new Error(errorMsg);
  }
  return res.json() as Promise<T>;
}

/**
 * Fetches subscribers for a specific merchant from the Merchant API.
 */
export async function fetchSubscribers(
  merchantId: string,
  signal?: AbortSignal
): Promise<ApiSubscriptionItem[]> {
  const url = new URL("/subscribers", ORBIT_API_URL);
  // The API key determines the merchant; dashboard session IDs are local profiles.
  void merchantId;

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });

  const data = await handleResponse<GetSubscribersResponse>(res, "Failed to fetch subscribers");
  return data.subscribers || [];
}

/**
 * Maps an API subscription record to the frontend's SubscriberRecord.
 */
export function mapApiSubscriberToRecord(
  item: ApiSubscriptionItem
): SubscriberRecord {
  const now = new Date();
  const nextBilling = new Date(item.next_billing_date);
  const isValidNextBilling = !isNaN(nextBilling.getTime());
  const isDue = isValidNextBilling && nextBilling.getTime() <= now.getTime();

  let status: "active" | "pending_pull" | "past_due" | "cancelled" | "paused" = "active";
  if (item.status === "cancelled") {
    status = "cancelled";
  } else if (item.status === "cancelling") {
    // #501: pulls are stopped while the merchant_cancel_vault transaction is pending
    status = "paused";
  } else if (item.status === "past_due") {
    status = "past_due";
  } else if (isDue || item.status === "pending_pull") {
    status = "pending_pull";
  }

  let nextPullDate = "Active";
  if (item.status === "cancelled") {
    nextPullDate = "Cancelled";
  } else if (item.status === "cancelling") {
    nextPullDate = "Closing vault";
  } else if (item.status === "past_due") {
    if (item.next_dunning_retry_at) {
      const retryDate = new Date(item.next_dunning_retry_at);
      const diffMs = retryDate.getTime() - now.getTime();
      const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
      nextPullDate = diffDays <= 0 ? "Retry Due Now" : `Retry in ${diffDays}d`;
    } else {
      nextPullDate = "Past Due";
    }
  } else if (isDue) {
    nextPullDate = "Due Now";
  } else if (isValidNextBilling) {
    const diffMs = nextBilling.getTime() - now.getTime();
    const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    nextPullDate =
      diffDays > 0 ? `In ${diffDays} ${diffDays === 1 ? "day" : "days"}` : "Due Now";
  }

  const createdDate = new Date(item.created_at);
  const joinedDate = !isNaN(createdDate.getTime())
    ? createdDate.toLocaleDateString("en-US", {
        month: "short",
        day: "2-digit",
        year: "numeric",
      })
    : "Recent";

  const amount = fromRawUsdc(item.plans?.usdc_amount);

  return {
    id: item.id,
    walletAddress: item.customer_wallet_address,
    planId: item.plan_id,
    planName: item.plans?.name || "Subscription Plan",
    amount,
    network: "stellar-testnet",
    status,
    nextPullDate,
    totalSettled: amount,
    joinedDate,
    dunningStatus: item.dunning_status,
    retryCount: item.retry_count,
    nextDunningRetryAt: item.next_dunning_retry_at,
    lastFailure: item.last_failure,
    nextBillingAt: isValidNextBilling ? nextBilling.toISOString() : undefined,
    liquidity: mapLiquidity(item.metadata?.liquidity),
    hasContactEmail: Boolean(item.metadata?.customer_email),
    lastBalanceReminderAt: item.metadata?.last_balance_reminder_at,
  };
}

function mapLiquidity(raw: NonNullable<ApiSubscriptionItem["metadata"]>["liquidity"]) {
  if (!raw || raw.balance === undefined || raw.allowance === undefined) return undefined;
  return {
    balance: fromRawUsdc(raw.balance),
    allowance: fromRawUsdc(raw.allowance),
    checkedAt: raw.checked_at,
  };
}

export interface BalanceReminderResult {
  sent: boolean;
  recipient: string;
  sent_at: string;
  next_allowed_at: string;
}

/**
 * Emails the subscriber a link to top up their wallet or renew their allowance
 * (#298). The API enforces a per-subscription cooldown.
 */
export async function sendBalanceReminder(subscriptionId: string): Promise<BalanceReminderResult> {
  const url = new URL(`/subscriptions/${subscriptionId}/balance-reminder`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({}),
  });
  return handleResponse<BalanceReminderResult>(res, "Failed to send balance reminder");
}

/**
 * Fetches the chronological payment and audit timeline for a subscription.
 */
export async function fetchSubscriptionTimeline(
  subscriptionId: string,
  signal?: AbortSignal
): Promise<{ timeline: PaymentTimelineEvent[]; subscription: ApiSubscriptionItem }> {
  const url = new URL(`/subscriptions/${subscriptionId}/timeline`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    headers: merchantRequestHeaders(),
    signal,
  });
  return handleResponse(res, "Failed to fetch subscription timeline");
}

/**
 * Requests a cancellation (#501). Returns 200 with the cancelled subscription when no
 * vault needs closing; otherwise 202 with an unsigned merchant_cancel_vault transaction
 * to sign and send to /cancel/submit. The dashboard uses cancelSubscriptionOnChain
 * from ./merchant-cancellation, which performs every step.
 */
export async function cancelSubscription(
  subscriptionId: string,
  reason?: string
): Promise<{ message: string; subscription?: ApiSubscriptionItem; status?: string; transaction_xdr?: string }> {
  const url = new URL(`/subscriptions/${subscriptionId}/cancel`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({ reason }),
  });
  return handleResponse(res, "Failed to cancel subscription");
}

// Refunds are sent on-chain: use refundSubscriptionOnChain from ./merchant-refund (#487).

/**
 * Generates an instant customer self-service recovery link for past-due vaults.
 */
export async function generateRecoveryLink(
  subscriptionId: string
): Promise<{ recovery_url: string; recovery_token: string; expires_at: string }> {
  const url = new URL(`/subscriptions/${subscriptionId}/recovery-link`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
  });
  return handleResponse(res, "Failed to generate recovery link");
}

/**
 * Webhook Management
 */
export async function fetchWebhooks(
  merchantId: string
): Promise<WebhookEndpoint[]> {
  const url = new URL("/webhooks", ORBIT_API_URL);
  url.searchParams.set("merchant_id", merchantId);
  const res = await fetch(url.toString(), {
    headers: merchantRequestHeaders(),
  });
  const data = await handleResponse<{ webhooks: WebhookEndpoint[] }>(res, "Failed to fetch webhooks");
  return data.webhooks || [];
}

export async function createWebhook(data: {
  merchant_id: string;
  url: string;
  events?: string[];
  signing_secret?: string;
}): Promise<WebhookEndpoint> {
  const url = new URL("/webhooks", ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(data),
  });
  const result = await handleResponse<{ webhook: WebhookEndpoint }>(res, "Failed to create webhook");
  return result.webhook;
}

export async function updateWebhook(
  id: string,
  data: {
    url?: string;
    events?: string[];
    active?: boolean;
    signing_secret?: string;
  }
): Promise<WebhookEndpoint> {
  const url = new URL(`/webhooks/${id}`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "PUT",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(data),
  });
  const result = await handleResponse<{ webhook: WebhookEndpoint }>(res, "Failed to update webhook");
  return result.webhook;
}

export async function deleteWebhook(id: string): Promise<void> {
  const url = new URL(`/webhooks/${id}`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "DELETE",
    headers: merchantRequestHeaders(),
  });
  await handleResponse(res, "Failed to delete webhook");
}

export async function fetchWebhookDeliveries(
  merchantId: string,
  webhookId?: string,
  limit = 50
): Promise<{ deliveries: WebhookDeliveryLog[]; total: number }> {
  const url = new URL("/webhooks/deliveries", ORBIT_API_URL);
  url.searchParams.set("merchant_id", merchantId);
  if (webhookId) url.searchParams.set("webhook_id", webhookId);
  url.searchParams.set("limit", String(limit));

  const res = await fetch(url.toString(), {
    headers: merchantRequestHeaders(),
  });
  return handleResponse(res, "Failed to fetch webhook deliveries");
}

export async function resendWebhookDelivery(
  deliveryId: string
): Promise<{ message: string; delivery: WebhookDeliveryLog }> {
  const url = new URL(`/webhooks/deliveries/${deliveryId}/resend`, ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
  });
  return handleResponse(res, "Failed to resend webhook delivery");
}

export async function sendTestWebhook(data: {
  merchant_id: string;
  webhook_id?: string;
  event_type?: string;
  payload?: Record<string, unknown>;
}): Promise<{ message: string; dispatched_count: number; deliveries: WebhookDeliveryLog[]; payload: Record<string, unknown> }> {
  const url = new URL("/webhooks/test", ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse(res, "Failed to trigger test webhook");
}

/**
 * Persists deployed custom contract ID to merchant's profile in Supabase (#143)
 */
export async function updateMerchantContract(
  contractId: string
): Promise<{ merchant: { id: string; name: string; contract_id: string } }> {
  const url = new URL("/merchant/profile", ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "PATCH",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({ contract_id: contractId }),
  });
  return handleResponse(res, "Failed to save contract to merchant profile");
}

/**
 * Fetches merchant profile including custom contract configuration
 */
export async function fetchMerchantProfile(): Promise<{
  merchant: {
    id: string;
    name: string;
    wallet_address: string;
    contract_id?: string;
    tagline?: string | null;
    support_email?: string | null;
    website_url?: string | null;
    logo_url?: string | null;
    banner_url?: string | null;
    accent_color?: string | null;
    /** Percentage discount offered to cancelling subscribers, e.g. 50. Null means no offer configured. */
    retention_offer_percent?: number | null;
    /** Number of billing cycles the discount applies. Null means no offer configured. */
    retention_offer_cycles?: number | null;
  };
}> {
  const url = new URL("/merchant/profile", ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
  });
  return handleResponse(res, "Failed to fetch merchant profile");
}

/**
 * Saves brand identity, logo, banner and accent color (#350). Empty strings
 * clear a field. The server returns field-level errors in `fields` on 400.
 */
export async function updateMerchantBrandProfile(patch: Record<string, unknown>): Promise<{
  merchant: { id: string; name: string };
}> {
  const url = new URL("/merchant/profile", ORBIT_API_URL);
  const res = await fetch(url.toString(), {
    method: "PATCH",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(patch),
  });
  return handleResponse(res, "Failed to save brand profile");
}

/**
 * Applies a retention discount to a subscription on behalf of a subscriber
 * who accepted the merchant's configured offer during the cancellation flow (#510).
 * Returns the applied discount details on success.
 */
export async function applyRetentionCoupon(params: {
  subscriptionId: string;
  customerWalletAddress: string;
  churnReason?: string;
  churnComment?: string | null;
}): Promise<{
  applied: boolean;
  coupon_id: string;
  discount_percent: number;
  cycles: number;
  discounted_amount: number;
  currency: string;
  expires_at: string;
  requires_vault_reauthorization: boolean;
}> {
  const url = new URL(
    `/subscriptions/${params.subscriptionId}/apply-retention-coupon`,
    ORBIT_API_URL
  );
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customer_wallet_address: params.customerWalletAddress,
      churn_reason: params.churnReason,
      churn_comment: params.churnComment ?? null,
    }),
  });
  return handleResponse(res, "Failed to apply retention discount");
}


// ---------------------------------------------------------------------------
// Organizations and team members (apps/backend/organizations.js)
// ---------------------------------------------------------------------------

export interface ApiOrganization {
  id: string;
  merchant_id: string;
  name: string;
  slug: string;
  created_at: string;
}

export type { ApiOrganizationMember } from "@/lib/team-roles";
/** Error carrying the HTTP status, so callers can tell a 403 from an outage. */
export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiRequestError";
  }
}

async function organizationRequest<T>(
  path: string,
  init: RequestInit,
  fallbackError: string
): Promise<T> {
  const res = await fetch(new URL(path, ORBIT_API_URL).toString(), {
    ...init,
    headers: merchantRequestHeaders(),
  });
  if (!res.ok) {
    let message = `${fallbackError} (${res.status} ${res.statusText})`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      // keep the fallback message
    }
    throw new ApiRequestError(message, res.status);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export async function fetchOrganizations(signal?: AbortSignal): Promise<ApiOrganization[]> {
  const data = await organizationRequest<{ organizations?: ApiOrganization[] }>(
    "/organizations",
    { method: "GET", signal },
    "Failed to load organizations"
  );
  return data.organizations || [];
}

export async function createOrganization(input: { name: string; slug: string }): Promise<ApiOrganization> {
  const data = await organizationRequest<{ organization: ApiOrganization }>(
    "/organizations",
    { method: "POST", body: JSON.stringify(input) },
    "Failed to create organization"
  );
  return data.organization;
}

export async function fetchOrganizationMembers(
  organizationId: string,
  signal?: AbortSignal
): Promise<ApiOrganizationMember[]> {
  const data = await organizationRequest<{ members?: ApiOrganizationMember[] }>(
    `/organizations/${encodeURIComponent(organizationId)}/members`,
    { method: "GET", signal },
    "Failed to load team members"
  );
  return data.members || [];
}

export async function addOrganizationMember(
  organizationId: string,
  input: { wallet_address: string; role: string }
): Promise<ApiOrganizationMember> {
  const data = await organizationRequest<{ member: ApiOrganizationMember }>(
    `/organizations/${encodeURIComponent(organizationId)}/members`,
    { method: "POST", body: JSON.stringify(input) },
    "Failed to invite member"
  );
  return data.member;
}

export async function updateOrganizationMemberRole(
  organizationId: string,
  walletAddress: string,
  role: string
): Promise<ApiOrganizationMember> {
  const data = await organizationRequest<{ member: ApiOrganizationMember }>(
    `/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(walletAddress)}`,
    { method: "PATCH", body: JSON.stringify({ role }) },
    "Failed to change role"
  );
  return data.member;
}

export async function removeOrganizationMember(organizationId: string, walletAddress: string): Promise<void> {
  await organizationRequest<void>(
    `/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(walletAddress)}`,
    { method: "DELETE" },
    "Failed to remove member"
  );
}

// ---------------------------------------------------------------------------
// Payment links (apps/backend/payment-links.js)
// ---------------------------------------------------------------------------

export type { ApiPaymentLink, ApiPaymentLinkPlan } from "@/lib/payment-links";

export interface CreatePaymentLinkInput {
  plan_id: string;
  title: string;
  headline: string | null;
  logo_url: string | null;
  terms_url: string | null;
  cta_text: string;
  accent_color: string;
  redirect_url: string | null;
  collect_email: boolean;
  collect_discord: boolean;
}

export async function fetchPaymentLinks(signal?: AbortSignal): Promise<ApiPaymentLink[]> {
  const res = await fetch(new URL("/payment-links", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ links?: ApiPaymentLink[] }>(res, "Failed to load payment links");
  return data.links || [];
}

export async function fetchPaymentLinkPlans(signal?: AbortSignal): Promise<ApiPaymentLinkPlan[]> {
  const res = await fetch(new URL("/payment-links/plans", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ plans?: ApiPaymentLinkPlan[] }>(
    res,
    "Unable to load merchant plans. Connect a valid merchant API key."
  );
  return data.plans || [];
}

export async function createPaymentLink(input: CreatePaymentLinkInput): Promise<ApiPaymentLink> {
  const res = await fetch(new URL("/payment-links", ORBIT_API_URL).toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(input),
  });
  const data = await handleResponse<{ link: ApiPaymentLink }>(res, "Unable to save payment link");
  return data.link;
}

// ---------------------------------------------------------------------------
// Plans (#401)
// ---------------------------------------------------------------------------

export interface ApiPlan {
  id: string;
  merchant_id: string;
  name: string;
  currency?: string;
  usdc_amount?: number | string;
  price_amount?: number | string;
  interval_seconds: number | string;
  created_at: string;
  deprecated_for_migration?: boolean;
  migration_sunset_at?: string;
  migration_target_plan_id?: string;
}

export interface CreatePlanInput {
  name: string;
  currency: "USDC" | "EURC";
  usdc_amount: number;
  interval_seconds: number;
}

export function mapApiPlanToSubscriptionPlan(item: ApiPlan): SubscriptionPlan {
  const rawAmount = Number(item.price_amount ?? item.usdc_amount ?? 0);
  const amount =
    item.price_amount != null
      ? rawAmount
      : Number.isFinite(rawAmount)
        ? rawAmount / 10_000_000
        : 0;
  const intervalSeconds = Number(item.interval_seconds || 2592000);
  return {
    id: item.id,
    name: item.name,
    amount,
    currency: item.currency === "EURC" ? "EURC" : "USDC",
    intervalDays: Math.max(1, Math.round(intervalSeconds / 86400)),
    network: "stellar-testnet",
    activeSubscribers: 0,
    status: item.deprecated_for_migration ? "deprecated" : "active",
    sunsetDate: item.migration_sunset_at,
    migratedToPlanId: item.migration_target_plan_id,
    createdAt: item.created_at || new Date().toISOString(),
  };
}

export async function fetchPlans(signal?: AbortSignal): Promise<SubscriptionPlan[]> {
  const res = await fetch(new URL("/plans", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ plans?: ApiPlan[] }>(res, "Failed to load plans");
  return (data.plans || []).map(mapApiPlanToSubscriptionPlan);
}

export async function createPlan(input: CreatePlanInput): Promise<SubscriptionPlan> {
  const res = await fetch(new URL("/plans", ORBIT_API_URL).toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(input),
  });
  const data = await handleResponse<{ plan: ApiPlan }>(res, "Failed to create plan");
  return mapApiPlanToSubscriptionPlan(data.plan);
}

// ---------------------------------------------------------------------------
// Churn survey responses (#402)
// ---------------------------------------------------------------------------

export interface ApiChurnSurveyResponse {
  id: string;
  merchant_id: string;
  subscriber_wallet: string;
  plan_id: string | null;
  reason: string;
  comment: string | null;
  retention_accepted: boolean;
  created_at: string;
}

export interface SubmitChurnSurveyInput {
  merchant_id: string;
  subscriber_wallet: string;
  plan_id?: string | null;
  reason: string;
  comment?: string | null;
  retention_accepted?: boolean;
}

export async function submitChurnSurvey(input: SubmitChurnSurveyInput, provider: WalletProvider = "freighter"): Promise<ApiChurnSurveyResponse> {
  const challengeResponse = await fetch(new URL("/api/churn-survey/challenge", ORBIT_API_URL), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ merchant_id: input.merchant_id, subscriber_wallet: input.subscriber_wallet, plan_id: input.plan_id }),
  });
  const challenge = await handleResponse<{ challenge_id: string; transaction: string; network_passphrase: string }>(challengeResponse, "Could not start wallet verification");
  if (challenge.network_passphrase !== STELLAR_NETWORK_PASSPHRASE) throw new Error("Unexpected wallet verification network");
  const tx = TransactionBuilder.fromXDR(challenge.transaction, challenge.network_passphrase);
  if (tx instanceof FeeBumpTransaction || tx.source !== input.subscriber_wallet || tx.sequence !== "0" || tx.operations.length !== 1 || tx.operations[0].type !== "manageData" || tx.operations[0].name !== `orbit subscribe churn:${input.merchant_id.toLowerCase()}`) throw new Error("Unexpected wallet verification request");
  const signed_transaction = await getWalletAdapter(provider).signTransaction(challenge.transaction, { address: input.subscriber_wallet, networkPassphrase: challenge.network_passphrase });
  const res = await fetch(new URL("/churn-surveys", ORBIT_API_URL).toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, wallet_proof: { challenge_id: challenge.challenge_id, signed_transaction } }),
  });
  const data = await handleResponse<{ response: ApiChurnSurveyResponse }>(
    res,
    "Failed to submit churn survey"
  );
  return data.response;
}

export async function fetchChurnSurveys(signal?: AbortSignal): Promise<ApiChurnSurveyResponse[]> {
  const res = await fetch(new URL("/churn-surveys", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ responses?: ApiChurnSurveyResponse[] }>(
    res,
    "Failed to load churn surveys"
  );
  return data.responses || [];
}

// ---------------------------------------------------------------------------
// Payroll contacts (#403)
// ---------------------------------------------------------------------------

export interface ApiPayrollContact {
  id: string;
  merchant_id: string;
  name: string;
  role: string;
  wallet_address: string;
  amount: number | string;
  created_at: string;
}

export async function fetchPayrollContacts(signal?: AbortSignal): Promise<ApiPayrollContact[]> {
  const res = await fetch(new URL("/payroll/contacts", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ contacts?: ApiPayrollContact[] }>(
    res,
    "Failed to load payroll contacts"
  );
  return data.contacts || [];
}

export async function savePayrollContact(input: {
  name: string;
  role: string;
  wallet_address: string;
  amount: number;
}): Promise<ApiPayrollContact> {
  const res = await fetch(new URL("/payroll/contacts", ORBIT_API_URL).toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(input),
  });
  const data = await handleResponse<{ contact: ApiPayrollContact }>(
    res,
    "Failed to save payroll contact"
  );
  return data.contact;
}

export async function deletePayrollContact(id: string): Promise<void> {
  const res = await fetch(new URL(`/payroll/contacts/${encodeURIComponent(id)}`, ORBIT_API_URL).toString(), {
    method: "DELETE",
    headers: merchantRequestHeaders(),
  });
  await handleResponse<{ deleted?: boolean }>(res, "Failed to delete payroll contact");
}

// --- Custom Checkout Domains (#407) ---

export interface ApiMerchantDomain {
  id: string;
  merchant_id: string;
  domain: string;
  verification_status: CustomDomain["sslState"];
  certificate_status?: "active" | "pending" | "error";
  verification_token: string;
  cname_target?: string;
  vanity_slugs?: CustomDomain["vanitySlugs"];
  last_checked_at?: string | null;
  last_error?: string | null;
  created_at: string;
}

export function mapApiDomain(row: ApiMerchantDomain): CustomDomain {
  return {
    id: row.id,
    hostname: row.domain,
    cnameTarget: row.cname_target || "cname.orbit.app",
    txtName: `_orbit-verify.${row.domain}`,
    txtValue: `orbit-verify=${row.verification_token}`,
    verificationToken: row.verification_token,
    sslState: row.verification_status || "pending_dns",
    verificationChecks: row.verification_status === "active" ? 3 : 0,
    vanitySlugs: Array.isArray(row.vanity_slugs) ? row.vanity_slugs : [],
    createdAt: row.created_at,
    lastCheckedAt: row.last_checked_at || row.created_at,
    error: row.last_error || undefined,
  };
}

export async function fetchMerchantDomains(signal?: AbortSignal): Promise<CustomDomain[]> {
  const res = await fetch(new URL("/domains", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ domains?: ApiMerchantDomain[] }>(
    res,
    "Failed to load domains"
  );
  return (data.domains || []).map(mapApiDomain);
}

export async function createMerchantDomain(domain: string): Promise<CustomDomain> {
  const res = await fetch(new URL("/domains", ORBIT_API_URL).toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify({ domain }),
  });
  const data = await handleResponse<{ domain: ApiMerchantDomain }>(
    res,
    "Failed to add domain"
  );
  return mapApiDomain(data.domain);
}

export async function verifyMerchantDomain(id: string): Promise<CustomDomain> {
  const res = await fetch(new URL(`/domains/${encodeURIComponent(id)}/verify`, ORBIT_API_URL).toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
  });
  const data = await handleResponse<{ domain: ApiMerchantDomain }>(res, "Failed to verify domain");
  return mapApiDomain(data.domain);
}

export async function addMerchantDomainSlug(
  domainId: string,
  input: { slug: string; plan_id: string }
): Promise<{ slug: CustomDomain["vanitySlugs"][number]; domain: CustomDomain }> {
  const res = await fetch(new URL(`/domains/${encodeURIComponent(domainId)}/slugs`, ORBIT_API_URL).toString(), {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(input),
  });
  const data = await handleResponse<{ slug: CustomDomain["vanitySlugs"][number]; domain: ApiMerchantDomain }>(res, "Failed to add payment slug");
  return { slug: data.slug, domain: mapApiDomain(data.domain) };
}

export async function deleteMerchantDomainSlug(domainId: string, slugId: string): Promise<void> {
  const res = await fetch(new URL(`/domains/${encodeURIComponent(domainId)}/slugs/${encodeURIComponent(slugId)}`, ORBIT_API_URL).toString(), {
    method: "DELETE",
    headers: merchantRequestHeaders(),
  });
  await handleResponse(res, "Failed to remove payment slug");
}

export async function deleteMerchantDomain(id: string): Promise<void> {
  const res = await fetch(new URL(`/domains/${encodeURIComponent(id)}`, ORBIT_API_URL).toString(), {
    method: "DELETE",
    headers: merchantRequestHeaders(),
  });
  await handleResponse<{ deleted?: boolean }>(res, "Failed to delete domain");
}

// --- Gift Passes (#408) ---

export interface ApiGiftPass {
  id: string;
  merchant_id?: string;
  code?: string;
  batch_id?: string;
  expires_at: string;
  plan_id: string;
  plan_name: string;
  months: number;
  amount: number | string;
  claim_url?: string;
  state: GiftPass["state"];
  claimed_at?: string | null;
  claimed_by?: string | null;
  created_at: string;
}

export function mapApiGiftPass(row: ApiGiftPass): GiftPass {
  const months = Number(row.months) || 1;
  const amount = Number(row.amount) || 0;
  return {
    id: row.id,
    code: row.code || "",
    batchId: row.batch_id,
    planId: row.plan_id,
    planName: row.plan_name,
    months,
    monthlyAmount: Math.round((amount / months) * 100) / 100,
    amount,
    claimUrl: row.claim_url ? new URL(row.claim_url, typeof window === "undefined" ? "https://useorbit.xyz" : window.location.origin).toString() : "",
    state: row.state,
    claimedAt: row.claimed_at || undefined,
    claimedBy: row.claimed_by || undefined,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export async function fetchGiftPasses(signal?: AbortSignal): Promise<GiftPass[]> {
  const res = await fetch(new URL("/gift-passes", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ passes?: ApiGiftPass[] }>(
    res,
    "Failed to load gift passes"
  );
  return (data.passes || []).map(mapApiGiftPass);
}

export interface GiftBatch {
  id: string; created_by_wallet: string; token_contract_id: string; destination_wallet: string;
  amount_units: string; total_amount: string; payment_memo: string;
}
export async function liveRequest<T>(path: string, body?: unknown, signal?: AbortSignal, merchant = true): Promise<T> {
  const response = await fetch(new URL(path, ORBIT_API_URL).toString(), {
    method: body === undefined ? "GET" : "POST", signal,
    headers: merchant ? merchantRequestHeaders() : { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return handleResponse<T>(response, "The request could not be completed");
}
export async function createGiftBatch(plan_id: string, months: number, quantity: number): Promise<GiftBatch> {
  const body = await liveRequest<{ batch: GiftBatch }>("/gift-passes/create", { plan_id, months, quantity });
  return body.batch;
}
export async function confirmGiftPayment(batch_id: string, tx_hash: string): Promise<GiftPass[]> {
  const body = await liveRequest<{ passes: ApiGiftPass[] }>("/gift-passes/confirm-payment", { batch_id, tx_hash });
  return body.passes.map(mapApiGiftPass);
}
export async function fetchMigrationCampaigns(signal?: AbortSignal): Promise<import("../components/dashboard/dashboard-types").PlanMigrationCampaign[]> {
  const body = await liveRequest<{ campaigns: import("../components/dashboard/dashboard-types").PlanMigrationCampaign[] }>("/plan-migrations", undefined, signal);
  return body.campaigns;
}
export async function persistMigrationCampaign(input: { legacy_plan_id: string; target_plan_id: string; sunset_at: string; discount_percent: number }) {
  return liveRequest<{ campaign: import("../components/dashboard/dashboard-types").PlanMigrationCampaign }>("/plan-migrations", input);
}

export async function deleteGiftPass(id: string): Promise<void> {
  const res = await fetch(new URL(`/gift-passes/${encodeURIComponent(id)}`, ORBIT_API_URL).toString(), {
    method: "DELETE",
    headers: merchantRequestHeaders(),
  });
  await handleResponse<{ deleted?: boolean }>(res, "Failed to delete gift pass");
}

// --- Tax Compliance (#408) ---

export async function fetchTaxProfileApi(signal?: AbortSignal): Promise<MerchantTaxProfile | null> {
  const res = await fetch(new URL("/compliance/tax-profile", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ profile: MerchantTaxProfile | null }>(
    res,
    "Failed to load tax profile"
  );
  return data.profile;
}

export async function saveTaxProfileApi(profile: MerchantTaxProfile): Promise<MerchantTaxProfile> {
  const res = await fetch(new URL("/compliance/tax-profile", ORBIT_API_URL).toString(), {
    method: "PUT",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(profile),
  });
  const data = await handleResponse<{ profile: MerchantTaxProfile }>(
    res,
    "Failed to save tax profile"
  );
  return data.profile;
}

export async function fetchContractorTaxRecordsApi(
  signal?: AbortSignal
): Promise<ContractorTaxRecord[]> {
  const res = await fetch(new URL("/compliance/contractors", ORBIT_API_URL).toString(), {
    method: "GET",
    headers: merchantRequestHeaders(),
    signal,
  });
  const data = await handleResponse<{ contractors?: ContractorTaxRecord[] }>(
    res,
    "Failed to load contractor tax records"
  );
  return data.contractors || [];
}

export async function saveContractorTaxRecordApi(
  record: ContractorTaxRecord
): Promise<ContractorTaxRecord> {
  const res = await fetch(new URL("/compliance/contractors", ORBIT_API_URL).toString(), {
    method: "PUT",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(record),
  });
  const data = await handleResponse<{ contractor: ContractorTaxRecord }>(
    res,
    "Failed to save contractor tax record"
  );
  return data.contractor;
}
