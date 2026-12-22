"use client";

import { useState } from "react";
import Papa from "papaparse";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Download,
  FileSpreadsheet,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { useDialogFocus } from "./use-dialog-focus";
import { SettledExportsPanel } from "../settled-exports-panel";
import { ORBIT_API_URL, merchantRequestHeaders } from "@/lib/api";
import { decimalUsdc } from "@/lib/financial-exports";

export type FiscalPeriodType = "fiscal_year" | "quarter" | "custom";
export type ReportType = "revenue" | "payout_splits" | "disbursements";
export type TaxJurisdiction = "US_1099" | "EU_VAT" | "UK_HMRC" | "GLOBAL_CSV";

interface ReportsTaxWizardModalProps {
  isOpen: boolean;
  onClose: () => void;
  merchantId?: string;
  merchantName?: string;
  walletAddress?: string;
}

type ReportRow = Record<string, string>;

interface ReportData {
  rows: ReportRow[];
  csv: string;
}

const JURISDICTION_INFO: Record<
  TaxJurisdiction,
  { label: string; tag: string; estimateRate: number }
> = {
  US_1099: {
    label: "United States (IRS 1099-K / 1099-NEC)",
    tag: "US IRS",
    estimateRate: 0,
  },
  EU_VAT: {
    label: "European Union (VAT)",
    tag: "EU VAT",
    estimateRate: 0.2,
  },
  UK_HMRC: {
    label: "United Kingdom (HMRC)",
    tag: "UK HMRC",
    estimateRate: 0.2,
  },
  GLOBAL_CSV: {
    label: "Global / Generic Financial Ledger",
    tag: "International",
    estimateRate: 0,
  },
};

function parseCsv(csv: string): ReportRow[] {
  const result = Papa.parse<ReportRow>(csv, {
    header: true,
    skipEmptyLines: "greedy",
  });

  if (result.errors.length > 0) {
    throw new Error("The merchant API returned an invalid CSV export.");
  }

  return result.data.filter((row) =>
    Object.values(row).some((value) => value !== undefined && value !== "")
  );
}

function isInDateRange(
  row: ReportRow,
  startDate: string,
  endDate: string,
  dateField: string
): boolean {
  const date = row[dateField]?.slice(0, 10);
  return Boolean(date && date >= startDate && date <= endDate);
}

async function fetchReport(
  reportType: ReportType,
  startDate: string,
  endDate: string
): Promise<ReportData> {
  if (reportType === "payout_splits") {
    throw new Error(
      "Payout-split records are not available from the merchant API. No report was generated."
    );
  }

  const headers = merchantRequestHeaders();

  if (reportType === "revenue") {
    const params = new URLSearchParams({
      status: "settled",
      start_date: startDate,
      end_date: endDate,
    });
    const response = await fetch(
      new URL(`/reports/transactions/export?${params}`, ORBIT_API_URL),
      { headers, cache: "no-store" }
    );

    if (!response.ok) {
      throw new Error(`Transaction export failed (${response.status}).`);
    }

    const csv = await response.text();
    return { rows: parseCsv(csv), csv };
  }

  const year = startDate.slice(0, 4);
  if (endDate.slice(0, 4) !== year) {
    throw new Error(
      "The merchant compliance export supports one calendar year at a time."
    );
  }

  const params = new URLSearchParams({ year, format: "csv" });
  const response = await fetch(
    new URL(`/compliance/tax-export?${params}`, ORBIT_API_URL),
    { headers, cache: "no-store" }
  );

  if (!response.ok) {
    throw new Error(`Compliance export failed (${response.status}).`);
  }

  const sourceRows = parseCsv(await response.text());
  const rows = sourceRows.filter((row) =>
    isInDateRange(row, startDate, endDate, "created_at")
  );

  return { rows, csv: Papa.unparse(rows) + (rows.length ? "\r\n" : "") };
}

function transactionAmount(row: ReportRow): number {
  const units = row.amount_usdc_units;
  if (units) {
    const value = BigInt(units);
    return Number(decimalUsdc(value.toString()));
  }

  const amount = Number(row.amount);
  return Number.isFinite(amount) ? amount : 0;
}

function transactionFee(row: ReportRow): number {
  const units = row.network_fee_usdc_units;
  if (!units) return 0;

  const value = BigInt(units);
  return Number(decimalUsdc(value.toString()));
}

function rowDate(row: ReportRow): string {
  return (
    row.settled_at ??
    row.created_at ??
    row.timestamp ??
    "—"
  );
}

