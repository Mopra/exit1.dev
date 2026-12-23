/**
 * Time-weighted uptime for the public status pages (exit1.dev/status).
 * Pure, so the rules are testable without BigQuery or Firestore.
 *
 * Uptime = up / (up + down), as on badges and customer status pages, built by
 * the same classifier (buildRollupSelectSql). The one difference: a 4xx answer
 * is a refused probe here (public-monitor-blocked.ts), so its time is blocked,
 * not down. So is a failure in a listed period (public-monitor-blocked-periods.ts).
 * check_sla_daily only knows the firewall blocks, and its segments do not say
 * why a check was down, so these pages cannot read their figures from it:
 * homebrew.sh (429) would be published as down.
 *
 * Time is measured up to the moment the daily summaries were last built (02:00
 * and 14:00 UTC), not up to now. The bars and check counts move at that moment
 * anyway, so the uptime adds no page writes of its own, and the refresh runs in
 * between need no history scan at all.
 */
import { floorUptime } from "./badge-svg";
import { WAF_BLOCK_ERROR_PREFIXES, type PublicDay } from "./public-monitor-blocked";
import { PUBLIC_BLOCKED_PERIODS } from "./public-monitor-blocked-periods";
import { buildRollupSelectSql, SLA_HISTORY_TABLE, type CarryEntry } from "./sla-rollup-sql";
import { SLA_DAY_COMPLETE_MARGIN_MS } from "./sla-rollup-plan";
import { utcDay, utcDayStart } from "./sla-time";
import {
  rawUptimeParams,
  splitRawUptimeByDay,
  uptimePercentage,
  uptimeWindowStart,
  type DailyUptime,
} from "./time-weighted-uptime-sql";

/**
 * The oldest day a page shows is this many days before today (61 UTC days with
 * today). check_daily_summaries and the history hold far more, but a page about
 * another company must not start showing older downtime because of that. Same
 * span as PAGE_HISTORY_DAYS on customer status pages (status-pages.ts).
 */
export const PUBLIC_HISTORY_DAYS = 60;

/** UTC midnight of the oldest day a page shows. */
export const publicHistoryStart = (nowMs: number): number => uptimeWindowStart(PUBLIC_HISTORY_DAYS + 1, nowMs);

/** The bars: one row per check per day, never from before the oldest day shown. */
export function buildPublicSummarySql(): string {
  return `
SELECT website_id, day, total_checks, offline_checks, has_issues, avg_response_time, aggregated_at
FROM \`exit1-dev.checks.check_daily_summaries\`
WHERE website_id IN UNNEST(@websiteIds)
  AND user_id = @userId
  AND day >= DATE(@startDate)
  AND day <= DATE(@endDate)
ORDER BY website_id, day ASC`;
}

export const publicSummaryParams = (websiteIds: string[], userId: string, nowMs: number) => ({
  websiteIds,
  userId,
  startDate: new Date(publicHistoryStart(nowMs)),
  endDate: new Date(nowMs),
});

/** Read back to just before an open outage's first failed probe. */
const OPEN_OUTAGE_MARGIN_MS = 60 * 1000;

type StoredOutage = { startedAt: number; ongoing: boolean };

/**
 * Where the shared outage read starts: `lookbackMs` ago, but never before the
 * oldest day shown, or at the start of an outage a page already shows as open.
 */
export function outageReadStart(stored: StoredOutage[], lookbackMs: number, nowMs: number): number {
  let start = Math.max(nowMs - lookbackMs, publicHistoryStart(nowMs));
  for (const o of stored) if (o.ongoing) start = Math.min(start, o.startedAt - OPEN_OUTAGE_MARGIN_MS);
  return start;
}

/**
 * The part of that read one page may use. The read covers every check, so an
 * outage open for over 60 days on one page would otherwise bring up outages
 * from before the oldest day shown on all the others.
 */
export function pageOutageWindow(stored: StoredOutage[], readStartMs: number, nowMs: number): number {
  return Math.max(readStartMs, outageReadStart(stored, Infinity, nowMs));
}

/** What one check measured on one UTC day. */
export interface PublicDayMeasure extends DailyUptime {
  /** Refused probes (firewall block, 4xx or a listed period), as rows. They leave the bar's check count. */
  refused: number;
}

export type PublicDayMeasures = Map<string, PublicDayMeasure>;

export const measureKey = (websiteId: string, day: string): string => `${websiteId}|${day}`;

// The row was measured in a listed period of its check, both ends included.
const IN_BLOCKED_PERIOD = `EXISTS(SELECT 1 FROM UNNEST(@blockedPeriods) b
          WHERE b.check_id = website_id AND UNIX_MILLIS(timestamp) BETWEEN b.start_ms AND b.end_ms)`;

// The classifier knows a block by its error text, so a 4xx row gets one, and so
// does a row in a listed period. It reads the text on failed rows only, so a
// probe that got through stays up. A row keeps its state until the next row,
// so the last failure in a period is blocked past the end, not down. Which
// rows count as failures at all stays the classifier's call. The time bounds
// are in the rollup SQL around this and still prune partitions.
const PUBLIC_HISTORY = `(
      SELECT website_id, user_id, timestamp, status, confirmed, maintenance,
        IF(status_code BETWEEN 400 AND 499 OR ${IN_BLOCKED_PERIOD}, @refusedError, error) AS error
      FROM ${SLA_HISTORY_TABLE}
      WHERE user_id = @userId AND website_id IN UNNEST(@ids)
    )`;

