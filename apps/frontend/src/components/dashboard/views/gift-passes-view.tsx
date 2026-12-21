"use client";
import { useEffect, useState } from "react";
import type { GiftPass } from "../dashboard-types";
import { useAuth } from "@/lib/auth-context";
import { isDemoModeSession } from "@/lib/demo-mode";
import { createGiftBatch, confirmGiftPayment, deleteGiftPass, fetchGiftPasses, fetchPlans, liveRequest, type GiftBatch } from "@/lib/api";
import { createGiftPasses, downloadRedemptionCard, GIFT_PLAN_OPTIONS, type GiftPlanOption } from "@/lib/gift-passes";
import { getWalletAdapter, type WalletProvider } from "@/lib/wallet-adapters";
import { signAndSubmit, waitForConfirmation, type PreparedCall } from "@/lib/live-consent";

export function GiftPassesView() {
  const { user } = useAuth();
  const demo = process.env.NEXT_PUBLIC_DEMO_MODE === "true" && isDemoModeSession(user?.id);
  const [plans, setPlans] = useState<GiftPlanOption[]>(demo ? GIFT_PLAN_OPTIONS : []);
  const [planId, setPlanId] = useState(demo ? GIFT_PLAN_OPTIONS[0].id : "");
  const [months, setMonths] = useState(3);
  const [quantity, setQuantity] = useState(1);
  const [provider, setProvider] = useState<WalletProvider>("freighter");
  const [passes, setPasses] = useState<GiftPass[]>([]);
  const [pending, setPending] = useState<{ batch: GiftBatch; hash: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (demo) return;
    const controller = new AbortController();
    Promise.all([fetchGiftPasses(controller.signal), fetchPlans(controller.signal)]).then(([rows, tiers]) => {
      setPasses(rows);
      const available = tiers.filter((tier) => tier.currency === "USDC" && tier.intervalDays === 30 && tier.status === "active")
        .map((tier) => ({ id: tier.id, name: tier.name, monthlyAmount: tier.amount }));
      setPlans(available); setPlanId(available[0]?.id || "");
    }).catch((e) => { if (!controller.signal.aborted) setError(e.message); });
    // Only a non-secret batch ID and hash are retained for payment confirmation retries.
    try {
      const saved = sessionStorage.getItem("orbit_gift_payment:" + user?.id);
      if (saved) setPending(JSON.parse(saved));
    } catch { /* optional storage */ }
    return () => controller.abort();
  }, [demo, user?.id]);
  const plan = plans.find((item) => item.id === planId);
  const total = (plan?.monthlyAmount || 0) * months * quantity;

  async function generate() {
    setBusy(true); setError(""); setNotice("");
    try {
      if (!plan) throw new Error("Select an available 30-day USDC plan.");
      if (demo) {
        setPasses((old) => [...createGiftPasses({ plan, months, quantity, origin: window.location.origin, demo: true }), ...old]);
        setNotice("DEMO: simulated passes; no payment was collected.");
        return;
      }
      let payment = pending;
      if (!payment) {
        const adapter = getWalletAdapter(provider);
        const address = await adapter.connect();
        const batch = await createGiftBatch(plan.id, months, quantity);
        if (address !== batch.created_by_wallet) throw new Error("Connect the merchant wallet to pay for this batch.");
        if (!window.confirm("Pay " + batch.total_amount + " USDC to " + batch.destination_wallet + " for these gift passes?")) return;
        const prepared = await liveRequest<PreparedCall>("/gift-passes/" + batch.id + "/payment", {});
        const hash = await signAndSubmit(adapter, prepared, {
          wallet: address, contract: batch.token_contract_id, fn: "transfer",
          args: [address, batch.destination_wallet, String(batch.amount_units)], memo: batch.payment_memo,
        });
        payment = { batch, hash }; setPending(payment);
        try { sessionStorage.setItem("orbit_gift_payment:" + user?.id, JSON.stringify(payment)); } catch { /* optional storage */ }
      }
      setNotice("Waiting for payment confirmation: " + payment.hash);
      await waitForConfirmation(payment.hash);
      const issued = await confirmGiftPayment(payment.batch.id, payment.hash);
      setPasses((old) => [...issued, ...old]); setPending(null);
      try { sessionStorage.removeItem("orbit_gift_payment:" + user?.id); } catch { /* optional storage */ }
      setNotice("Payment confirmed. Save these claim links now; their codes are revealed only once.");
    } catch (e) {
      if (e && typeof e === "object" && "transactionFailed" in e) {
        setPending(null);
        try { sessionStorage.removeItem("orbit_gift_payment:" + user?.id); } catch { /* optional storage */ }
      }
      setError(e instanceof Error ? e.message : "Payment could not be confirmed.");
    }
    finally { setBusy(false); }
  }
  async function revoke(pass: GiftPass) {
    setError("");
    try {
      if (!demo) await deleteGiftPass(pass.id);
      setPasses((old) => old.map((item) => item.id === pass.id ? { ...item, state: "revoked" } : item));
    } catch (e) { setError(e instanceof Error ? e.message : "Could not revoke this pass."); }
  }
  return <section className="space-y-5">
    <h2 className="text-xl font-bold">Gift Links &amp; Pre-paid Passes {demo && "(Demo)"}</h2>
    <p>Purchase pre-paid access with a one-time USDC payment. Claim links become available after payment confirmation.</p>
    <div className="flex flex-wrap gap-3">
      <label>Plan <select value={planId} onChange={(e) => setPlanId(e.target.value)} disabled={busy || !!pending}>
        {!plans.length && <option value="">No available plans</option>}
        {plans.map((tier) => <option key={tier.id} value={tier.id}>{tier.name} — {tier.monthlyAmount} USDC/month</option>)}
      </select></label>
      <label>Months <select value={months} onChange={(e) => setMonths(Number(e.target.value))} disabled={busy || !!pending}>
        {[3, 6, 12].map((value) => <option key={value}>{value}</option>)}
      </select></label>
      <label>Quantity <input type="number" min={1} max={100} value={quantity} disabled={busy || !!pending} onChange={(e) => setQuantity(Math.min(100, Math.max(1, Math.trunc(Number(e.target.value) || 1))))} /></label>
      <select aria-label="Wallet" value={provider} onChange={(e) => setProvider(e.target.value as WalletProvider)}>
        <option value="freighter">Freighter</option><option value="albedo">Albedo</option><option value="xbull">xBull</option>
      </select>
      <button className="button button-primary" onClick={generate} disabled={busy || (!plan && !pending)}>
        {busy ? "Waiting…" : pending ? "Retry payment confirmation" : demo ? "Simulate gift passes" : "Pay " + total.toFixed(2) + " USDC"}
      </button>
      {!demo && <button onClick={() => fetchGiftPasses().then(setPasses).catch((e) => setError(e.message))}>Refresh claims</button>}
    </div>
    {notice && <p role="status">{notice}</p>}{error && <p role="alert" className="text-red-700">{error}</p>}
    <p className="text-sm">Save each new link before leaving this page. Codes are never stored in your browser or returned by later list requests.</p>
    <div className="overflow-x-auto"><table className="w-full text-left"><thead><tr><th>Pass</th><th>Plan</th><th>Duration</th><th>Status</th><th>Actions</th></tr></thead><tbody>
      {passes.map((pass) => <tr key={pass.id}><td>{pass.code || "Code hidden after issuance"}</td><td>{pass.planName}</td><td>{pass.months} months</td><td>{pass.state}</td><td className="space-x-3">
        {pass.claimUrl && pass.state === "unclaimed" && <>
          <button onClick={() => navigator.clipboard.writeText(pass.claimUrl).catch(() => setError("Could not copy the link."))}>Copy link</button>
          <button onClick={() => downloadRedemptionCard(pass, user?.businessName || "Orbit merchant")}>Save card</button>
        </>}
        {pass.state === "unclaimed" && <button onClick={() => revoke(pass)}>Revoke</button>}
      </td></tr>)}
    </tbody></table></div>
    {!passes.length && <p>No gift passes yet.</p>}
  </section>;
}
