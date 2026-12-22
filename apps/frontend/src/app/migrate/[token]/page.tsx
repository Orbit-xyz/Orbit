"use client";
import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { liveRequest } from "@/lib/api";
import { formatUsdcUnits } from "@/lib/price-change";
import { getWalletAdapter, type WalletProvider } from "@/lib/wallet-adapters";
import { signAndSubmit, waitForConfirmation, type PreparedCall } from "@/lib/live-consent";

type Consent = {
  status: "pending" | "migrated"; wallet_address: string; merchant_wallet: string;
  legacy_plan_name: string; target_plan_name: string; amount_units: string; interval_seconds: string;
  expires_at: string; token_contract_id: string; contract_id: string; network_passphrase: string; memo: string;
};
export default function MigrationConsentPage() {
  const { token } = useParams<{ token: string }>();
  const path = "/plan-migration-links/" + encodeURIComponent(token);
  const [request, setRequest] = useState<Consent | null>(null);
  const [provider, setProvider] = useState<WalletProvider>("freighter");
  const [hashes, setHashes] = useState<{ allowance?: string; terms?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Bind retry metadata to the public request memo, never persist the signed link itself.
  const loadRequest = useCallback(async () => {
    const body = await liveRequest<Consent>(path, undefined, undefined, false);
    setRequest(body);
    try { setHashes(JSON.parse(sessionStorage.getItem("orbit_migration:" + body.memo) || "{}")); } catch { /* optional storage */ }
  }, [path]);
  useEffect(() => { loadRequest().catch((e) => setError(e.message)); }, [loadRequest]);
  async function approve() {
    if (!request) return;
    setBusy(true); setError("");
    let progress = { ...hashes };
    const save = () => {
      setHashes({ ...progress });
      try { sessionStorage.setItem("orbit_migration:" + request.memo, JSON.stringify(progress)); } catch { /* optional storage */ }
    };
    try {
      const adapter = getWalletAdapter(provider);
      const wallet = await adapter.connect();
      if (wallet !== request.wallet_address) throw new Error("Connect the wallet named in this migration request.");
      for (const step of ["allowance", "vault_terms"] as const) {
        const field = step === "allowance" ? "allowance" : "terms";
        if (!progress[field]) {
          setNotice(step === "allowance" ? "Sign the spending allowance (1 of 2)." : "Sign the new vault terms (2 of 2).");
          const prepared = await liveRequest<PreparedCall>(path + "/prepare", { step }, undefined, false);
          if (prepared.network_passphrase !== request.network_passphrase) throw new Error("The network changed; reload this request.");
          progress[field] = await signAndSubmit(adapter, prepared, {
            wallet, memo: request.memo,
            contract: step === "allowance" ? request.token_contract_id : request.contract_id,
            fn: step === "allowance" ? "approve" : "update_vault_terms",
            args: step === "allowance" ? [wallet, request.contract_id, (BigInt(request.amount_units) * 12n).toString(), "*"]
              : [wallet, request.merchant_wallet, request.amount_units, request.interval_seconds],
          });
          save();
        }
        setNotice("Waiting for on-chain confirmation: " + progress[field]);
        try { await waitForConfirmation(progress[field]!); }
        catch (error) {
          if (error && typeof error === "object" && "transactionFailed" in error) { delete progress[field]; save(); }
          throw error;
        }
      }
      await liveRequest(path + "/confirm", { allowance_tx_hash: progress.allowance, vault_tx_hash: progress.terms }, undefined, false);
      setRequest({ ...request, status: "migrated" }); setNotice("Your migration is confirmed.");
      try { sessionStorage.removeItem("orbit_migration:" + request.memo); } catch { /* optional storage */ }
    } catch (e) { setError(e instanceof Error ? e.message : "The migration could not be confirmed."); setNotice(""); }
    finally { setBusy(false); }
  }
  return <main className="mx-auto max-w-xl p-8 space-y-5">
    <h1 className="text-2xl font-bold">Approve your plan migration</h1>
    {request && <>
      <p>{request.legacy_plan_name} → {request.target_plan_name}</p>
      <p>New charge: <strong>{formatUsdcUnits(request.amount_units)}</strong> every {Number(request.interval_seconds) / 86400} days.</p>
      <p className="break-all">Subscriber wallet: {request.wallet_address}</p>
      <p>Approve by {new Date(request.expires_at).toLocaleString()}.</p>
      {request.status === "migrated" ? <p role="status">Your migration is confirmed on-chain and saved.</p> : <>
        <p>You sign two transactions: an allowance of {formatUsdcUnits((BigInt(request.amount_units) * 12n).toString())}, then the vault terms shown above. Updating the vault terms changes the next eligible recurring charge. If you stop after the first signature, your plan remains unchanged but the allowance transaction may already have taken effect.</p>
        <select aria-label="Wallet" value={provider} onChange={(e) => setProvider(e.target.value as WalletProvider)}>
          <option value="freighter">Freighter</option><option value="albedo">Albedo</option><option value="xbull">xBull</option>
        </select>
        <button className="button button-primary" disabled={busy} onClick={approve}>{busy ? "Waiting…" : hashes.allowance ? "Resume approval and confirmation" : "Approve the new terms"}</button>
      </>}
    </>}
    {notice && <p role="status">{notice}</p>}{error && <p role="alert" className="text-red-700">{error}</p>}
  </main>;
}
