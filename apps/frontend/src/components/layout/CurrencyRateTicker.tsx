"use client";

import { useState, useEffect } from "react";
import { Coins, CircleDollarSign, Landmark } from "lucide-react";
import { ORBIT_API_URL } from "@/lib/api";

type CurrencyId = "usdc" | "xlm" | "eurc";

interface CurrencyRate {
  change24h: number;
  change24hPercent: number;
}

interface RateItem extends CurrencyRate {
  id: CurrencyId;
}

const CURRENCIES: Array<{ id: CurrencyId; label: string; icon: typeof Coins }> = [
  { id: "usdc", label: "USDC", icon: CircleDollarSign },
  { id: "xlm", label: "XLM", icon: Coins },
  { id: "eurc", label: "EURC", icon: Landmark },
];

const EMPTY_RATE: CurrencyRate = { change24h: 0, change24hPercent: 0 };

function emptyRates(): Record<CurrencyId, CurrencyRate> {
  return { usdc: { ...EMPTY_RATE }, xlm: { ...EMPTY_RATE }, eurc: { ...EMPTY_RATE } };
}

// The component renders a list in CURRENCIES order.
function toRateItems(rates: Record<CurrencyId, CurrencyRate>): RateItem[] {
  return CURRENCIES.map((c) => ({ id: c.id, ...rates[c.id] }));
}

export function CurrencyRateTicker() {
  const [rates, setRates] = useState<RateItem[]>(() => toRateItems(emptyRates()));
  const [showPopover, setShowPopover] = useState(false);

  useEffect(() => {
    async function fetchRates() {
      try {
        const response = await fetch(new URL("/api/rates", ORBIT_API_URL).toString(), { cache: "no-store" });
        if (response.ok) {
          const data = await response.json();
          const next = emptyRates();
          const raw = data?.rates;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            for (const id of Object.keys(next) as CurrencyId[]) {
              const entry = (raw as Record<string, { change_percent_24h?: number; usd?: number }>)[id];
              if (entry && typeof entry.change_percent_24h === "number") {
                next[id] = { change24h: entry.change_percent_24h, change24hPercent: entry.change_percent_24h };
              }
            }
          } else if (Array.isArray(raw)) {
            for (const r of raw as Array<CurrencyRate & { id: string }>) {
              if (r.id === "usdc" || r.id === "xlm" || r.id === "eurc") next[r.id] = r;
            }
          }
          setRates(toRateItems(next));
        }
      } catch (error) {
        console.error("Failed to fetch currency rates:", error);
        setRates(toRateItems(emptyRates()));
      }
    }

    fetchRates();
    const interval = setInterval(fetchRates, 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  const formatPercent = (value: number) => `${value >= 0 ? "+" : ""}${value}%`;

  return (
    <div className="relative flex items-center gap-2">
      {CURRENCIES.map((currency) => {
        const Icon = currency.icon;
        const rateData = rates.find((r) => r.id === currency.id) || { id: currency.id, change24h: 0, change24hPercent: 0 };

        return (
          <span key={currency.id} className="text-xs flex items-center gap-1 font-mono text-neutral-600">
            <Icon size={12} /> {currency.label} {rateData.change24hPercent >= 0 ? "+" : ""}{rateData.change24hPercent}%
          </span>
        );
      })}

      <div className="relative">
        <button
          type="button"
          onClick={() => setShowPopover(!showPopover)}
          className="text-xs cursor-pointer font-mono text-neutral-500 hover:text-black"
        >
          💱 Rates
        </button>

        {showPopover && (
          <div className="absolute right-0 top-full mt-2 bg-white rounded-lg shadow-lg border border-neutral-200 p-3 text-xs min-w-[140px] z-50">
            {CURRENCIES.map((currency) => {
              const rateData = rates.find((r) => r.id === currency.id) || { id: currency.id, change24h: 0, change24hPercent: 0 };
              const upClass = rateData.change24h >= 0 ? "text-green-600 font-semibold" : "text-red-600 font-semibold";
              return (
                <div key={currency.id} className="flex items-center justify-between py-1">
                  <span className="font-medium text-neutral-800">{currency.label}</span>
                  <span className={upClass}>
                    {rateData.change24hPercent >= 0 ? "+" : ""}{rateData.change24hPercent}%
                  </span>
                </div>
              );
            })}
            <p className="text-[10px] text-neutral-400 mt-2 border-t pt-1">
              Updated: {new Date().toLocaleTimeString()}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