function rowHash(row: ReportRow): string {
  return row.transaction_hash ?? row.tx_hash ?? "—";
}

function rowCounterparty(row: ReportRow): string {
  return (
    row.customer_wallet ??
    row.recipient_wallet ??
    row.contractor_wallet ??
    "—"
  );
}

export function ReportsTaxWizardModal({
  isOpen,
  onClose,
}: ReportsTaxWizardModalProps) {
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3>(1);
  const [periodType, setPeriodType] = useState<FiscalPeriodType>("quarter");
  const [fiscalYear, setFiscalYear] = useState(String(new Date().getFullYear()));
  const [fiscalQuarter, setFiscalQuarter] = useState("Q1");
  const [customStartDate, setCustomStartDate] = useState("");
  const [customEndDate, setCustomEndDate] = useState("");
  const [reportType, setReportType] = useState<ReportType>("revenue");
  const [jurisdiction, setJurisdiction] =
    useState<TaxJurisdiction>("US_1099");
  const [searchQuery, setSearchQuery] = useState("");
  const [report, setReport] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [checksum, setChecksum] = useState("");

  const quarterDates: Record<string, [string, string]> = {
    Q1: [`${fiscalYear}-01-01`, `${fiscalYear}-03-31`],
    Q2: [`${fiscalYear}-04-01`, `${fiscalYear}-06-30`],
    Q3: [`${fiscalYear}-07-01`, `${fiscalYear}-09-30`],
    Q4: [`${fiscalYear}-10-01`, `${fiscalYear}-12-31`],
  };

  const [startDate, endDate] =
    periodType === "fiscal_year"
      ? [`${fiscalYear}-01-01`, `${fiscalYear}-12-31`]
      : periodType === "quarter"
        ? quarterDates[fiscalQuarter]
        : [customStartDate, customEndDate];

  const rows = report?.rows ?? [];
  const grossTotal = rows.reduce(
    (total, row) => total + transactionAmount(row),
    0
  );
  const feeTotal = rows.reduce(
    (total, row) => total + transactionFee(row),
    0
  );
  const estimatedTax = Math.max(
    0,
    grossTotal * JURISDICTION_INFO[jurisdiction].estimateRate
  );

  const filteredRows = rows.filter((row) => {
    if (!searchQuery.trim()) return true;
    const query = searchQuery.toLowerCase();
    return Object.values(row).some((value) =>
      String(value ?? "").toLowerCase().includes(query)
    );
  });

  const dialogRef = useDialogFocus(isOpen, onClose);

  if (!isOpen) return null;

  const loadPreview = async () => {
    setError("");
    setChecksum("");

    if (!startDate || !endDate || startDate > endDate) {
      setError("Choose a valid start and end date.");
      return;
    }

    setLoading(true);
    try {
      const result = await fetchReport(reportType, startDate, endDate);
      setReport(result);
      setCurrentStep(2);
    } catch (err) {
      setReport(null);
      setError(err instanceof Error ? err.message : "Could not load the report.");
    } finally {
      setLoading(false);
    }
  };

  const downloadCsv = async () => {
    setError("");
    if (!report || report.rows.length === 0) {
      setError("There are no transactions to export for this period.");
      return;
    }

    setLoading(true);
    try {
      const blob = new Blob(["\uFEFF", report.csv], {
        type: "text/csv;charset=utf-8",
      });
      const bytes = await blob.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const fileChecksum = Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `orbit-${reportType}-${startDate}-to-${endDate}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      setChecksum(fileChecksum);
      setCurrentStep(3);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not create the downloadable CSV."
      );
    } finally {
      setLoading(false);
    }
  };

  const setReportSelection = (value: ReportType) => {
    setReportType(value);
    setReport(null);
    setChecksum("");
    setError("");
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reports-wizard-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-black/10 bg-white text-neutral-900 shadow-2xl">
        <header className="flex shrink-0 items-center justify-between border-b border-black/10 bg-neutral-50/60 px-6 py-5">
          <div>
            <h2
              id="reports-wizard-title"
              className="text-base font-bold tracking-tight text-black"
            >
              Financial Reports
            </h2>
            <p className="mt-1 text-xs text-neutral-500">
              Reports contain records returned by your authenticated merchant
              API. Tax figures shown here are estimates.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-black"
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </header>

        <div className="flex-1 space-y-6 overflow-y-auto p-6">
          <SettledExportsPanel isOpen={isOpen} />

          <div className="flex items-center gap-3 text-xs font-medium text-neutral-500">
            {[1, 2, 3].map((step) => (
              <span
                key={step}
                className={`rounded-full px-3 py-1 ${
                  currentStep === step
                    ? "bg-black text-white"
                    : "bg-neutral-100"
                }`}
              >
                {step}.{" "}
                {step === 1
                  ? "Report settings"
                  : step === 2
                    ? "Preview"
                    : "Download"}
              </span>
            ))}
          </div>

          {currentStep === 1 && (
            <section className="space-y-5">
              <div>
                <label className="mb-2 block text-xs font-semibold">
                  Period
                </label>
                <div className="grid gap-3 sm:grid-cols-3">
                  <select
                    aria-label="Period type"
                    value={periodType}
                    onChange={(event) => {
                      setPeriodType(event.target.value as FiscalPeriodType);
                      setReport(null);
                    }}
                    className="rounded-lg border border-black/10 bg-white px-3 py-2 text-xs"
                  >
                    <option value="quarter">Quarter</option>
                    <option value="fiscal_year">Calendar year</option>
                    <option value="custom">Custom dates</option>
                  </select>

                  {periodType !== "custom" ? (
                    <select
                      aria-label="Fiscal year"
                      value={fiscalYear}
                      onChange={(event) => {
                        setFiscalYear(event.target.value);
                        setReport(null);
                      }}
                      className="rounded-lg border border-black/10 bg-white px-3 py-2 text-xs"
                    >
                      {Array.from({ length: 8 }, (_, index) =>
                        String(new Date().getFullYear() - index)
                      ).map((year) => (
                        <option key={year} value={year}>
                          {year}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <>
                      <input
                        aria-label="Start date"
                        type="date"
                        value={customStartDate}
                        onChange={(event) => {
                          setCustomStartDate(event.target.value);
                          setReport(null);
                        }}
                        className="rounded-lg border border-black/10 px-3 py-2 text-xs"
                      />
                      <input
                        aria-label="End date"
                        type="date"
                        value={customEndDate}
                        onChange={(event) => {
                          setCustomEndDate(event.target.value);
                          setReport(null);
                        }}
                        className="rounded-lg border border-black/10 px-3 py-2 text-xs"
                      />
                    </>
                  )}

                  {periodType === "quarter" && (
                    <select
                      aria-label="Fiscal quarter"
                      value={fiscalQuarter}
                      onChange={(event) => {
                        setFiscalQuarter(event.target.value);
                        setReport(null);
                      }}
                      className="rounded-lg border border-black/10 bg-white px-3 py-2 text-xs"
                    >
                      <option value="Q1">Q1</option>
                      <option value="Q2">Q2</option>
                      <option value="Q3">Q3</option>
                      <option value="Q4">Q4</option>
                    </select>
                  )}
                </div>
              </div>

              <div>
                <label className="mb-2 block text-xs font-semibold">
                  Report type
                </label>
                <select
                  aria-label="Report type"
                  value={reportType}
                  onChange={(event) =>
                    setReportSelection(event.target.value as ReportType)
                  }
                  className="w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-xs"
                >
                  <option value="revenue">Settled transactions</option>
                  <option value="disbursements">Compliance tax records</option>
                  <option value="payout_splits">Payout splits</option>
                </select>
                {reportType === "payout_splits" && (
                  <p className="mt-2 text-xs text-amber-800">
                    No payout-split export is available from the merchant API.
                    Selecting this option will not generate a report.
                  </p>
                )}
              </div>

              <div>
                <label className="mb-2 block text-xs font-semibold">
                  Tax jurisdiction
                </label>
                <select
                  aria-label="Tax jurisdiction"
                  value={jurisdiction}
                  onChange={(event) =>
                    setJurisdiction(event.target.value as TaxJurisdiction)
                  }
                  className="w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-xs"
                >
                  {Object.entries(JURISDICTION_INFO).map(([key, info]) => (
                    <option key={key} value={key}>
                      {info.label}
                    </option>
                  ))}
                </select>
                <p className="mt-2 text-xs text-neutral-500">
                  Tax reserve: estimated only, based on the selected
                  jurisdiction. It is not a saved tax-profile rate or a tax
                  withholding record.
                </p>
              </div>

              <button
                type="button"
                disabled={loading}
                onClick={loadPreview}
                className="inline-flex items-center gap-2 rounded-lg bg-black px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {loading ? <Loader2 size={14} className="animate-spin" /> : null}
                Load records from merchant API
                <ArrowRight size={14} />
              </button>
            </section>
          )}

          {currentStep === 2 && report && (
            <section className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-black/10 bg-neutral-50 p-4">
                  <div className="text-[11px] uppercase text-neutral-500">
                    API records
                  </div>
                  <div className="mt-1 font-mono text-xl font-bold">
                    {rows.length}
                  </div>
                </div>
                <div className="rounded-xl border border-black/10 bg-neutral-50 p-4">
                  <div className="text-[11px] uppercase text-neutral-500">
                    Amount returned by API
                  </div>
                  <div className="mt-1 font-mono text-xl font-bold">
                    {grossTotal.toFixed(2)} USDC
                  </div>
                </div>
                <div className="rounded-xl border border-black/10 bg-amber-50 p-4">
                  <div className="text-[11px] uppercase text-amber-800">
                    Estimated tax reserve
                  </div>
                  <div className="mt-1 font-mono text-xl font-bold text-amber-900">
                    {estimatedTax.toFixed(2)} USDC
                  </div>
                </div>
              </div>

              {reportType === "revenue" && (
                <p className="text-xs text-neutral-500">
                  Recorded network fees from the transaction export:{" "}
                  {feeTotal.toFixed(7)} USDC. Tax reserve is an estimate and is
                  not included as a transaction or withholding record.
                </p>
              )}

              <div className="relative">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400"
                />
                <input
                  aria-label="Search report records"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Search returned records"
                  className="w-full rounded-lg border border-black/10 py-2 pl-9 pr-3 text-xs"
                />
              </div>

              {rows.length === 0 ? (
                <p className="rounded-xl border border-dashed border-black/20 p-8 text-center text-sm text-neutral-500">
                  No transactions were returned for this period.
                </p>
              ) : (
                <div className="max-h-80 overflow-auto rounded-xl border border-black/10">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-neutral-50 text-neutral-500">
                      <tr>
                        <th className="p-3">Date</th>
                        <th className="p-3">Transaction / record</th>
                        <th className="p-3">Counterparty</th>
                        <th className="p-3 text-right">Amount</th>
                        {reportType === "revenue" && (
                          <th className="p-3 text-right">Recorded fee</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/5">
                      {filteredRows.map((row, index) => (
                        <tr key={`${rowHash(row)}-${index}`}>
                          <td className="whitespace-nowrap p-3">
                            {rowDate(row)}
                          </td>
                          <td className="max-w-56 truncate p-3 font-mono">
                            {rowHash(row) === "—"
                              ? row.tax_type ?? "Tax record"
                              : rowHash(row)}
                          </td>
                          <td className="max-w-48 truncate p-3 font-mono">
                            {rowCounterparty(row)}
                          </td>
                          <td className="whitespace-nowrap p-3 text-right font-mono">
                            {transactionAmount(row).toFixed(7)}
                          </td>
                          {reportType === "revenue" && (
                            <td className="whitespace-nowrap p-3 text-right font-mono">
                              {transactionFee(row).toFixed(7)}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {rows.length > 0 && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={downloadCsv}
                  className="inline-flex items-center gap-2 rounded-lg bg-black px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
                >
                  {loading ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <FileSpreadsheet size={14} />
                  )}
                  Download CSV
                  <Download size={14} />
                </button>
              )}
            </section>
          )}

          {currentStep === 3 && (
            <section className="space-y-4">
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
                The CSV was generated from the merchant API response.
              </div>
              <div className="break-all rounded-xl border border-black/10 bg-neutral-50 p-4">
                <div className="mb-2 text-xs font-semibold">SHA-256 of downloaded file</div>
                <code className="font-mono text-xs">{checksum}</code>
              </div>
              <p className="text-xs text-neutral-500">
                The checksum is calculated from the exact CSV bytes sent to the
                browser for download.
              </p>
            </section>
          )}

          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between border-t border-black/10 bg-neutral-50/60 px-6 py-4">
          <button
            type="button"
            onClick={() => {
              setError("");
              setCurrentStep((step) => (step > 1 ? ((step - 1) as 1 | 2) : 1));
            }}
            className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs text-neutral-600 hover:bg-neutral-100"
          >
            <ArrowLeft size={14} />
            Back
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3 py-2 text-xs text-neutral-600 hover:bg-neutral-100"
          >
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
