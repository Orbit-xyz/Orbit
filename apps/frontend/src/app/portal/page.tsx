"use client";
import { useState } from "react";
import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { signMessage } from "@stellar/freighter-api";
import { ORBIT_API_URL } from "@/lib/api";
import { getWalletAdapter, type WalletProvider } from "@/lib/wallet-adapters";
import { DunningGraceBanner } from "@/components/dashboard/dunning-grace-banner";
import {
  CUSTOMER_PORTAL_ROUTES as ROUTES,
  portalPath,
  type CustomerPortalRoute,
  type PortalPlan,
  type PortalPlansResponse,
  type PortalPreparedTransaction,
  type PortalReceipt,
  type PortalRetryResult,
  type PortalRetryShortfall,
  type PortalSubscription,
  type PortalSubscriptionsResponse,
} from "@/lib/customer-portal-api";

const units = (raw: string | null) => (raw === null ? "—" : (Number(raw) / 1e7).toLocaleString(undefined, { maximumFractionDigits: 7 }));
const days = (seconds: number | null) => (seconds ? `${Math.round(seconds / 86400)} days` : "—");

export default function PortalPage() {
  const [provider,setProvider]=useState<WalletProvider>("freighter"), [wallet,setWallet]=useState(""), [token,setToken]=useState("");
  const [subs,setSubs]=useState<PortalSubscription[]>([]), [receipts,setReceipts]=useState<PortalReceipt[]>([]), [tab,setTab]=useState<"subs"|"history">("subs");
  const [busy,setBusy]=useState(""), [error,setError]=useState(""), [notice,setNotice]=useState("");
  const [editing,setEditing]=useState<PortalSubscription|null>(null), [plans,setPlans]=useState<PortalPlan[]>([]), [planId,setPlanId]=useState("");
  const [shortfall,setShortfall]=useState<{sub:PortalSubscription;detail:PortalRetryShortfall}|null>(null);

  const api = (route: CustomerPortalRoute, params?: Record<string,string>) => ORBIT_API_URL + portalPath(route, params);
  const auth = (t=token) => ({ Authorization: "Bearer " + t });
type Sub = {
  id: string;
  next_billing_date: string;
  status?: string;
  past_due?: boolean;
  grace_period_expires_at?: string;
  plans?: {
    name?: string;
    usdc_amount?: string | number;
    interval_seconds?: string | number;
    merchants?: { name?: string; wallet_address?: string };
  };
};
// #501: a cancelled subscription whose vault is still open on-chain
type OpenVault = { subscription_id:string;plan_name?:string|null;merchant_name?:string|null;merchant_wallet_address:string };
type Receipt = { id:string;plan_name?:string;merchant_name?:string;created_at:string;tx_hash:string;transaction_url?:string };

export default function PortalPage() {
  const [provider,setProvider]=useState<WalletProvider>("freighter"), [wallet,setWallet]=useState(""), [token,setToken]=useState("");
  const [subs,setSubs]=useState<Sub[]>([]), [receipts,setReceipts]=useState<Receipt[]>([]), [tab,setTab]=useState<"subs"|"history">("subs");
  const [openVaults,setOpenVaults]=useState<OpenVault[]>([]);
  const [busy,setBusy]=useState(""), [error,setError]=useState(""), [editing,setEditing]=useState<Sub|null>(null), [amount,setAmount]=useState("");

  async function refresh(t=token) {
    const [a,b]=await Promise.all([fetch(api(ROUTES.subscriptions),{headers:auth(t)}),fetch(api(ROUTES.receipts),{headers:auth(t)})]);
    if(!a.ok||!b.ok) throw new Error("Could not load portal data");
    const list: PortalSubscriptionsResponse = await a.json();
    setSubs(list.subscriptions||[]); setReceipts((await b.json()).receipts||[]);
    setSubs((await a.json()).subscriptions||[]); setReceipts((await b.json()).receipts||[]);
    // Optional: an unconfigured or unavailable vault lookup must not block the portal
    const v=await fetch(ORBIT_API_URL+"/customer-portal/open-vaults",{headers:h}).catch(()=>null);
    setOpenVaults(v?.ok?((await v.json()).open_vaults||[]):[]);
  }
  async function connect() {
    setBusy("connect"); setError("");
    try {
      const adapter=getWalletAdapter(provider), address=await adapter.connect();
      if(provider!=="freighter") throw new Error("Portal login currently uses Freighter message authentication.");
      let r=await fetch(api(ROUTES.auth),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({wallet_address:address})});
      const challenge=await r.json(); if(!r.ok) throw new Error(challenge.error||"Challenge failed");
      const signed=await signMessage(challenge.message,{address}); if(signed.error||!signed.signedMessage) throw new Error(signed.error?.message||"Signature rejected");
      const signature=typeof signed.signedMessage==="string"?signed.signedMessage:btoa(String.fromCharCode(...signed.signedMessage));
      r=await fetch(api(ROUTES.auth),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({wallet_address:address,challenge_id:challenge.challenge_id,signature})});
      const session=await r.json(); if(!r.ok) throw new Error(session.error||"Authentication failed");
      setWallet(address); setToken(session.token); await refresh(session.token);
    } catch(e){setError(e instanceof Error?e.message:"Connection failed")} finally{setBusy("")}
  }
  async function submitSigned(xdr:string, networkPassphrase:string) {
    const signed=await getWalletAdapter(provider).signTransaction(xdr,{address:wallet,networkPassphrase});
    const server=new rpc.Server(process.env.NEXT_PUBLIC_SOROBAN_RPC_URL||"https://soroban-testnet.stellar.org");
    const sent=await server.sendTransaction(TransactionBuilder.fromXDR(signed,networkPassphrase)); if(sent.status==="ERROR") throw new Error("Transaction rejected");
    for(let i=0;i<24;i++){await new Promise(x=>setTimeout(x,1000));const tx=await server.getTransaction(sent.hash);if(tx.status==="SUCCESS")return;if(tx.status==="FAILED")throw new Error("Transaction failed on-chain")}
    throw new Error("Submitted, but confirmation is still pending");
  }
  async function prepared(route:CustomerPortalRoute, body:object) {
    const r=await fetch(api(route),{method:"POST",headers:{...auth(),"Content-Type":"application/json"},body:JSON.stringify(body)});
    const p=await r.json(); if(!r.ok) throw new Error(p.error||"Could not prepare transaction");
    const tx=p as PortalPreparedTransaction;
    await submitSigned(tx.transaction_xdr,tx.network_passphrase);
  }
  async function cancel(s:PortalSubscription){setBusy(s.id);setError("");try{await prepared(ROUTES.cancel,{subscription_id:s.id});setSubs(x=>x.filter(y=>y.id!==s.id))}catch(e){setError(e instanceof Error?e.message:"Cancellation failed")}finally{setBusy("")}}
  async function openPlans(s:PortalSubscription){
    setError(""); setEditing(s); setPlans([]); setPlanId("");
    try{
      const r=await fetch(api(ROUTES.subscriptionPlans,{id:s.id}),{headers:auth()});
      const body=await r.json(); if(!r.ok) throw new Error(body.error||"Could not load plans");
      setPlans((body as PortalPlansResponse).plans);
    }catch(e){setError(e instanceof Error?e.message:"Could not load plans")}
  }
  async function changePlan(){if(!editing||!planId)return;setBusy("change");setError("");try{await prepared(ROUTES.changePlan,{subscription_id:editing.id,plan_id:planId});setEditing(null);setNotice("Plan change confirmed on-chain. It appears here once the merchant's records catch up.");await refresh()}catch(e){setError(e instanceof Error?e.message:"Plan change failed")}finally{setBusy("")}}
  // Throws so the dunning banner shows the reason next to its retry button.
  async function retryPayment(s:PortalSubscription){
    setError(""); setShortfall(null);
    const r=await fetch(api(ROUTES.retry),{method:"POST",headers:{...auth(),"Content-Type":"application/json"},body:JSON.stringify({subscription_id:s.id})});
    const body=await r.json();
    if(r.status===402){const detail=body as PortalRetryShortfall;setShortfall({sub:s,detail});throw new Error(detail.message)}
    if(!r.ok) throw new Error(body.error||"Payment retry failed");
    const result=body as PortalRetryResult;
    if(result.status==="pending") setNotice(result.message||"Payment is being processed.");
    await refresh();
  }
  async function signApproval(){
    if(!shortfall?.detail.approval)return;
    setBusy("approve");setError("");
    try{await submitSigned(shortfall.detail.approval.transaction_xdr,shortfall.detail.approval.network_passphrase);setShortfall(null);setNotice("Approval confirmed. You can retry the payment now.")}
    catch(e){setError(e instanceof Error?e.message:"Approval failed")}finally{setBusy("")}
  }
  async function cancel(s:Sub){setBusy(s.id);setError("");try{await prepared("/customer-portal/cancel",{subscription_id:s.id});setSubs(x=>x.filter(y=>y.id!==s.id))}catch(e){setError(e instanceof Error?e.message:"Cancellation failed")}finally{setBusy("")}}
  async function closeVault(v:OpenVault){setBusy(v.subscription_id);setError("");try{await prepared("/customer-portal/cancel",{subscription_id:v.subscription_id});setOpenVaults(x=>x.filter(y=>y.subscription_id!==v.subscription_id))}catch(e){setError(e instanceof Error?e.message:"Closing the vault failed")}finally{setBusy("")}}
  async function modify(){if(!editing)return;setBusy("modify");setError("");try{await prepared("/customer-portal/modify",{subscription_id:editing.id,amount_usdc:amount});setEditing(null);setAmount("");await refresh()}catch(e){setError(e instanceof Error?e.message:"Update failed")}finally{setBusy("")}}
  async function retryPayment(s:Sub){setBusy(s.id);setError("");try{await prepared("/customer-portal/retry",{subscription_id:s.id});await refresh()}catch(e){setError(e instanceof Error?e.message:"Payment retry failed")}finally{setBusy("")}}

  const pastDueSubs = subs.filter((s) => s.status === "past_due");

  return <main className="min-h-screen bg-neutral-50 px-4 py-10 text-black"><div className="mx-auto max-w-5xl space-y-6">
    <header className="flex flex-col gap-4 rounded-2xl border bg-white p-6 sm:flex-row sm:items-center sm:justify-between"><div><p className="text-xs font-semibold uppercase tracking-widest text-neutral-500">Orbit customer portal</p><h1 className="text-2xl font-bold">Manage subscriptions</h1><p className="text-sm text-neutral-500">{wallet?wallet.slice(0,12)+"…"+wallet.slice(-8):"Connect your Stellar wallet."}</p></div>
      {!token&&<div className="flex gap-2"><select className="rounded-lg border px-3" value={provider} onChange={e=>setProvider(e.target.value as WalletProvider)}><option value="freighter">Freighter</option><option value="albedo">Albedo</option></select><button disabled={!!busy} onClick={connect} className="rounded-lg bg-black px-4 py-2 text-sm text-white disabled:opacity-50">{busy?"Connecting…":"Connect wallet"}</button></div>}</header>
    {error&&<div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
    {notice&&<div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</div>}
    {pastDueSubs.length > 0 && (
      <div className="space-y-3">
        {pastDueSubs.map((s) => (
          <div key={`dunning-${s.id}`} className="space-y-2">
            {s.access_ends_at ? (
              <DunningGraceBanner
                subscriptionId={s.id}
                planName={s.plan_name ?? undefined}
                merchantName={s.merchant_name ?? undefined}
                amountUsdc={s.amount_usdc_units ?? undefined}
                currency={s.currency}
                expiresAt={s.access_ends_at}
                onRetry={() => retryPayment(s)}
              />
            ) : (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">Payment for {s.plan_name || "your subscription"} failed.</div>
            )}
            {s.failure && <p className="text-sm text-neutral-700"><span className="font-medium">Reason:</span> {s.failure.reason}</p>}
          </div>
        ))}
      </div>
    )}
    {shortfall&&<div role="alert" className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <p className="font-medium">{shortfall.detail.message}</p>
      <ul className="list-disc pl-5">
        <li>Needed per payment: {units(shortfall.detail.required_amount)}</li>
        <li>Wallet balance: {units(shortfall.detail.balance)}{shortfall.detail.balance_shortfall!=="0"&&<> (missing {units(shortfall.detail.balance_shortfall)})</>}</li>
        <li>Approved for Orbit: {units(shortfall.detail.allowance)}{shortfall.detail.allowance_shortfall!=="0"&&<> (missing {units(shortfall.detail.allowance_shortfall)})</>}</li>
      </ul>
      {shortfall.detail.approval&&<button disabled={busy==="approve"} onClick={signApproval} className="rounded-lg bg-black px-3 py-2 text-white disabled:opacity-50">{busy==="approve"?"Confirming…":`Sign new approval (${units(shortfall.detail.approval.amount)})`}</button>}
    </div>}
    {token&&<><nav className="flex gap-2"><button onClick={()=>setTab("subs")} className={"rounded-lg px-4 py-2 text-sm "+(tab==="subs"?"bg-black text-white":"border bg-white")}>Subscriptions</button><button onClick={()=>setTab("history")} className={"rounded-lg px-4 py-2 text-sm "+(tab==="history"?"bg-black text-white":"border bg-white")}>Billing history</button></nav>
    {tab==="subs"?<section className="grid gap-4 md:grid-cols-2">{subs.map(s=><article key={s.id} className="rounded-xl border bg-white p-5"><p className="text-xs text-neutral-500">{s.merchant_name||"Merchant"}{s.status==="past_due"&&<span className="ml-2 rounded bg-red-100 px-2 py-0.5 text-red-700">Payment failed</span>}</p><h2 className="text-lg font-semibold">{s.plan_name||"Subscription"}</h2><div className="mt-4 grid grid-cols-2 gap-3 text-sm"><div><span className="text-neutral-500">Price</span><p>{units(s.amount_usdc_units)} USDC / {days(s.interval_seconds)}</p></div><div><span className="text-neutral-500">{s.status==="past_due"?"Access ends":"Next pull"}</span><p>{s.status==="past_due"?(s.access_ends_at?new Date(s.access_ends_at).toLocaleDateString():"—"):(s.next_billing_date?new Date(s.next_billing_date).toLocaleDateString():"—")}</p></div></div>{s.pending_plan_change&&<p className="mt-3 text-xs text-neutral-500">Plan change requested; waiting for on-chain confirmation.</p>}<div className="mt-5 flex gap-2"><button onClick={()=>openPlans(s)} className="rounded-lg border px-3 py-2 text-sm">Change plan</button><button disabled={busy===s.id} onClick={()=>cancel(s)} className="rounded-lg border border-red-200 px-3 py-2 text-sm text-red-700">{busy===s.id?"Confirming…":"Cancel subscription"}</button></div></article>)}{!subs.length&&<div className="rounded-xl border bg-white p-8 text-sm text-neutral-500">No subscriptions.</div>}</section>:
    {token&&openVaults.length>0&&<section role="status" className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-5"><div><h2 className="font-semibold">Vaults still open after a cancellation</h2><p className="text-sm text-neutral-700">These subscriptions ended, but the merchant can still pull from their vault. Close the vault to remove that permission.</p></div>{openVaults.map(v=><div key={v.subscription_id} className="flex items-center justify-between gap-3 rounded-lg border bg-white p-3"><div className="text-sm"><p className="font-medium">{v.plan_name||"Subscription"}</p><p className="text-neutral-500">{v.merchant_name||v.merchant_wallet_address.slice(0,8)+"…"}</p></div><button disabled={busy===v.subscription_id} onClick={()=>closeVault(v)} className="rounded-lg border border-red-200 px-3 py-2 text-sm text-red-700">{busy===v.subscription_id?"Confirming…":"Close vault"}</button></div>)}</section>}
    {token&&<><nav className="flex gap-2"><button onClick={()=>setTab("subs")} className={"rounded-lg px-4 py-2 text-sm "+(tab==="subs"?"bg-black text-white":"border bg-white")}>Active subscriptions</button><button onClick={()=>setTab("history")} className={"rounded-lg px-4 py-2 text-sm "+(tab==="history"?"bg-black text-white":"border bg-white")}>Billing history</button></nav>
    {tab==="subs"?<section className="grid gap-4 md:grid-cols-2">{subs.map(s=><article key={s.id} className="rounded-xl border bg-white p-5"><p className="text-xs text-neutral-500">{s.plans?.merchants?.name||"Merchant"}</p><h2 className="text-lg font-semibold">{s.plans?.name||"Subscription"}</h2><div className="mt-4 grid grid-cols-2 gap-3 text-sm"><div><span className="text-neutral-500">Recurring cap</span><p>{String(s.plans?.usdc_amount??"—")} raw USDC</p></div><div><span className="text-neutral-500">Next pull</span><p>{new Date(s.next_billing_date).toLocaleDateString()}</p></div></div><div className="mt-5 flex gap-2"><button onClick={()=>{setEditing(s);setAmount("")}} className="rounded-lg border px-3 py-2 text-sm">Modify allowance</button><button disabled={busy===s.id} onClick={()=>cancel(s)} className="rounded-lg border border-red-200 px-3 py-2 text-sm text-red-700">{busy===s.id?"Confirming…":"Cancel subscription"}</button></div></article>)}{!subs.length&&<div className="rounded-xl border bg-white p-8 text-sm text-neutral-500">No active subscriptions.</div>}</section>:
    <section className="overflow-hidden rounded-xl border bg-white"><table className="w-full text-left text-sm"><thead className="bg-neutral-50"><tr><th className="p-4">Merchant</th><th className="p-4">Plan</th><th className="p-4">Date</th><th className="p-4">Transaction</th></tr></thead><tbody>{receipts.map(r=><tr key={r.id} className="border-t"><td className="p-4">{r.merchant_name||"Merchant"}</td><td className="p-4">{r.plan_name||"Subscription"}</td><td className="p-4">{new Date(r.created_at).toLocaleDateString()}</td><td className="p-4">{r.transaction_url?<a className="underline" href={r.transaction_url} target="_blank" rel="noreferrer">{r.tx_hash.slice(0,10)}…</a>:r.tx_hash.slice(0,10)+"…"}</td></tr>)}</tbody></table></section>}</>}
    {editing&&<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"><div className="w-full max-w-md rounded-xl bg-white p-6"><h2 className="text-lg font-semibold">Change plan</h2><p className="text-sm text-neutral-500">Choose another plan offered by {editing.merchant_name||"this merchant"}. Prices are set by the merchant.</p>
      <div className="mt-4 space-y-2">{plans.map(p=><label key={p.id} className="flex cursor-pointer items-center justify-between rounded-lg border px-3 py-2 text-sm"><span><input type="radio" name="plan" className="mr-2" checked={planId===p.id} onChange={()=>setPlanId(p.id)}/>{p.name||"Plan"}</span><span className="text-neutral-500">{units(p.amount_usdc_units)} {p.currency} / {days(p.interval_seconds)}</span></label>)}{!plans.length&&<p className="text-sm text-neutral-500">No other plans are available.</p>}</div>
      <div className="mt-5 flex justify-end gap-2"><button onClick={()=>setEditing(null)} className="rounded-lg border px-3 py-2 text-sm">Close</button><button disabled={!planId||busy==="change"} onClick={changePlan} className="rounded-lg bg-black px-3 py-2 text-sm text-white disabled:opacity-50">{busy==="change"?"Confirming…":"Sign plan change"}</button></div></div></div>}
  </div></main>
}
