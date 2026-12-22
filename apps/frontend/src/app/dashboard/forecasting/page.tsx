'use client';

import { useCallback, useEffect, useState } from 'react';
import { RevenueForecastingView } from '@/components/dashboard/revenue-forecasting';
import type { Subscription } from '@/lib/revenue-forecasting';
import { ORBIT_API_URL, merchantRequestHeaders } from '@/lib/api';

type SubsResponse = { subscriptions?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;

function toNumber(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : 0;
  return Number.isFinite(n) ? n : 0;
}

function normalizeSubscription(row: Record<string, unknown>): Subscription {
  const plan = (row.plans || {}) as Record<string, unknown>;
  const amountRaw = plan.usdc_amount ?? row.amount ?? 0;
  const interval = toNumber(plan.interval_seconds ?? row.interval_seconds ?? 2592000);
  const lastPullIso = (row.last_pull_timestamp as string) || (row.updated_at as string) || (row.created_at as string) || new Date().toISOString();
  const lastPull = Math.floor(new Date(lastPullIso).getTime() / 1000);
  const statusRaw = String(row.status || 'active');
  const status = statusRaw === 'cancelled' ? 'defaulted' : (statusRaw as Subscription['status']);
  return {
    id: String(row.id || ''),
    amount: toNumber(amountRaw) / 1_000_000,
    interval_seconds: interval || 2592000,
    last_pull_timestamp: Number.isFinite(lastPull) ? lastPull : Math.floor(Date.now() / 1000),
    created_at: String(row.created_at || new Date().toISOString()),
    status: status === 'active' || status === 'paused' || status === 'defaulted' ? status : 'active',
  };
}

export default function ForecastingPage() {
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [historicalChurn, setHistoricalChurn] = useState({
    churned_30d: 0,
    churned_60d: 0,
    churned_90d: 0,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const subsResponse = await fetch(new URL('/subscribers?status=active&limit=500', ORBIT_API_URL).toString(), {
        headers: merchantRequestHeaders(),
        cache: 'no-store',
      });
      if (!subsResponse.ok) {
        const body = (await subsResponse.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to load subscribers (${subsResponse.status})`);
      }
      const subsData = (await subsResponse.json()) as SubsResponse;
      const rows = Array.isArray(subsData) ? subsData : subsData.subscriptions || [];
      const normalized = rows.map((r) => normalizeSubscription(r as Record<string, unknown>));
      setSubscriptions(normalized);

      const now = Date.now();
      const daysAgo = (d: number) => now - d * 24 * 60 * 60 * 1000;
      const cancelled = normalized.filter((s) => s.status === 'defaulted');
      const churned_30d = cancelled.filter((s) => new Date(s.created_at).getTime() >= daysAgo(30)).length;
      const churned_60d = cancelled.filter((s) => new Date(s.created_at).getTime() >= daysAgo(60)).length;
      const churned_90d = cancelled.filter((s) => new Date(s.created_at).getTime() >= daysAgo(90)).length;
      setHistoricalChurn({ churned_30d, churned_60d, churned_90d });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load forecasting data');
      setSubscriptions([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-4 text-gray-600">Loading forecast data...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="rounded-lg border border-red-200 bg-red-50 p-4">
          <p className="text-sm font-medium text-red-800">Could not load forecasting data</p>
          <p className="mt-1 text-sm text-red-700">{error}</p>
          <button
            type="button"
            onClick={fetchData}
            className="mt-3 inline-flex items-center rounded-md border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-800 hover:bg-red-50"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <RevenueForecastingView 
        subscriptions={subscriptions}
        historicalChurn={historicalChurn}
      />
    </div>
  );
}
