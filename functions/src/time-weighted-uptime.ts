// ============================================================================
// TIME-WEIGHTED UPTIME (read only)
//
// The uptime % behind badges, status pages and the public API's uptime30d.
// Reads check_sla_daily, which the VPS cron (sla-rollup.ts) fills for every
// check at 02:10, 08:10, 14:10 and 20:10 UTC. See time-weighted-uptime-sql.ts
// for the rules.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { firestore } from "./init";
import { createBigQuery } from "./bigquery-client";
import { carryMsForFrequency, SLA_DEFAULT_CARRY_MS, type CarryEntry } from "./sla-rollup-sql";
import { capWebsiteIds, chunkIds, MAX_SUMMARY_WEBSITES, rawFallbackStart, SUMMARY_QUERY_CHUNK } from "./summary-batching";
import {
  buildDailyUptimeSql,
  buildRawUptimeSql,
  buildUptimeTotalsSql,
  rawUptimeParams,
  splitRawUptimeByDay,
  toTimeWeightedUptime,
  unknownUptime,
  uptimeTableParams,
  uptimeWindowStart,
  type DailyUptime,
  type TimeWeightedUptime,
} from "./time-weighted-uptime-sql";

const bigquery = createBigQuery();

const MAX_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

// Checks the raw fallback just measured nothing for (`userId|websiteId` to
// expiry), so an idle check is not scanned for again on every refresh. One hour
// at most: a brand-new check whose first probe has not landed looks the same.
const NOTHING_MEASURED_TTL_MS = 60 * 60 * 1000;
const NOTHING_MEASURED_MAX = 20_000;
const nothingMeasuredUntil = new Map<string, number>();
const cacheKey = (userId: string, websiteId: string) => `${userId}|${websiteId}`;

type Row = Record<string, unknown>;

export interface UptimeResult {
  /** Every requested id; uptimePercentage is null when unknown. */
  uptime: Map<string, TimeWeightedUptime>;
  /**
   * Checks a query failed for: unknown because we could not look, not because
   * there is no data. Keep their answer for UPTIME_RETRY_TTL_MS at most.
   */
  incomplete: Set<string>;
}

export interface DailyUptimeResult {
  /** websiteId -> 'YYYY-MM-DD' -> measured time. Checks and days without a rollup row are absent. */
  days: Map<string, Map<string, DailyUptime>>;
  /** As in UptimeResult. */
  incomplete: Set<string>;
}

/**
 * The 30-day uptime shown on badges, status pages and as uptime30d: 30 UTC days,
 * today included. One function, so those always cover the same days.
 */
export async function getLast30DaysUptime(websiteIds: string[], userId: string): Promise<UptimeResult> {
  const now = Date.now();
  return getTimeWeightedUptime(websiteIds, userId, uptimeWindowStart(30, now), now);
}

/** Time-weighted uptime per check over the UTC days from startMs to endMs. Never throws on a failed query. */
export async function getTimeWeightedUptime(
  websiteIds: string[],
  userId: string,
  startMs: number,
  endMs: number = Date.now(),
): Promise<UptimeResult> {
  const uptime = new Map(websiteIds.map((id) => [id, unknownUptime(id)]));
  const { tableRows, rawRows, incomplete } = await readUptimeRows(buildUptimeTotalsSql(), websiteIds, userId, startMs, endMs);
  for (const row of [...tableRows, ...rawRows]) uptime.set(String(row.website_id), toTimeWeightedUptime(row));
  return { uptime, incomplete };
}

/** The same figures per UTC day. */
export async function getDailyTimeWeightedUptime(
  websiteIds: string[],
  userId: string,
  startMs: number,
  endMs: number = Date.now(),
): Promise<DailyUptimeResult> {
  const out = new Map<string, Map<string, DailyUptime>>();
  const { tableRows, rawRows, rawStartMs, incomplete } = await readUptimeRows(buildDailyUptimeSql(), websiteIds, userId, startMs, endMs);
  for (const row of tableRows) {
    const id = String(row.website_id);
    let days = out.get(id);
    if (!days) out.set(id, (days = new Map()));
    days.set(String(row.day), { upMs: Number(row.up_ms) || 0, downMs: Number(row.down_ms) || 0 });
  }
  for (const row of rawRows) {
    const days = splitRawUptimeByDay(row, rawStartMs);
    if (days.size > 0) out.set(String(row.website_id), days);
  }
  return { days: out, incomplete };
}

