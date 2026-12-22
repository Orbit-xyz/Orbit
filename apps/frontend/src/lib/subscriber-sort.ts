import type { SubscriberRecord } from "../components/dashboard/dashboard-types";

type NextPullFields = Pick<
  SubscriberRecord,
  "status" | "nextPullDate" | "nextBillingAt" | "nextDunningRetryAt"
>;

const DAY_MS = 86_400_000;

/** Statuses that have no upcoming pull, so they always sort last. */
const NO_NEXT_PULL = new Set<SubscriberRecord["status"]>(["paused", "cancelled", "churned"]);

function parseIso(value: string | undefined): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/**
 * Reads a timestamp from the display label when no ISO date is available
 * (older records or demo data): "Due Now", "Retry Due Now", "In 12 days",
 * "Retry in 2d", or a formatted date such as "Jul 02, 2026".
 */
function parseLabel(label: string, now: number): number | null {
  const text = label.trim().toLowerCase();
  if (/\bdue now\b/.test(text) || text === "past due") return now;
  const relative = text.match(/\bin\s+(\d+)\s*(?:d|day|days)\b/);
  if (relative) return now + Number(relative[1]) * DAY_MS;
  return parseIso(label);
}

/**
 * Timestamp (ms) of a subscriber's next pull, or null when there is none.
 * Past-due vaults use their next dunning retry; others use the next billing date.
 */
export function nextPullTimestamp(record: NextPullFields, now: number = Date.now()): number | null {
  if (NO_NEXT_PULL.has(record.status)) return null;
  if (record.status === "past_due") {
    const retry = parseIso(record.nextDunningRetryAt);
    if (retry !== null) return retry;
  }
  return parseIso(record.nextBillingAt) ?? parseLabel(record.nextPullDate, now);
}

/**
 * Comparator for the Next Pull Date column. Ascending puts the soonest pull
 * first; records without a next pull sort last in both directions.
 */
export function compareNextPull(
  a: NextPullFields,
  b: NextPullFields,
  direction: "asc" | "desc",
  now: number = Date.now()
): number {
  const timeA = nextPullTimestamp(a, now);
  const timeB = nextPullTimestamp(b, now);
  if (timeA === null && timeB === null) return 0;
  if (timeA === null) return 1;
  if (timeB === null) return -1;
  return direction === "asc" ? timeA - timeB : timeB - timeA;
}
