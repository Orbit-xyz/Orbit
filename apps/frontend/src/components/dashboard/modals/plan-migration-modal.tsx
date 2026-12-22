"use client";
import { useState } from "react";
import type { PlanMigrationCampaign, SubscriberMigrationRecord, SubscriptionPlan } from "../dashboard-types";
import { calculateEffectivePlanPrice, createPlanMigrationCampaign } from "@/lib/plan-migration";
import { persistMigrationCampaign } from "@/lib/api";

interface PlanMigrationWizardModalProps {
  isOpen: boolean; onClose: () => void; plans: SubscriptionPlan[]; initialLegacyPlanId?: string; demoMode?: boolean;
  onCreateCampaign: (result: { campaign: PlanMigrationCampaign; updatedLegacyPlan: SubscriptionPlan }) => void;
}
export function PlanMigrationWizardModal({ isOpen, onClose, plans, initialLegacyPlanId, demoMode = false, onCreateCampaign }: PlanMigrationWizardModalProps) {
  const available = plans.filter((plan) => plan.status === "active" && plan.currency === "USDC");
  const [legacyId, setLegacyId] = useState(initialLegacyPlanId || available[0]?.id || "");
  const [targetId, setTargetId] = useState(available.find((plan) => plan.id !== legacyId)?.id || "");
  const [sunset, setSunset] = useState(new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10));
  const [discount, setDiscount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!isOpen) return null;
  const legacy = plans.find((plan) => plan.id === legacyId);
  const target = plans.find((plan) => plan.id === targetId);
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      if (!legacy || !target || legacy.id === target.id) throw new Error("Select two different USDC plans.");
      const sunsetDate = new Date(sunset + "T23:59:59.000Z").toISOString();
      if (Date.parse(sunsetDate) <= Date.now()) throw new Error("Choose a future approval deadline.");
      const result = demoMode ? createPlanMigrationCampaign({ demo: true, legacyPlan: legacy, targetPlan: target, sunsetDate, discountPercent: discount })
        : { ...(await persistMigrationCampaign({ legacy_plan_id: legacy.id, target_plan_id: target.id, sunset_at: sunsetDate, discount_percent: discount })),
          updatedLegacyPlan: { ...legacy, status: "deprecated" as const, sunsetDate, migratedToPlanId: target.id } };
      onCreateCampaign(result); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create the campaign."); }
    finally { setBusy(false); }
  }
  return <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"><form onSubmit={submit} className="bg-white rounded-xl p-6 max-w-lg space-y-4">
    <h2 className="text-xl font-bold">Create plan migration {demoMode && "(Demo)"}</h2>
    <label className="block">Legacy plan <select value={legacyId} onChange={(e) => setLegacyId(e.target.value)}>{available.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}</select></label>
    <label className="block">Replacement plan <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>{available.filter((plan) => plan.id !== legacyId).map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}</select></label>
    <label className="block">Approval deadline <input type="date" required value={sunset} onChange={(e) => setSunset(e.target.value)} /></label>
    <label className="block">Discount (%) <input type="number" min={0} max={90} step={1} value={discount} onChange={(e) => setDiscount(Number(e.target.value))} /></label>
    <p>New rate: {calculateEffectivePlanPrice(target?.amount || 0, discount)} USDC every {target?.intervalDays || 0} days. The server calculates the final amount in raw token units.</p>
    <p>Only real active subscribers are included in live campaigns. Share the individual approval links after creation; no email is sent automatically. The legacy plan closes to new signups. The deadline expires approval links and does not cancel existing on-chain vaults.</p>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
    <button className="button button-primary" disabled={busy || !legacy || !target}>{busy ? "Saving…" : demoMode ? "Create demo campaign" : "Create campaign and approval links"}</button>
  </form></div>;
}

interface SubscriberUpgradeModalProps {
  isOpen: boolean; onClose: () => void; campaign: PlanMigrationCampaign | null; subscriber: SubscriberMigrationRecord | null;
  demoMode?: boolean; onConfirmUpgrade: (campaignId: string, subscriberId: string) => void;
}
export function SubscriberUpgradeModal({ isOpen, onClose, campaign, subscriber, demoMode = false, onConfirmUpgrade }: SubscriberUpgradeModalProps) {
  if (!isOpen || !campaign || !subscriber) return null;
  return <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"><div className="bg-white rounded-xl p-6 max-w-lg space-y-4">
    <h2 className="text-xl font-bold">Subscriber approval {demoMode && "(Demo)"}</h2>
    <p className="break-all">{subscriber.walletAddress}</p>
    <p>{campaign.legacyPlanName} → {campaign.targetPlanName}: {subscriber.effectiveAmount} USDC per interval.</p>
    <p>The subscriber connects their own wallet and signs the allowance and vault terms. Migration is recorded after the backend confirms both transactions.</p>
    {demoMode ? <button onClick={() => { onConfirmUpgrade(campaign.id, subscriber.subscriberId); onClose(); }}>Simulate demo approval</button>
      : <a className="button button-primary" href={subscriber.migrationUrl} target="_blank" rel="noreferrer">Open subscriber approval page</a>}
    <button onClick={() => navigator.clipboard.writeText(subscriber.migrationUrl)}>Copy approval link</button>
    <button onClick={onClose}>Close</button>
  </div></div>;
}
