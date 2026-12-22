"use client";

import { useMemo, useState } from "react";
import { API_PLAYGROUND_ENDPOINTS } from "./api-playground-endpoints";

export function ApiPlayground() {
  const [open, setOpen] = useState(false);
  const [endpoint, setEndpoint] = useState(0);
  const [planId, setPlanId] = useState("YOUR_PLAN_ID");
  const [language, setLanguage] = useState<"curl" | "javascript" | "python">("curl");
  const selected = API_PLAYGROUND_ENDPOINTS[endpoint];
  const snippet = useMemo(() => {
    const apiUrl = process.env.NEXT_PUBLIC_ORBIT_API_URL || "http://localhost:3001";
    const path = selected.examplePath.replace("YOUR_PLAN_ID", encodeURIComponent(planId || "YOUR_PLAN_ID"));
    const url = `${apiUrl.replace(/\/+$/, "")}${path}`;
    if (language === "curl") return `curl -i '${url}'`;
    if (language === "python") return `import requests\n\nresponse = requests.get("${url}")\nresponse.raise_for_status()\nprint(response.json())`;
    return `const response = await fetch("${url}");\nif (!response.ok) throw new Error(\`Orbit API returned \${response.status}\`);\nconsole.log(await response.json());`;
  }, [selected, language, planId]);
  return <section className="rounded-xl border border-black/10 bg-white p-5 space-y-3">
    <div className="flex justify-between items-center"><div><h3 className="font-semibold">API examples</h3><p className="text-xs text-neutral-500">Read-only request snippets; nothing is sent from this page</p></div><button type="button" onClick={() => setOpen(!open)} className="button button-secondary px-3 py-2 text-xs">{open ? "Close" : "Open examples"}</button></div>
    {open && <div className="space-y-3">
      <label className="block text-xs">Endpoint<select className="block w-full border rounded p-2 mt-1" value={endpoint} onChange={e => setEndpoint(Number(e.target.value))}>{API_PLAYGROUND_ENDPOINTS.map((item, i) => <option key={item.route} value={i}>{item.label}</option>)}</select></label>
      {selected.route === "/plans/:id" && <label className="block text-xs">Plan ID<input className="block w-full border rounded p-2 mt-1 font-mono" value={planId} onChange={e => setPlanId(e.target.value)} /></label>}
      <div className="flex gap-2">{(["curl","javascript","python"] as const).map(lang => <button key={lang} type="button" aria-pressed={language === lang} onClick={() => setLanguage(lang)} className="text-xs border rounded px-2 py-1">{lang}</button>)}</div>
      <pre className="bg-neutral-900 text-white p-3 rounded text-xs overflow-x-auto">{snippet}</pre>
      <button type="button" className="button button-secondary px-3 py-2 text-xs" onClick={() => navigator.clipboard.writeText(snippet)}>Copy snippet</button>
      <p className="text-xs text-amber-700">Examples only. Snippets use NEXT_PUBLIC_ORBIT_API_URL and target read-only endpoints; replace YOUR_PLAN_ID with an existing plan before requesting it.</p>
    </div>}
  </section>;
}
