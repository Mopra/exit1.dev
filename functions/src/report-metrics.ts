// ============================================================================
// REPORT READS (read only)
//
// One check over one range for the Reports page. Uptime and outages come from
// check_sla_daily, and from raw history for the days the rollup has not closed.
// Response times come from check_daily_summaries, and from raw history for the
// open days and the days with failures. The rules are in report-policy.ts.
//
// The closed days of a daily report are kept (report-metrics-cache.ts), so a tab
// that asks every hour reads them once a day. The rules are in
// report-days-policy.ts.
//
// Cost (dry runs 2027-01-02, one monitor): the closed days are 28 MB for 30 days
// and 71 MB for 90, plus about 6 MB per day with failures. The open part is 33 to
// 45 MB a call, most of it the uptime query with its two days of lookback.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { createBigQuery } from "./bigquery-client";
import { carryMsForFrequency } from "./sla-rollup-sql";
import { readRollupSettings } from "./sla-snapshot";
import { utcDayStart } from "./sla-time";
import {
  buildRawUptimeSql,
  buildSegmentRowsSql,
  planUptimeRead,
  rawRowToDailyRows,
  rawUptimeParams,
  toSlaDailyRow,
  uptimeTableParams,
  type UptimeSpan,
} from "./time-weighted-uptime-sql";
import { buildRawResponseSql, buildSummaryDaysSql, rawResponseParams, summaryDaysParams, type RawResponseRead } from "./report-sql";
import {
  buildReport,
  rawResponsePoint,
  reportUnit,
  sliceBounds,
  splitSummaryDays,
  utcDaysIn,
  type Report,
  type ReportWindow,
  type ResponsePoint,
} from "./report-policy";
import { closedResponsePoints, cutDays, joinDays, planKeptDays, type TableDays } from "./report-days-policy";
import { readKeptDays, storeKeptDays } from "./report-metrics-cache";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const bigquery = createBigQuery();

type Row = Record<string, unknown>;

/**
 * The window must already be inside the account's plan (resolveReportWindow): the
 * tables keep every account's rows for the longest plan.
 *
 * Throws when a query fails: an error beats a figure that misses part of the range.
 */
export async function getReport(
  websiteId: string,
  userId: string,
  window: ReportWindow,
  opts: { timeZone: string; checkFrequency: unknown; nowMs: number },
): Promise<Report> {
  const report = (rows: Parameters<typeof buildReport>[0]["rows"], points: ResponsePoint[]) =>
    buildReport({ window, timeZone: opts.timeZone, nowMs: opts.nowMs, rows, points });
  if (window.endMs <= window.startMs) return report([], []);

  const completeThrough = await readCompleteThrough();
  const { table, raw } = planUptimeRead([window.startMs], window.endMs, opts.nowMs, completeThrough);
  const openUptime = raw ? readOpenDays(websiteId, userId, raw, opts.checkFrequency) : [];
  if (reportUnit(window) === "hour") {
    const [tableRows, rawRows, points] = await Promise.all([
      table ? readClosedDays(websiteId, userId, table) : [],
      openUptime,
      readHourlyResponses(websiteId, userId, window, opts.timeZone),
    ]);
    return report([...tableRows, ...rawRows], points);
  }

  // The closed days are only worth keeping when the range goes on after them: that is a tab which asks again.
  const closedEndMs = completeThrough ? utcDayStart(completeThrough) + DAY_MS : null;
  const [closed, rawRows, openPoints] = await Promise.all([
    table ? readTableDays(websiteId, userId, table, { closedEndMs, keep: raw !== null, nowMs: opts.nowMs }) : { rows: [], points: [] },
    openUptime,
    raw ? readDailyResponses(websiteId, userId, utcDaysIn(raw.startMs, window.endMs)) : [],
  ]);
  return report([...closed.rows, ...rawRows], [...closed.points, ...openPoints]);
}

interface ClosedDays {
  rows: TableDays["rows"];
  points: ResponsePoint[];
}

