// ============================================================================
// REPORT READS (read only)
//
// One check over one range for the Reports page. Uptime and outages come from
// check_sla_daily, and from raw history for the days the rollup has not closed.
// Response times come from check_daily_summaries, and from raw history for the
// open days and the days with failures. The rules are in report-policy.ts.
//
// Cost: see the figures in report-sql.ts and report-policy.ts.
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
  planResponseRead,
  rawResponsePoint,
  reportUnit,
  sliceBounds,
  splitSummaryDays,
  utcDaysIn,
  type Report,
  type ReportWindow,
  type ResponsePoint,
} from "./report-policy";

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

  const { table, raw } = planUptimeRead([window.startMs], window.endMs, opts.nowMs, await readCompleteThrough());
  const [tableRows, rawRows, points] = await Promise.all([
    table ? readClosedDays(websiteId, userId, table) : [],
    raw ? readOpenDays(websiteId, userId, raw, opts.checkFrequency) : [],
    readResponses(websiteId, userId, window, opts.timeZone, raw),
  ]);
  return report([...tableRows, ...rawRows], points);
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

async function readResponses(
  websiteId: string,
  userId: string,
  window: ReportWindow,
  timeZone: string,
  rawUptime: UptimeSpan | null,
): Promise<ResponsePoint[]> {
  if (reportUnit(window) === "hour") {
    return readRawResponses(websiteId, userId, {
      anchorMs: sliceBounds(window, "hour", timeZone)[0].fullStartMs,
      slotMs: HOUR_MS,
      startMs: window.startMs,
      endMs: window.endMs,
      days: utcDaysIn(window.startMs, window.endMs),
    });
  }

  const plan = planResponseRead(window, rawUptime);
  const { points, reread } = plan.summaries
    ? await readSummaryDays(websiteId, userId, plan.summaries)
    : { points: [], reread: [] };
  const days = [...reread, ...plan.openDays];
  if (days.length === 0) return points;
  const fresh = await readRawResponses(websiteId, userId, {
    anchorMs: utcDayStart(days[0]),
    slotMs: DAY_MS,
    startMs: utcDayStart(days[0]),
    endMs: utcDayStart(days[days.length - 1]) + DAY_MS,
    days,
  });
  // A day whose raw rows are gone keeps its summary, which then has no average.
  const read = new Set(fresh.map((p) => p.startMs));
  return [...points.filter((p) => !read.has(p.startMs)), ...fresh];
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
