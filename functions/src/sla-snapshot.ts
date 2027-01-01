// ============================================================================
// SLA SNAPSHOT: report checks, the rollup read, and period doc writes.
//
// Shared by the VPS cron (sla-rollup.ts, all Pro reports in one query) and
// the on-demand callable (sla-reports.ts, one report). The UI, email, public
// API and MCP only ever read the period docs written here.
//
// Imported by the VPS runner through sla-rollup.ts, so no Cloud Function
// definitions in this module.
// ============================================================================

import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { firestore, getUserTier } from "./init";
import { TIER_LIMITS } from "./config";
import { createBigQuery } from "./bigquery-client";
import { getCheckFieldsByIds, listCheckFieldsForAccount } from "./checks-repo";
import { buildReportRowsSql, buildResponseRowsSql, reportRowsParams } from "./sla-rollup-sql";
import { computePeriod, isPeriodFinal, type SlaCheckInput, type SlaDailyRow, type SlaSegmentState } from "./sla-math";
import { EXPIRY_MONTH_GRACE_MS, computeClientExtras, knownExpiry, type SlaResponseRow } from "./sla-client-policy";
import { periodBounds, utcDay } from "./sla-time";
import { selectReportChecks, type OwnerCheck } from "./sla-reports-policy";
import {
  SLA_PERIODS_SUBCOLLECTION,
  SLA_REPORTS_COLLECTION,
  SLA_ROLLUP_SETTINGS_DOC,
  reportKind,
  type SlaPeriodDoc,
  type SlaReportDoc,
  type SlaRollupSettings,
} from "./sla-types";

const bigquery = createBigQuery();

/** How long a report waits for its response times before it goes on without them. */
const RESPONSE_READ_TIMEOUT_MS = 15_000;

export async function readRollupSettings(): Promise<SlaRollupSettings | null> {
  const snap = await firestore.doc(SLA_ROLLUP_SETTINGS_DOC).get();
  if (!snap.exists) return null;
  const data = snap.data() as Partial<SlaRollupSettings>;
  return typeof data.dataThrough === "number" ? (data as SlaRollupSettings) : null;
}

/** SLA reporting is gated on the account owner's tier at runtime. */
export async function ownerHasSlaReporting(ownerUid: string): Promise<boolean> {
  const tier = await getUserTier(ownerUid);
  return TIER_LIMITS[tier]?.slaReporting === true;
}

function toOwnerCheck(id: string, data: Record<string, unknown>, nowMs: number): OwnerCheck {
  const ssl = (data.sslCertificate ?? {}) as Record<string, unknown>;
  const domain = (data.domainExpiry ?? {}) as Record<string, unknown>;
  const sslExpiresAt = knownExpiry(ssl.validTo, ssl.lastChecked, nowMs);
  // A failed lookup also moves lastCheckedAt, so it is no sighting while errors run.
  const domainSeenAt = Number(domain.consecutiveErrors ?? 0) > 0 ? null : domain.lastCheckedAt;
  const domainExpiresAt = domain.enabled === true ? knownExpiry(domain.expiryDate, domainSeenAt, nowMs) : null;
  return {
    id,
    userId: typeof data.userId === "string" ? data.userId : "",
    name: typeof data.name === "string" ? data.name : null,
    url: typeof data.url === "string" ? data.url : "",
    folder: typeof data.folder === "string" ? data.folder : null,
    type: typeof data.type === "string" ? data.type : null,
    createdAt: typeof data.createdAt === "number" ? data.createdAt : null,
    ...(sslExpiresAt ? { sslExpiresAt } : {}),
    ...(domainExpiresAt ? { domainExpiresAt } : {}),
    ...(domainExpiresAt && typeof domainSeenAt === "number" ? { domainSeenAt } : {}),
  };
}

const CHECK_FIELDS = [
  "userId", "name", "url", "folder", "type", "createdAt",
  // Expiry dates for client reports, all UTC ms.
  "sslCertificate.validTo", "sslCertificate.lastChecked",
  "domainExpiry.enabled", "domainExpiry.expiryDate", "domainExpiry.lastCheckedAt", "domainExpiry.consecutiveErrors",
];

/** All of an owner's checks (only the fields SLA needs). One query. */
export async function loadOwnerChecks(ownerUid: string): Promise<OwnerCheck[]> {
  const rows = await listCheckFieldsForAccount(ownerUid, CHECK_FIELDS);
  const now = Date.now();
  return rows.map((row) => toOwnerCheck(row.id, row.data, now));
}

/** Explicit checks by id; missing ones come back absent. */
export async function loadChecksById(ids: string[]): Promise<OwnerCheck[]> {
  const out: OwnerCheck[] = [];
  const now = Date.now();
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300);
    if (chunk.length === 0) continue;
    const rows = await getCheckFieldsByIds(chunk, CHECK_FIELDS);
    for (const row of rows) if (row) out.push(toOwnerCheck(row.id, row.data, now));
  }
  return out;
}

/**
 * The checks a report covers right now. Folder reports need the owner's full
 * check list; pass `ownerChecksCache` to share it across one owner's reports.
 */
