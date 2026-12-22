"use client";
// Approval page for a scheduled price change (#500). The customer sees the old and
// new price and the date, then signs a new allowance and update_vault_terms. The
// request counts as approved only once the backend sees the new amount in get_vault.
import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { ORBIT_API_URL } from "@/lib/api";
import { getWalletAdapter, type WalletProvider } from "@/lib/wallet-adapters";
import { checkPriceChangeTransactions, formatUsdcUnits, type PreparedTransaction, type PriceChangeRequest } from "@/lib/price-change";

const RPC_URL = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";

const formatDate = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "long" }) : "—");

async function submitAndWait(server: rpc.Server, signedXdr: string, networkPassphrase: string): Promise<string> {
  const sent = await server.sendTransaction(TransactionBuilder.fromXDR(signedXdr, networkPassphrase));
  if (sent.status === "ERROR") throw new Error("The network rejected the transaction.");
  for (let i = 0; i < 30; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const tx = await server.getTransaction(sent.hash);
    if (tx.status === "SUCCESS") return sent.hash;
    if (tx.status === "FAILED") throw new Error("The transaction failed on-chain. Your price has not changed.");
  }
  // Not a failure: it may still land. The backend checks the vault itself.
  return sent.hash;
}

export default function PriceChangePage() {
  const { token } = useParams<{ token: string }>();
  const [request, setRequest] = useState<PriceChangeRequest | null>(null);
  const [provider, setProvider] = useState<WalletProvider>("freighter");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    const response = await fetch(`${ORBIT_API_URL}/price-reauthorizations/${encodeURIComponent(token)}`);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "This price change request was not found.");
    setRequest(body as PriceChangeRequest);
  }, [token]);

  useEffect(() => { load().catch((e) => setError(e instanceof Error ? e.message : "Could not load the request.")); }, [load]);

  async function confirm(txHash?: string) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await fetch(`${ORBIT_API_URL}/price-reauthorizations/${encodeURIComponent(token)}/authorize`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(txHash ? { tx_hash: txHash } : {}),
      });
      const body = await response.json().catch(() => ({}));
      if (response.status === 200) return;
      if (response.status !== 202) throw new Error(body.error || "The approval could not be confirmed.");
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    throw new Error("Your transaction was sent but is not confirmed yet. Reload this page in a minute.");
  }

  async function approve() {
    if (!request) return;
    setBusy("approve"); setError(""); setNotice("");
    try {
      const adapter = getWalletAdapter(provider);
      const address = await adapter.connect();
      if (address !== request.customer_wallet_address) {
        throw new Error(`Connect the wallet that pays for this subscription (${request.customer_wallet_address?.slice(0, 8)}…).`);
      }
      const response = await fetch(`${ORBIT_API_URL}/price-reauthorizations/${encodeURIComponent(token)}/prepare`, { method: "POST" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Could not prepare the approval.");
      const transactions: PreparedTransaction[] = body.transactions || [];
      if (transactions.length) {
        // Never sign anything that differs from what this page shows
        checkPriceChangeTransactions(transactions, {
          wallet: address, merchant: request.merchant.wallet_address || "", newAmount: request.new_usdc_amount || "", networkPassphrase: body.network_passphrase,
        });
        const server = new rpc.Server(RPC_URL);
        let termsHash = "";
        for (const transaction of transactions) {
          setNotice(transaction.purpose === "allowance" ? "Sign the new spending allowance in your wallet (1 of 2)…" : "Sign the new subscription terms in your wallet (2 of 2)…");
          const signed = await adapter.signTransaction(transaction.transaction_xdr, { address, networkPassphrase: body.network_passphrase });
          const hash = await submitAndWait(server, signed, body.network_passphrase);
          if (transaction.purpose === "vault_terms") termsHash = hash;
        }
        setNotice("Confirming on-chain…");
        await confirm(termsHash);
      }
      setNotice("");
      await load();
    } catch (e) {
      setNotice("");
      setError(e instanceof Error ? e.message : "The approval failed. Your price has not changed.");
    } finally {
      setBusy("");
    }
  }

  const fallback = request?.non_response_action === "cancel"
    ? "If you do not approve it, your subscription ends after the change takes effect."
    : "If you do not approve it, you keep paying your current price.";

  return (
    <main className="min-h-screen bg-neutral-50 px-4 py-10 text-black">
      <div className="mx-auto max-w-lg space-y-6 rounded-2xl border bg-white p-6">
        <header>
          <p className="text-xs font-semibold uppercase tracking-widest text-neutral-500">Price change</p>
          <h1 className="text-2xl font-bold">{request?.plan.name || "Your subscription"}</h1>
          {request?.merchant.name && <p className="text-sm text-neutral-500">from {request.merchant.name}</p>}
        </header>

        {request && (
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <dt className="text-neutral-500">Current price</dt><dd className="text-right">{formatUsdcUnits(request.current_usdc_amount)}</dd>
            <dt className="text-neutral-500">New price</dt><dd className="text-right font-semibold">{formatUsdcUnits(request.new_usdc_amount)}</dd>
            <dt className="text-neutral-500">From</dt><dd className="text-right">{formatDate(request.effective_date)}</dd>
            {request.status === "pending" && <><dt className="text-neutral-500">Answer by</dt><dd className="text-right">{formatDate(request.expires_at)}</dd></>}
          </dl>
        )}

        {request?.status === "pending" && (
          <section className="space-y-3">
            <p className="text-sm text-neutral-700">The new price applies to you only after you approve it with your wallet. {fallback}</p>
            {request.signing && !request.signing.open ? (
              <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                {request.signing.reason === "vault_missing"
                  ? "No active vault was found for this subscription."
                  : `You can approve after your next payment at the current price${request.signing.next_payment_due_at ? ` (due ${formatDate(request.signing.next_payment_due_at)})` : ""}, and by ${formatDate(request.signing.opens_by)} at the latest. Approving earlier would charge the new price before the date.`}
              </p>
            ) : (
              <div className="flex gap-2">
                <select aria-label="Wallet" className="rounded-lg border px-3" value={provider} onChange={(e) => setProvider(e.target.value as WalletProvider)}>
                  <option value="freighter">Freighter</option><option value="albedo">Albedo</option><option value="xbull">xBull</option>
                </select>
                <button disabled={!!busy} onClick={approve} className="flex-1 rounded-lg bg-black px-4 py-2 text-sm text-white disabled:opacity-50">
                  {busy ? "Waiting for your wallet…" : `Approve ${formatUsdcUnits(request.new_usdc_amount)}`}
                </button>
              </div>
            )}
            <p className="text-xs text-neutral-500">You sign two transactions: a spending allowance for the new amount, and the new terms of your vault.</p>
          </section>
        )}

        {request?.status === "authorized" && <p role="status" className="rounded-lg bg-green-50 p-3 text-sm text-green-900">You approved the new price. It is now part of your subscription.</p>}
        {request?.status === "expired" && <p role="status" className="rounded-lg bg-neutral-100 p-3 text-sm">This request has expired. {request.resolution === "cancelled" ? "The subscription is being ended." : "You keep your current price."}</p>}
        {request?.status === "withdrawn" && <p role="status" className="rounded-lg bg-neutral-100 p-3 text-sm">The merchant withdrew this price change. Nothing changes for you.</p>}
        {request?.status === "subscription_closed" && <p role="status" className="rounded-lg bg-neutral-100 p-3 text-sm">This subscription is no longer active.</p>}

        {notice && <p role="status" className="text-sm text-neutral-700">{notice}</p>}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      </div>
    </main>
  );
}
