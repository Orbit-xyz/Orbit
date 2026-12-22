"use client";
import { useState } from "react";
import { useParams } from "next/navigation";
import { liveRequest } from "@/lib/api";
import { getWalletAdapter, type WalletProvider } from "@/lib/wallet-adapters";
import { signWalletChallenge } from "@/lib/live-consent";

export default function ClaimPassPage() {
  const { code } = useParams<{ code: string }>();
  const [provider, setProvider] = useState<WalletProvider>("freighter");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [claimed, setClaimed] = useState<{ months: number; plan_name: string; next_billing_date?: string } | null>(null);
  async function claim() {
    setBusy(true); setError("");
    try {
      const adapter = getWalletAdapter(provider);
      const wallet_address = await adapter.connect();
      const challenge = await liveRequest<{ challenge_id: string; transaction: string; network_passphrase: string }>(
        "/gift-passes/challenge", { code, wallet_address }, undefined, false);
      const signed_transaction = await signWalletChallenge(adapter, wallet_address, challenge);
      const result = await liveRequest<{ pass: { months: number; plan_name: string }; entitlement?: { prepaid_until?: string | null } }>("/gift-passes/claim", {
        code, wallet_address, wallet_proof: { challenge_id: challenge.challenge_id, signed_transaction },
      }, undefined, false);
      setClaimed({ ...result.pass, next_billing_date: result.entitlement?.prepaid_until || undefined });
    } catch (e) { setError(e instanceof Error ? e.message : "The pass could not be claimed."); }
    finally { setBusy(false); }
  }
  return <main className="mx-auto max-w-lg p-8 space-y-5">
    <h1 className="text-2xl font-bold">Claim your pre-paid pass</h1>
    {claimed ? <p role="status">Your wallet received {claimed.months} prepaid months of {claimed.plan_name}. Billing is deferred until {claimed.next_billing_date ? new Date(claimed.next_billing_date).toLocaleDateString() : "the prepaid period ends"}.</p> : <>
      <p>Connect your wallet and sign a one-time ownership challenge. This signature does not submit a payment or grant a spending allowance.</p>
      <select aria-label="Wallet" value={provider} onChange={(e) => setProvider(e.target.value as WalletProvider)}>
        <option value="freighter">Freighter</option><option value="albedo">Albedo</option><option value="xbull">xBull</option>
      </select>
      <button className="button button-primary" disabled={busy || !/^ORB-[a-f0-9]{48}$/.test(code || "")} onClick={claim}>{busy ? "Waiting for your wallet…" : "Connect wallet and claim"}</button>
      {!/^ORB-[a-f0-9]{48}$/.test(code || "") && <p>This claim code is invalid. Demo and retired legacy codes cannot be redeemed.</p>}
    </>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
  </main>;
}
