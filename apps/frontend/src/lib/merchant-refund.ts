import { signTransaction } from "@stellar/freighter-api";
import { connectFreighter } from "./freighter";
import { ORBIT_API_URL, merchantRequestHeaders } from "./api";

/**
 * Sends a refund to a subscriber on-chain (#487).
 *
 * 1. POST /subscriptions/:id/refund reserves the amount against the latest
 *    payment and returns an unsigned transaction: a token `approve` when the
 *    merchant's allowance to the Orbit contract is too small, otherwise
 *    `refund_subscriber`.
 * 2. Each transaction is signed in Freighter and sent to /refunds/:id/submit.
 *    The API answers an approval with the refund transaction, and a refund
 *    with its on-chain confirmation.
 * 3. A declined signature calls /refunds/:id/cancel, which releases the amount.
 *
 * Amounts in the API are raw token units: 1 USDC = 10,000,000 units.
 */
export const USDC_DECIMALS = 7;

export type RefundResult =
  | { state: "confirmed"; txHash: string; amountUnits: string }
  | { state: "pending"; txHash: string; amountUnits: string };

type RefundRecord = { id: string; status: string; amount_units: string; tx_hash: string | null };

type Prepared = {
  refund: RefundRecord;
  step?: "approve" | "refund";
  transaction_xdr?: string;
  network_passphrase?: string;
  merchant_address?: string;
  submit_url?: string;
  cancel_url?: string;
};

/** Converts a decimal USDC amount ("12.5") to raw token units ("125000000"). */
export function usdcToUnits(value: string): string {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new Error("Enter the refund as a positive USDC amount.");
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > USDC_DECIMALS) throw new Error(`USDC has at most ${USDC_DECIMALS} decimal places.`);
  const units = (BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(fraction.padEnd(USDC_DECIMALS, "0") || "0")).toString();
  if (units === "0") throw new Error("The refund must be more than 0 USDC.");
  return units;
}

/** Formats raw token units as a USDC amount. */
export function unitsToUsdc(units: string): number {
  return Number(BigInt(units)) / 10 ** USDC_DECIMALS;
}

async function post<T>(path: string, body: object = {}): Promise<{ status: number; data: T }> {
  const response = await fetch(`${ORBIT_API_URL}${path}`, {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error || "The refund request failed.");
  return { status: response.status, data: data as T };
}

export async function refundSubscriptionOnChain(
  subscriptionId: string,
  amountUsdc: string,
  reason: string,
  onStatus: (message: string) => void = () => {},
): Promise<RefundResult> {
  onStatus("Preparing the refund…");
  let { data: prepared } = await post<Prepared>(
    `/subscriptions/${encodeURIComponent(subscriptionId)}/refund`,
    { amount: usdcToUnits(amountUsdc), reason },
  );
  const { refund } = prepared;
  const submitUrl = prepared.submit_url || `/refunds/${refund.id}/submit`;
  const cancelUrl = prepared.cancel_url || `/refunds/${refund.id}/cancel`;

  const cancel = async (message: string): Promise<never> => {
    await post(cancelUrl).catch(() => undefined);
    throw new Error(`${message} No refund was sent.`);
  };

  onStatus("Connecting to Freighter…");
  const wallet = await connectFreighter();
  if (!wallet.ok) return cancel(wallet.error);
  if (wallet.address !== prepared.merchant_address) {
    return cancel("Connect the merchant’s registered settlement wallet in Freighter.");
  }

  // At most two signatures: the allowance, then the refund itself
  for (let attempt = 0; attempt < 2 && prepared.transaction_xdr; attempt += 1) {
    onStatus(prepared.step === "approve"
      ? "Approve the refund amount for the Orbit contract in Freighter…"
      : "Sign the refund in Freighter…");
    let signedXdr: string | undefined;
    try {
      const signed = await signTransaction(prepared.transaction_xdr, {
        address: prepared.merchant_address,
        networkPassphrase: prepared.network_passphrase,
      });
      signedXdr = signed.signedTxXdr || undefined;
      if (!signedXdr) return cancel(signed.error?.message || "The wallet signature was declined.");
    } catch (error) {
      return cancel(error instanceof Error ? error.message : "The wallet signature was declined.");
    }

    onStatus(prepared.step === "approve" ? "Confirming the approval on-chain…" : "Sending the refund on-chain…");
    const submitted = await post<Prepared>(submitUrl, { signed_xdr: signedXdr });
    if (submitted.data.step === "refund" && submitted.data.transaction_xdr) {
      prepared = { ...prepared, ...submitted.data };
      continue;
    }
    const record = submitted.data.refund;
    if (record?.status === "confirmed") {
      return { state: "confirmed", txHash: record.tx_hash || "", amountUnits: record.amount_units };
    }
    return { state: "pending", txHash: record?.tx_hash || "", amountUnits: record?.amount_units || refund.amount_units };
  }
  throw new Error("The refund could not be completed. Check its status before trying again.");
}