export async function resolveReportChecks(
  report: Pick<SlaReportDoc, "userId" | "checkIds" | "folderPaths">,
  ownerChecksCache?: Map<string, Promise<OwnerCheck[]>>,
): Promise<{ checks: SlaCheckInput[]; truncated: boolean }> {
  let pool: OwnerCheck[];
  if ((report.folderPaths ?? []).length > 0) {
    let pending = ownerChecksCache?.get(report.userId);
    if (!pending) {
      pending = loadOwnerChecks(report.userId);
      ownerChecksCache?.set(report.userId, pending);
    }
    pool = await pending;
  } else {
    pool = await loadChecksById(report.checkIds ?? []);
  }
  return selectReportChecks(report, pool);
}

/**
 * One read of check_sla_daily for a set of checks and UTC days.
 * Cost: ~0.5 MB of table per day of history, so a month of all Pro checks is
 * ~15 MB (10 MB minimum per table).
 */
export async function loadSlaRows(
  ids: string[],
  firstDay: string,
  lastDay: string,
): Promise<{ rows: SlaDailyRow[]; bytesBilled: number }> {
  if (ids.length === 0) return { rows: [], bytesBilled: 0 };
  const [job] = await bigquery.createQueryJob({ query: buildReportRowsSql(), ...reportRowsParams(ids, firstDay, lastDay) });
  const [raw] = await job.getQueryResults();
  const [meta] = await job.getMetadata();
  const bytesBilled = Number(meta?.statistics?.query?.totalBytesBilled ?? 0);
  const rows: SlaDailyRow[] = (raw as Array<Record<string, unknown>>).map((r) => ({
    checkId: String(r.website_id),
    day: String(r.day),
    coveredToMs: Number(r.covered_to_ms),
    segments: ((r.segments as Array<Record<string, unknown>> | null) ?? []).map((s) => ({
      state: String(s.state) as SlaSegmentState,
      startMs: Number(s.start_ms),
      endMs: Number(s.end_ms),
    })),
  }));
  return { rows, bytesBilled };
}

/**
 * Daily response times for client reports, or null when they cannot be had in
 * time. Never throws and never waits longer than RESPONSE_READ_TIMEOUT_MS per
 * attempt: a report goes out without response times rather than late.
 * Cost: see the figures in sla-rollup.ts.
 */
export async function loadResponseRows(ids: string[], firstDay: string, lastDay: string, attempts = 1): Promise<SlaResponseRow[] | null> {
  for (let left = attempts; left > 0; left--) {
    const rows = await tryLoadResponseRows(ids, firstDay, lastDay);
    if (rows) return rows;
  }
  return null;
}