/** The closed days, from what was kept as far as that goes. `closedEndMs` null: the rollup state is unknown, so nothing is kept. */
async function readTableDays(
  websiteId: string,
  userId: string,
  span: UptimeSpan,
  opts: { closedEndMs: number | null; keep: boolean; nowMs: number },
): Promise<ClosedDays> {
  const { closedEndMs, nowMs } = opts;
  if (closedEndMs !== null) {
    const { base, missing } = planKeptDays(await readKeptDays(userId, websiteId), span, closedEndMs, nowMs);
    if (base) {
      const days = missing ? joinDays(base.days, await queryTableDays(websiteId, userId, missing)) : base.days;
      const asked = cutDays(days, span);
      const points = closedResponsePoints(asked);
      if (points) {
        if (missing) await storeKeptDays(userId, websiteId, { startMs: base.startMs, endMs: missing.endMs, readAtMs: nowMs, days });
        return { rows: asked.rows, points };
      }
    }
  }
  const days = await queryTableDays(websiteId, userId, span);
  if (closedEndMs === span.endMs && opts.keep) {
    await storeKeptDays(userId, websiteId, { ...span, readAtMs: nowMs, days });
  }
  return { rows: days.rows, points: closedResponsePoints(days)! };
}

async function queryTableDays(websiteId: string, userId: string, span: UptimeSpan): Promise<TableDays> {
  const [rows, { points, reread }] = await Promise.all([
    readClosedDays(websiteId, userId, span),
    readSummaryDays(websiteId, userId, span),
  ]);
  return { rows, summaries: points, reread, rereadPoints: await readDailyResponses(websiteId, userId, reread) };
}

async function readClosedDays(websiteId: string, userId: string, span: UptimeSpan) {
  // The last day is inclusive and the end is not: a midnight belongs to the day before it.
  const [rows] = await bigquery.query({
    query: buildSegmentRowsSql(),
    ...uptimeTableParams([websiteId], userId, span.startMs, span.endMs - 1),
  });
  return (rows as Row[]).map(toSlaDailyRow);
}

async function readOpenDays(websiteId: string, userId: string, span: UptimeSpan, checkFrequency: unknown) {
  const carry = [{ website_id: websiteId, carry_ms: carryMsForFrequency(checkFrequency) }];
  const [rows] = await bigquery.query({
    query: buildRawUptimeSql(),
    ...rawUptimeParams([websiteId], userId, span.startMs, span.endMs, carry),
  });
  return (rows as Row[]).flatMap((row) => rawRowToDailyRows(row, span.startMs));
}

const readHourlyResponses = (websiteId: string, userId: string, window: ReportWindow, timeZone: string): Promise<ResponsePoint[]> =>
  readRawResponses(websiteId, userId, {
    anchorMs: sliceBounds(window, "hour", timeZone)[0].fullStartMs,
    slotMs: HOUR_MS,
    startMs: window.startMs,
    endMs: window.endMs,
    days: utcDaysIn(window.startMs, window.endMs),
  });

/** One point per listed UTC day that has raw rows. The days must be in order. */
async function readDailyResponses(websiteId: string, userId: string, days: string[]): Promise<ResponsePoint[]> {
  if (days.length === 0) return [];
  return readRawResponses(websiteId, userId, {
    anchorMs: utcDayStart(days[0]),
    slotMs: DAY_MS,
    startMs: utcDayStart(days[0]),
    endMs: utcDayStart(days[days.length - 1]) + DAY_MS,
    days,
  });
}

async function readSummaryDays(websiteId: string, userId: string, span: UptimeSpan) {
  const [rows] = await bigquery.query({
    query: buildSummaryDaysSql(),
    ...summaryDaysParams(websiteId, userId, span.startMs, span.endMs - 1),
  });
  return splitSummaryDays(rows as Row[]);
}

async function readRawResponses(websiteId: string, userId: string, read: RawResponseRead): Promise<ResponsePoint[]> {
  const [rows] = await bigquery.query({ query: buildRawResponseSql(), ...rawResponseParams(websiteId, userId, read) });
  return (rows as Row[]).map((row) => rawResponsePoint(row, read));
}

/** The last UTC day the rollup closed. Null when unknown: planUptimeRead then reads two days from raw history. */
async function readCompleteThrough(): Promise<string | null> {
  try {
    return (await readRollupSettings())?.completeThrough ?? null;
  } catch (error) {
    logger.warn("[report] Could not read the rollup state", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
