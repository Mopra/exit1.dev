// ============================================================================
// REPORT ROLLUP (VPS cron `reportRollup`, 02:25, 08:25, 14:25, 20:25 UTC)
//
// Builds checks.check_report_daily from check_history_new for the Reports
// page: complete days that are at least 2 h old and not yet complete, then
// today up to the run's cut. One MERGE per day. Then records the cut as
// `factsThrough` in system_settings/report_rollup.
//
// In the other hours hourly-rollup.ts writes the same table and moves
// `factsThrough`, never `completeThrough`.
//
// Its own job, table and settings doc, so a failure here cannot reach the SLA
// rollup, SLA mail, alerts or the checks.
//
// Imported by the VPS runner (vps/src/cron.ts), so no Cloud Function
// definitions here.
//
// Cost (measured 2027-01-01): 94 MB per complete day of check_history_new, 56
// to 90 MB for a partial one. 5 MERGEs a day = about 0.4 GB a day, 12 GB a
// month. Firestore: about 160 reads (slow checks) and 1 write per run.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { firestore } from "./init";
import { createBigQuery } from "./bigquery-client";
import { CONFIG } from "./config";
import {
  REPORT_DAILY_SCHEMA,
  REPORT_DATASET_ID,
  REPORT_TABLE_EXPIRATION_MS,
  REPORT_TABLE_ID,
  buildReportRollupMergeSql,
  buildReportRollupSelectSql,
  reportRollupParams,
} from "./report-rollup-sql";
import { buildCarryList, type RollupDayResult } from "./sla-rollup";
import { SLA_DAY_COMPLETE_MARGIN_MS, planRollupDays } from "./sla-rollup-plan";
import type { CarryEntry } from "./sla-rollup-sql";
import { utcDay, utcDayStart } from "./sla-time";

const bigquery = createBigQuery();

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
/** How far before its day a rollup reads. */
const LOOKBACK_MS = 2 * DAY_MS;
const MAX_BACKFILL_DAYS = 31;

export const REPORT_ROLLUP_SETTINGS_DOC = "system_settings/report_rollup";

export interface ReportRollupSettings {
  /**
   * How far check_report_daily has got, UTC ms. Days before it can be missing:
   * those from before the first run or the backfill, and those skipped after a
   * stop longer than the healing days (logged as an error).
   */
  factsThrough: number;
  /** Last UTC day written to its end and old enough to never change. */
  completeThrough: string | null;
  ranAt: number;
}

export async function readReportRollupSettings(): Promise<ReportRollupSettings | null> {
  const snap = await firestore.doc(REPORT_ROLLUP_SETTINGS_DOC).get();
  const data = snap.data() as Partial<ReportRollupSettings> | undefined;
  return typeof data?.factsThrough === "number" ? (data as ReportRollupSettings) : null;
}

/**
 * The message alone. A Google API error carries the whole request, access token
 * included, and every caller prints what it catches.
 */
export const messageOnly = (error: unknown): Error => new Error((error as Error)?.message ?? String(error));

let tableReady = false;

/** Creates check_report_daily if it does not exist. Partitioned by day, clustered by user and check. */
async function ensureReportTable(): Promise<void> {
  if (tableReady) return;
  const table = bigquery.dataset(REPORT_DATASET_ID).table(REPORT_TABLE_ID);
  const [exists] = await table.exists();
  if (!exists) {
    try {
      await table.create({
        schema: { fields: REPORT_DAILY_SCHEMA },
        timePartitioning: { type: "DAY", field: "day", expirationMs: String(REPORT_TABLE_EXPIRATION_MS) },
        clustering: { fields: ["user_id", "website_id"] },
      });
      logger.info(`Created report table ${REPORT_DATASET_ID}.${REPORT_TABLE_ID}`);
    } catch (error) {
      // 409: a backfill or the other VPS created it in the same moment.
      if ((error as { code?: unknown })?.code !== 409) throw error;
    }
  }
  tableReady = true;
}

/** Writes one UTC day, covering [dayStart, cut). dryRun only asks what the SELECT would read. */
export async function rollupReportDay(
  dayStartMs: number,
  cutMs: number,
  carry: CarryEntry[],
  opts: { dryRun?: boolean; rawIsWhole?: boolean; jobTimeoutMs?: number } = {},
): Promise<RollupDayResult> {
  const { params, types } = reportRollupParams(dayStartMs, cutMs, carry, { rawIsWhole: opts.rawIsWhole });
  const day = utcDay(dayStartMs);
  if (opts.dryRun) {
    const [job] = await bigquery.createQueryJob({ query: buildReportRollupSelectSql(), params, types, dryRun: true });
    return { day, cutMs, bytesBilled: 0, bytesProcessed: Number(job.metadata?.statistics?.totalBytesProcessed ?? 0), rows: null };
  }
  await ensureReportTable();
  const [job] = await bigquery.createQueryJob({ query: buildReportRollupMergeSql(), params, types, jobTimeoutMs: opts.jobTimeoutMs });
  await job.getQueryResults();
  const [meta] = await job.getMetadata();
  const stats = meta?.statistics?.query ?? {};
  const result: RollupDayResult = {
    day,
    cutMs,
    bytesBilled: Number(stats.totalBytesBilled ?? 0),
    bytesProcessed: Number(stats.totalBytesProcessed ?? 0),
    rows: stats.numDmlAffectedRows !== undefined ? Number(stats.numDmlAffectedRows) : null,
  };
  logger.info("[report] rollup day", result);
  return result;
}

