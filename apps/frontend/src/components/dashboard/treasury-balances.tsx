"use client";

import { useEffect, useMemo, useState } from "react";
import { useFiatRates, type FiatCurrency } from "@/lib/fiat-rates";

type Asset = {
  code: string;
  amount: number;
  usd: number | null;
};

const symbols: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
};

const SUPPORTED_FIATS = ["USD", "EUR", "GBP"] as const;
type TreasuryFiat = (typeof SUPPORTED_FIATS)[number];

export function TreasuryBalances({
  address,
  network,
}: {
  address: string;
  network: string;
}) {
  const { rates, error: ratesError, loading: ratesLoading } = useFiatRates();
  const [rawBalances, setRawBalances] = useState<{ code: string; amount: number }[]>([]);
  const [fiat, setFiat] = useState<TreasuryFiat>("USD");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("orbit_treasury_fiat");
      if (saved && SUPPORTED_FIATS.includes(saved as TreasuryFiat)) {
        setFiat(saved as TreasuryFiat);
      }
    } catch {
      // Ignore storage read errors
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("orbit_treasury_fiat", fiat);
    } catch {
      // Ignore storage write errors
    }
  }, [fiat]);

  useEffect(() => {
    if (!address) return;
    const controller = new AbortController();
    setLoading(true);
    const horizon =
      network === "stellar-mainnet"
        ? "https://horizon.stellar.org"
        : "https://horizon-testnet.stellar.org";

    fetch(`${horizon}/accounts/${address}`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("account unavailable"))))
      .then((account) => {
        const parsed = (account.balances || [])
          .map((b: { asset_type: string; asset_code?: string; balance: string }) => ({
            code: b.asset_type === "native" ? "XLM" : b.asset_code || "ASSET",
            amount: Number(b.balance) || 0,
          }))
          .filter((a: { code: string }) => ["XLM", "USDC", "EURC"].includes(a.code));
        setRawBalances(parsed);
      })
      .catch(() => setRawBalances([]))
      .finally(() => setLoading(false));

    return () => controller.abort();
  }, [address, network]);

  const assets = useMemo<Asset[]>(() => {
    return rawBalances.map(({ code, amount }) => {
      if (!rates) {
        return { code, amount, usd: null };
      }
      if (code === "USDC") {
        return { code, amount, usd: amount };
      }
      if (code === "EURC" && rates.EUR > 0) {
        return { code, amount, usd: amount / rates.EUR };
      }
      return { code, amount, usd: null };
    });
  }, [rawBalances, rates]);

  const rate = rates ? rates[fiat as FiatCurrency] : null;
  const pricedAssets = assets.filter((a): a is Asset & { usd: number } => a.usd !== null);
  const totalUsd = pricedAssets.reduce((sum, asset) => sum + asset.usd, 0);
  const hasPricedAssets = pricedAssets.length > 0 && rate !== null;

  const gradient = useMemo(() => {
    if (!totalUsd) return "conic-gradient(#e5e5e5 0 100%)";
    let at = 0;
    const colors = ["#171717", "#737373", "#d4d4d4"];
    return (
      "conic-gradient(" +
      pricedAssets
        .map((asset, index) => {
          const from = at;
          at += (asset.usd / totalUsd) * 100;
          return `${colors[index % 3]} ${from}% ${at}%`;
        })
        .join(",") +
      ")"
    );
  }, [pricedAssets, totalUsd]);

  if (!address) return null;

  const ratesUnavailable = !ratesLoading && (!rates || Boolean(ratesError));

  return (
    <section className="rounded-xl border border-black/10 bg-white p-6 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-semibold">Treasury balances</h2>
          <p className="text-xs text-neutral-500">
            Live Horizon balances with dashboard fiat rate conversion.
          </p>
        </div>
        <select
          value={fiat}
          onChange={(e) => setFiat(e.target.value as TreasuryFiat)}
          className="rounded-lg border px-3 py-2 text-sm"
        >
          <option value="USD">USD</option>
          <option value="EUR">EUR</option>
          <option value="GBP">GBP</option>
        </select>
      </div>

      {ratesUnavailable && (
        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Fiat exchange rates are currently unavailable. Showing raw token balances only.
        </p>
      )}

      <div className="mt-6 grid gap-6 md:grid-cols-[160px_1fr]">
        <div
          className="mx-auto flex h-36 w-36 items-center justify-center rounded-full"
          style={{ background: gradient }}
        >
          <div className="flex h-24 w-24 items-center justify-center rounded-full bg-white text-center">
            <div>
              <div className="text-xs text-neutral-500">Total</div>
              <div className="font-bold">
                {ratesUnavailable
                  ? "Unavailable"
                  : hasPricedAssets
                    ? `${symbols[fiat]}${(totalUsd * rate).toLocaleString(undefined, {
                        maximumFractionDigits: 2,
                      })}`
                    : "—"}
              </div>
            </div>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          {loading
            ? [0, 1, 2].map((i) => (
                <div key={i} className="h-24 animate-pulse rounded-lg bg-neutral-100" />
              ))
            : assets.map((asset) => (
                <div key={asset.code} className="rounded-lg border p-4">
                  <div className="text-xs font-semibold text-neutral-500">{asset.code}</div>
                  <div className="mt-1 text-lg font-bold">
                    {asset.amount.toLocaleString(undefined, { maximumFractionDigits: 7 })}
                  </div>
                  <div className="mt-1 text-xs text-neutral-500">
                    {asset.usd !== null && rate !== null
                      ? `≈ ${symbols[fiat]}${(asset.usd * rate).toLocaleString(undefined, {
                          maximumFractionDigits: 2,
                        })}`
                      : "Fiat rate unavailable"}
                  </div>
                </div>
              ))}
        </div>
      </div>
    </section>
  );
}
