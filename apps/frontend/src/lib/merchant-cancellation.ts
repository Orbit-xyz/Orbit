import { signTransaction } from "@stellar/freighter-api";
import { connectFreighter } from "./freighter";
import { ORBIT_API_URL, merchantRequestHeaders } from "./api";

/**
 * Cancels a subscription and closes the customer's vault on-chain (#501).
 *
 * 1. POST /subscriptions/:id/cancel returns an unsigned merchant_cancel_vault
 *    transaction (202) and stops pulls, or cancels at once (200) when no vault
 *    needs closing.
 * 2. The merchant signs it in Freighter and it is sent to /cancel/submit; the
 *    subscription is cancelled once the vault is confirmed closed.
 * 3. A declined signature calls /cancel/abort, which leaves the subscription unchanged.
 */
export type CancellationResult =
  | { state: "cancelled"; vaultClosed: boolean; txHash?: string }
  | { state: "pending"; txHash: string };

type Prepared = {
  status: string;
  transaction_xdr?: string;
  network_passphrase?: string;
  merchant_address?: string;
  vault_closed?: boolean;
};

async function post<T>(path: string, body: object = {}): Promise<{ status: number; data: T }> {
  const response = await fetch(`${ORBIT_API_URL}${path}`, {
    method: "POST",
    headers: merchantRequestHeaders(),
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error || "The cancellation request failed.");
  return { status: response.status, data: data as T };
}

export async function cancelSubscriptionOnChain(
  subscriptionId: string,
  reason: string,
  onStatus: (message: string) => void = () => {},
): Promise<CancellationResult> {
  const base = `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`;
  onStatus("Preparing the vault cancellation…");
  const { status, data: prepared } = await post<Prepared>(base, { reason });
  if (status === 200 || !prepared.transaction_xdr) {
    return { state: "cancelled", vaultClosed: prepared.vault_closed !== false };
  }

  const abort = async (message: string): Promise<never> => {
    await post(`${base}/abort`).catch(() => undefined);
    throw new Error(`${message} The subscription was left unchanged.`);
  };

  onStatus("Connecting to Freighter…");
  const wallet = await connectFreighter();
  if (!wallet.ok) return abort(wallet.error);
  if (wallet.address !== prepared.merchant_address) {
    return abort("Connect the merchant’s registered settlement wallet in Freighter.");
  }

  onStatus("Approve the vault cancellation in Freighter…");
  let signedXdr: string | undefined;
  try {
    const signed = await signTransaction(prepared.transaction_xdr, {
      address: prepared.merchant_address,
      networkPassphrase: prepared.network_passphrase,
    });
    signedXdr = signed.signedTxXdr || undefined;
    if (!signedXdr) return abort(signed.error?.message || "The wallet signature was declined.");
  } catch (error) {
    return abort(error instanceof Error ? error.message : "The wallet signature was declined.");
  }

  onStatus("Closing the vault on-chain…");
  const submitted = await post<{ tx_hash?: string; subscription?: { cancellation_tx_hash?: string } }>(
    `${base}/submit`, { signed_xdr: signedXdr });
  if (submitted.status === 202) return { state: "pending", txHash: submitted.data.tx_hash || "" };
  return { state: "cancelled", vaultClosed: true, txHash: submitted.data.subscription?.cancellation_tx_hash };
}