/** One table read, plus one raw read for the checks the table has no row for. */
async function readUptimeRows(
  tableSql: string,
  websiteIds: string[],
  userId: string,
  startMs: number,
  endMs: number,
): Promise<{ tableRows: Row[]; rawRows: Row[]; rawStartMs: number; incomplete: Set<string> }> {
  const now = Date.now();
  const start = Math.max(startMs, now - MAX_LOOKBACK_MS);
  // The rollup rewrites yesterday and today, so a check without any row can
  // only have history from those two days.
  const rawStartMs = rawFallbackStart(start, now);
  const { ids, notice } = capWebsiteIds([...new Set(websiteIds)], MAX_SUMMARY_WEBSITES);
  if (notice) logger.warn("[time-weighted-uptime] Too many website ids; the rest report unknown", notice);

  let tableRows: Row[];
  try {
    const chunks = await Promise.all(
      chunkIds(ids, SUMMARY_QUERY_CHUNK).map(async (chunk) => {
        const [rows] = await bigquery.query({ query: tableSql, ...uptimeTableParams(chunk, userId, start, endMs) });
        return rows as Row[];
      }),
    );
    tableRows = chunks.flat();
  } catch (error) {
    logger.warn("[time-weighted-uptime] check_sla_daily read failed; every check reports unknown", {
      checks: ids.length,
      error: (error as Error)?.message ?? String(error),
    });
    return { tableRows: [], rawRows: [], rawStartMs, incomplete: new Set(ids) };
  }

  const found = new Set(tableRows.map((row) => String(row.website_id)));
  const missing = ids.filter((id) => !found.has(id) && (nothingMeasuredUntil.get(cacheKey(userId, id)) ?? 0) <= now);
  if (missing.length === 0 || rawStartMs >= endMs) return { tableRows, rawRows: [], rawStartMs, incomplete: new Set() };

  try {
    const rawRows = await readRawRows(missing, userId, rawStartMs, endMs);
    const measured = new Set(rawRows.map(toTimeWeightedUptime).filter((u) => u.uptimePercentage !== null).map((u) => u.websiteId));
    if (nothingMeasuredUntil.size > NOTHING_MEASURED_MAX) nothingMeasuredUntil.clear();
    for (const id of missing) {
      if (!measured.has(id)) nothingMeasuredUntil.set(cacheKey(userId, id), now + NOTHING_MEASURED_TTL_MS);
    }
    return { tableRows, rawRows, rawStartMs, incomplete: new Set() };
  } catch (error) {
    // The checks the table did answer for are still good.
    logger.warn("[time-weighted-uptime] Raw fallback failed; those checks report unknown", {
      missing: missing.length,
      error: (error as Error)?.message ?? String(error),
    });
    return { tableRows, rawRows: [], rawStartMs, incomplete: new Set(missing) };
  }
}

/** One query for all ids: bytes scanned depend on the days, not on the ids. */
async function readRawRows(ids: string[], userId: string, startMs: number, endMs: number): Promise<Row[]> {
  const carry = await loadCarry(ids);
  const [rows] = await bigquery.query({ query: buildRawUptimeSql(), ...rawUptimeParams(ids, userId, startMs, endMs, carry) });
  return rows as Row[];
}

/** Longer carry for checks slower than hourly, as in the rollup. One read per id. */
async function loadCarry(ids: string[]): Promise<CarryEntry[]> {
  const refs = ids.map((id) => firestore.collection("checks").doc(id));
  const snaps = await firestore.getAll(...refs, { fieldMask: ["checkFrequency"] });
  return snaps
    .map((s) => ({ website_id: s.id, carry_ms: carryMsForFrequency(s.get("checkFrequency")) }))
    .filter((c) => c.carry_ms > SLA_DEFAULT_CARRY_MS);
}