/** One row per check over [dayStart, cut): its non-up segments and its refused probes per day. */
export function buildPublicUptimeSql(): string {
  return `
SELECT t.website_id, t.covered_to_ms, t.segments, r.refused
FROM (${buildRollupSelectSql().replaceAll(SLA_HISTORY_TABLE, PUBLIC_HISTORY)}
) t
LEFT JOIN (
  SELECT website_id, ARRAY_AGG(STRUCT(day, n)) AS refused
  FROM (
    SELECT website_id, FORMAT_DATE('%F', DATE(timestamp)) AS day, COUNT(*) AS n
    FROM ${SLA_HISTORY_TABLE}
    WHERE user_id = @userId AND website_id IN UNNEST(@ids)
      AND timestamp >= @dayStart AND timestamp < @cut
      AND status = 'offline'
      AND (status_code BETWEEN 400 AND 499
        OR ${IN_BLOCKED_PERIOD}
        OR EXISTS(SELECT 1 FROM UNNEST(@wafPrefixes) p WHERE STARTS_WITH(error, p)))
    GROUP BY website_id, day
  )
  GROUP BY website_id
) r ON r.website_id = t.website_id`;
}

export function publicUptimeParams(ids: string[], userId: string, startMs: number, cutMs: number, carry: CarryEntry[]) {
  const { params, types } = rawUptimeParams(ids, userId, startMs, cutMs, carry);
  return {
    params: {
      ...params,
      refusedError: WAF_BLOCK_ERROR_PREFIXES[0],
      blockedPeriods: PUBLIC_BLOCKED_PERIODS.map((p) => ({ check_id: p.checkId, start_ms: p.startMs, end_ms: p.endMs })),
    },
    types: {
      ...types,
      refusedError: "STRING",
      blockedPeriods: [{ check_id: "STRING", start_ms: "INT64", end_ms: "INT64" }],
    },
  };
}

/** Result rows of buildPublicUptimeSql, split into UTC days. */
export function readPublicUptimeRows(rows: Array<Record<string, unknown>>, startMs: number): PublicDayMeasures {
  const out: PublicDayMeasures = new Map();
  for (const row of rows) {
    const id = String(row.website_id);
    for (const [day, time] of splitRawUptimeByDay(row, startMs)) out.set(measureKey(id, day), { ...time, refused: 0 });
    for (const r of (row.refused as Array<{ day: string; n: number }> | null) ?? []) {
      const key = measureKey(id, r.day);
      out.set(key, { upMs: 0, downMs: 0, ...out.get(key), refused: Number(r.n) || 0 });
    }
  }
  return out;
}

/** What a process already measured for one owner. */
export interface PublicUptimeCache {
  fromMs: number;
  cutMs: number;
  ids: ReadonlySet<string>;
  days: PublicDayMeasures;
}

/**
 * The UTC midnight to scan history from, or null when the cache already holds
 * the answer. A day that ended 2 h before the cached cut never changes, so
 * only later days are read again. A check the cache has not seen (just made
 * public) needs the whole window.
 */
export function uptimeScanStart(
  cache: PublicUptimeCache | undefined,
  ids: string[],
  fromMs: number,
  cutMs: number,
): number | null {
  if (!cache || cache.fromMs > fromMs || cache.cutMs > cutMs || ids.some((id) => !cache.ids.has(id))) return fromMs;
  if (cache.cutMs === cutMs) return null;
  return Math.max(fromMs, utcDayStart(utcDay(cache.cutMs - SLA_DAY_COMPLETE_MARGIN_MS)));
}

/** The cache after a scan from `scanStartMs`: older days as they were, later days replaced. */
export function mergeUptimeScan(
  cache: PublicUptimeCache | undefined,
  scanned: PublicDayMeasures,
  scanStartMs: number,
  ids: string[],
  fromMs: number,
  cutMs: number,
): PublicUptimeCache {
  const days: PublicDayMeasures = new Map();
  const firstDay = utcDay(fromMs);
  const scanDay = utcDay(scanStartMs);
  for (const [key, value] of cache?.days ?? []) {
    const day = key.slice(key.lastIndexOf("|") + 1);
    if (day >= firstDay && day < scanDay) days.set(key, value);
  }
  for (const [key, value] of scanned) days.set(key, value);
  return { fromMs, cutMs, ids: new Set(ids), days };
}

/** Uptime % as published: rounded down, null when nothing was measured. */
export const publicUptime = (upMs: number, downMs: number): number | null =>
  floorUptime(uptimePercentage(upMs, downMs));

/** A bar with the time behind it. The time stays out of Firestore: it moves on every rebuild. */
export interface MeasuredDay {
  bar: PublicDay;
  time: DailyUptime;
}

/** Uptime over the bars that start at or after `sinceMs`. A grey bar counts for nothing. */
export function uptimeSince(days: MeasuredDay[], sinceMs: number): number | null {
  let upMs = 0;
  let downMs = 0;
  for (const { bar, time } of days) {
    if (bar.day < sinceMs || bar.status === "unknown") continue;
    upMs += time.upMs;
    downMs += time.downMs;
  }
  return publicUptime(upMs, downMs);
}

/**
 * The measured part of a stored page doc, for a run that could not measure:
 * publishing it again beats overwriting a good page with "unknown". Null when
 * the page has none yet, or when they were measured on another check: a slug
 * outlives the check behind it.
 */
export function storedMeasurement<Stats>(
  stored: Record<string, unknown> | undefined,
  checkId: string,
): { heartbeat: PublicDay[]; stats: Stats; daysWithData: number } | null {
  if (!stored || stored.checkId !== checkId || !Array.isArray(stored.heartbeat) || typeof stored.stats !== "object" || !stored.stats) return null;
  return {
    heartbeat: stored.heartbeat as PublicDay[],
    stats: stored.stats as Stats,
    daysWithData: typeof stored.daysWithData === "number" ? stored.daysWithData : 0,
  };
}