/**
 * A stop longer than the healing days leaves days that no run will ever write.
 * Says so once per run until a run gets through, with what repairs it.
 */
function reportSkippedDays(completeThrough: string | null, firstPlannedMs: number): void {
  if (!completeThrough) return;
  const first = utcDayStart(completeThrough) + DAY_MS;
  if (first >= firstPlannedMs) return;
  const skipped: string[] = [];
  for (let d = first; d < firstPlannedMs; d += DAY_MS) skipped.push(utcDay(d));
  logger.error("[report] rollup was stopped too long, days skipped", {
    days: skipped,
    repair: `node scripts/report-backfill.mjs --start ${skipped[0]} --end ${skipped[skipped.length - 1]} --apply`,
  });
}

/** The whole cron job. */
export async function runReportRollup(nowMs: number = Date.now()): Promise<{ days: RollupDayResult[]; factsThrough: number }> {
  try {
    const cutMs = Math.floor(nowMs / MIN_MS) * MIN_MS;
    let completeThrough = (await readReportRollupSettings())?.completeThrough ?? null;
    const plan = planRollupDays(cutMs, completeThrough);
    if (plan.length > 0) reportSkippedDays(completeThrough, plan[0].dayStartMs);
    const carry = await buildCarryList();

    // One after the other, and a failure throws before the settings are
    // written, so factsThrough never passes a planned day that failed.
    const days: RollupDayResult[] = [];
    for (const d of plan) {
      days.push(await rollupReportDay(d.dayStartMs, d.cutMs, carry));
      if (d.complete) completeThrough = utcDay(d.dayStartMs);
    }

    const next: ReportRollupSettings = { factsThrough: cutMs, completeThrough, ranAt: Date.now() };
    await firestore.doc(REPORT_ROLLUP_SETTINGS_DOC).set(next, { merge: true });
    logger.info("[report] rollup done", {
      days: days.map((d) => d.day),
      bytesBilled: days.reduce((sum, d) => sum + d.bytesBilled, 0),
    });
    return { days, factsThrough: cutMs };
  } catch (error) {
    throw messageOnly(error);
  }
}

/**
 * One-off backfill: complete days from startDay to endDay, both included
 * ('YYYY-MM-DD'), at most 31 per call. dryRun writes and creates nothing.
 * onDay runs after each day; when it throws, the backfill stops there.
 *
 * Past the shortest plan's retention raw history is purged up to a moment
 * inside a day. A check whose rows were cut has nothing before that day, and is
 * left out of it: no outage start is invented, and a row written while the
 * history was whole is not replaced (see @rawIsWhole).
 *
 * Does not touch the settings doc: that one belongs to the cron job.
 */
export async function backfillReportRollup(
  startDay: string,
  endDay: string,
  opts: { dryRun?: boolean; nowMs?: number; onDay?: (result: RollupDayResult) => void } = {},
): Promise<{ days: RollupDayResult[]; bytesBilled: number; bytesProcessed: number }> {
  const start = utcDayStart(startDay);
  const end = utcDayStart(endDay);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error("startDay and endDay must be YYYY-MM-DD, start <= end");
  if ((end - start) / DAY_MS + 1 > MAX_BACKFILL_DAYS) throw new Error(`Backfill at most ${MAX_BACKFILL_DAYS} days per call`);
  const now = opts.nowMs ?? Date.now();
  if (end + DAY_MS + SLA_DAY_COMPLETE_MARGIN_MS > now) throw new Error("endDay must be a complete day at least 2 hours old");

  try {
    const carry = await buildCarryList();
    const days: RollupDayResult[] = [];
    const wholeFrom = now - CONFIG.getHistoryRetentionDaysForTier("free") * DAY_MS + LOOKBACK_MS;
    for (let d = start; d <= end; d += DAY_MS) {
      try {
        const result = await rollupReportDay(d, d + DAY_MS, carry, { dryRun: opts.dryRun, rawIsWhole: d >= wholeFrom });
        days.push(result);
        opts.onDay?.(result);
      } catch (error) {
        throw new Error(`${utcDay(d)}: ${messageOnly(error).message}`);
      }
    }
    return {
      days,
      bytesBilled: days.reduce((sum, d) => sum + d.bytesBilled, 0),
      bytesProcessed: days.reduce((sum, d) => sum + d.bytesProcessed, 0),
    };
  } catch (error) {
    throw messageOnly(error);
  }
}