async function tryLoadResponseRows(ids: string[], firstDay: string, lastDay: string): Promise<SlaResponseRow[] | null> {
  if (ids.length === 0) return [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${RESPONSE_READ_TIMEOUT_MS} ms`)), RESPONSE_READ_TIMEOUT_MS);
    });
    const query = bigquery.query({
      query: buildResponseRowsSql(),
      ...reportRowsParams(ids, firstDay, lastDay),
      jobTimeoutMs: RESPONSE_READ_TIMEOUT_MS,
    });
    const [raw] = await Promise.race([query, timeout]);
    return (raw as Array<Record<string, unknown>>).map((r) => ({
      checkId: String(r.website_id),
      day: String(r.day),
      samples: Number(r.online_checks),
      avgResponseMs: Number(r.avg_response_time),
    }));
  } catch (err) {
    logger.warn("[sla] could not read response times for the client reports", {
      checks: ids.length, firstDay, lastDay, error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One response time read for all client reports of a batch. No client report:
 * no read. Tried twice when a month is being finalized, because that month is
 * not computed again.
 */
async function loadClientResponseRows(jobs: PeriodJob[], dataThroughMs: number): Promise<SlaResponseRow[] | null> {
  const ids = new Set<string>();
  let first = Infinity;
  let last = -Infinity;
  let finalizing = false;
  for (const job of jobs) {
    if (reportKind(job.report) !== "client") continue;
    const { startMs, endMs } = periodBounds(job.period, job.report.timezone);
    first = Math.min(first, startMs);
    last = Math.max(last, Math.min(endMs, dataThroughMs) - 1);
    finalizing ||= isPeriodFinal(job.period, job.report.timezone, dataThroughMs);
    for (const c of job.checks) ids.add(c.checkId);
  }
  return last >= first ? loadResponseRows([...ids], utcDay(first), utcDay(last), finalizing ? 2 : 1) : [];
}

export interface PeriodJob {
  reportId: string;
  report: SlaReportDoc;
  period: string;
  checks: SlaCheckInput[];
}

export function periodDocRef(reportId: string, period: string) {
  return firestore.collection(SLA_REPORTS_COLLECTION).doc(reportId).collection(SLA_PERIODS_SUBCOLLECTION).doc(period);
}

/**
 * Give a finished month of a client report its extras, when it was computed
 * before the report was one. A finished month is a record: only `extras` is
 * written, for the checks the month was computed with, whatever the report
 * covers now. Returns the month with them.
 *
 * `stored` is false when the response times could not be read. Nothing is
 * written then, so a later visit asks again. Found nothing is stored as nulls.
 *
 * Cost: one check_daily_summaries read (10 MB minimum) and 1 write, once per
 * month; a month that just ended also reads its checks for the expiry dates.
 */
export async function addExtrasToFinalPeriod(
  reportId: string,
  doc: SlaPeriodDoc,
  nowMs: number = Date.now(),
): Promise<{ doc: SlaPeriodDoc; stored: boolean }> {
  const { startMs, endMs } = periodBounds(doc.period, doc.timezone);
  const ids = doc.checks.map((c) => c.checkId);
  const known = new Map<string, OwnerCheck>();
  if (ids.length > 0 && nowMs <= endMs + EXPIRY_MONTH_GRACE_MS) {
    for (const c of await loadChecksById(ids)) if (c.userId === doc.userId) known.set(c.id, c);
  }
  const checks: SlaCheckInput[] = doc.checks.map(({ checkId, name, url }) => {
    const { sslExpiresAt, domainExpiresAt, domainSeenAt } = known.get(checkId) ?? {};
    return { checkId, name, url, sslExpiresAt, domainExpiresAt, domainSeenAt };
  });
  const rows = await loadResponseRows(ids, utcDay(startMs), utcDay(endMs - 1), 2);
  const extras = computeClientExtras(checks, doc.period, doc.timezone, rows, nowMs);
  if (rows) await periodDocRef(reportId, doc.period).update({ extras });
  return { doc: { ...doc, extras }, stored: rows !== null };
}

/**
 * Compute and write a batch of period docs from ONE rollup read covering all
 * of them (two with client reports in the batch). A write replaces each field it
 * names whole and leaves the rest, so a sentRecord already on the doc survives
 * and a check that left the report leaves `extras` too.
 */
export async function computeAndWritePeriods(
  jobs: PeriodJob[],
  dataThroughMs: number,
  opts: { nowMs?: number; previousTimezones?: Map<string, string> } = {},
): Promise<{ docs: Map<string, SlaPeriodDoc>; bytesBilled: number }> {
  const docs = new Map<string, SlaPeriodDoc>();
  if (jobs.length === 0) return { docs, bytesBilled: 0 };
  const now = opts.nowMs ?? Date.now();

  const ids = new Set<string>();
  let first = Infinity;
  let last = -Infinity;
  for (const job of jobs) {
    const { startMs, endMs } = periodBounds(job.period, job.report.timezone);
    first = Math.min(first, startMs);
    last = Math.max(last, Math.min(endMs, dataThroughMs) - 1);
    for (const c of job.checks) ids.add(c.checkId);
  }
  const [{ rows, bytesBilled }, responseRows] = await Promise.all([
    last >= first
      ? loadSlaRows([...ids], utcDay(first), utcDay(last))
      : Promise.resolve({ rows: [] as SlaDailyRow[], bytesBilled: 0 }),
    loadClientResponseRows(jobs, dataThroughMs),
  ]);

  const rowsByCheck = new Map<string, SlaDailyRow[]>();
  for (const r of rows) {
    const list = rowsByCheck.get(r.checkId);
    if (list) list.push(r);
    else rowsByCheck.set(r.checkId, [r]);
  }

  let batch = firestore.batch();
  let pending = 0;
  for (const job of jobs) {
    const jobRows = job.checks.flatMap((c) => rowsByCheck.get(c.checkId) ?? []);
    const computed = computePeriod({
      period: job.period,
      timezone: job.report.timezone,
      targetPercent: job.report.targetPercent,
      countBlockedAsDown: job.report.countBlockedAsDown === true,
      checks: job.checks,
      rows: jobRows,
      dataThroughMs,
    });
    const key = `${job.reportId}/${job.period}`;
    const previousTimezone = opts.previousTimezones?.get(key) ?? null;
    const doc: SlaPeriodDoc = {
      ...computed,
      userId: job.report.userId,
      reportId: job.reportId,
      computedAt: now,
      ...(previousTimezone ? { previousTimezone } : {}),
      ...(reportKind(job.report) === "client"
        ? { extras: computeClientExtras(job.checks, job.period, job.report.timezone, responseRows, now) }
        : {}),
    };
    docs.set(key, doc);
    // mergeFields, not merge: merge would keep the keys of checks that left the
    // `extras.checks` map. A report switched back to 'sla' loses its extras.
    const data = { ...doc, extras: doc.extras ?? FieldValue.delete() };
    batch.set(periodDocRef(job.reportId, job.period), data, { mergeFields: Object.keys(data) });
    // Period docs run to ~120 KB; keep each batch well under the 10 MiB limit.
    if (++pending >= 40) {
      await batch.commit();
      batch = firestore.batch();
      pending = 0;
    }
  }
  if (pending > 0) await batch.commit();

  logger.info("[sla] period docs written", { periods: jobs.length, checks: ids.size, rows: rows.length, bytesBilled });
  return { docs, bytesBilled };
}
