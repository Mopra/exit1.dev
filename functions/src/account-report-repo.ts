// ============================================================================
// ACCOUNT REPORT DATA
//
// Reads one account's history from check_sla_daily and check_report_daily, and
// keeps it until the next rollup, in memory and in Firestore.
//
// An answer is good for as long as `dataThroughMs` and `factsThroughMs` stay the
// same: the tables only change when their rollups move them. So there is no
// expiry by clock.
//
// Firestore holds at most two documents per account, stats_cache/{uid}_report_short
// and _long, overwritten in place. The uid prefix is what deleteAllUserData
// (users.ts) deletes stats_cache by, so they go with the account. It deletes
// both ids once more at the end, for a report that was loading meanwhile.
// ============================================================================

import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import * as logger from "firebase-functions/logger";
import { firestore } from "./init";
import { createBigQuery } from "./bigquery-client";
import { userRef } from "./users-repo";
import { reportCacheId } from "./account-report-cache-ids";
import { toReportHistory, type ReportHistory, type ReportRange } from "./account-report-policy";
import { accountReportParams, buildAccountReportSql, toReportRow } from "./account-report-sql";

const bigquery = createBigQuery();

const CACHE_COLLECTION = "stats_cache";
/** Bump when the stored form changes: older documents are then read as missing. */
const CACHE_VERSION = 1;
/** Firestore takes 1 MiB per document. */
const CACHE_MAX_BYTES = 900_000;
/** A slow cache write must not hold up the answer for longer than this. */
const CACHE_WRITE_DEADLINE_MS = 3_000;
/** Below the callable's 60 seconds. Without it a read that hangs would hang everybody who shares it. */
const READ_DEADLINE_MS = 50_000;
/** BigQuery stops the job itself then. The deadline above only stops waiting for it. */
const JOB_TIMEOUT_MS = 45_000;
/** Several times what the long range reads: see the cost in account-report-sql.ts. */
const MAX_BYTES_BILLED = String(500 * 1024 * 1024);
/** An entry is at most MAX_SPANS_PER_ACCOUNT spans, about 3 MB. */
const MEMORY_MAX_ENTRIES = 40;

export interface HistoryRead extends ReportRange {
  accountId: string;
  history: "short" | "long";
  /** A custom range or an unsure plan. Kept in memory only. */
  memoryOnly: boolean;
  /** How far check_sla_daily goes. */
  dataThroughMs: number;
  /** How far check_report_daily goes. Null: its job has not run, so it is not read. */
  factsThroughMs: number | null;
  /** Called right before a query runs, never for a cached or shared answer. Throws to refuse it. */
  beforeQuery: () => void;
}

/** The two moments are those that were asked for, also when the facts turned out to be missing. */
interface CachedHistory extends Pick<HistoryRead, "dataThroughMs" | "factsThroughMs"> {
  history: ReportHistory;
}

/** Longest unused first. */
const memory = new Map<string, CachedHistory>();
const running = new Map<string, Promise<ReportHistory>>();

/** As on a fresh instance. */
export function resetReportMemoryForTests(): void {
  memory.clear();
  running.clear();
}

/** Only the text: an Error logs as {}, and a raw Google error can hold an access token. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const docId = (read: HistoryRead): string => reportCacheId(read.accountId, read.history);
/** Custom ranges get an entry each, so they do not push out the answer the page opens with. */
const memoryKey = (read: HistoryRead): string =>
  read.memoryOnly ? `${docId(read)}_${read.startMs}_${read.endMs}` : docId(read);

/** A longer answer serves a shorter read: the caller cuts it to the plan and the days. */
const serves = (cached: CachedHistory, read: HistoryRead): boolean =>
  cached.dataThroughMs === read.dataThroughMs
  && cached.factsThroughMs === read.factsThroughMs
  && cached.history.startMs <= read.startMs
  && cached.history.endMs >= read.endMs;

function fromMemory(read: HistoryRead): ReportHistory | null {
  const key = memoryKey(read);
  const cached = memory.get(key);
  if (!cached || !serves(cached, read)) return null;
  memory.delete(key);
  memory.set(key, cached);
  return cached.history;
}

function toMemory(read: HistoryRead, history: ReportHistory): void {
  const key = memoryKey(read);
  memory.delete(key);
  memory.set(key, { dataThroughMs: read.dataThroughMs, factsThroughMs: read.factsThroughMs, history });
  if (memory.size > MEMORY_MAX_ENTRIES) memory.delete(memory.keys().next().value!);
}

/**
 * Every check of the account that has rows in the range. Throws when the query
 * fails; a failure is never kept. Callers at the same time share one read.
 */
export async function readReportHistory(read: HistoryRead): Promise<ReportHistory> {
  const known = fromMemory(read);
  if (known) return known;

  const key = `${memoryKey(read)}_${read.startMs}_${read.endMs}_${read.dataThroughMs}_${read.factsThroughMs}`;
  const shared = running.get(key);
  if (shared) return shared;
  const promise = withDeadline(load(read), READ_DEADLINE_MS, "Reading the report history").finally(() => running.delete(key));
  running.set(key, promise);
  return promise;
}

async function load(read: HistoryRead): Promise<ReportHistory> {
  const stored = read.memoryOnly ? null : await readStored(read);
  if (stored) {
    toMemory(read, stored);
    return stored;
  }
  const history = await queryHistory(read);
  toMemory(read, history);
  if (!read.memoryOnly) await store(read, history);
  return history;
}

type Row = Record<string, unknown>;

async function runQuery(read: HistoryRead, facts: boolean): Promise<Row[]> {
  const [rows] = await bigquery.query({
    query: buildAccountReportSql({ facts }),
    ...accountReportParams(read.accountId, read),
    jobTimeoutMs: JOB_TIMEOUT_MS,
    maximumBytesBilled: MAX_BYTES_BILLED,
  });
  return rows as Row[];
}

const REFUSALS = new Set(["notFound", "invalidQuery", "bytesBilledLimitExceeded"]);

/**
 * BigQuery would not start it: a missing table or column, or too many bytes.
 * Nothing was billed. The reason is where it says so: an error of a job has no code.
 */
function isRefusedQuery(error: unknown): boolean {
  const reasons = (error as { errors?: Array<{ reason?: string }> } | null)?.errors;
  return Array.isArray(reasons) && reasons.some((e) => REFUSALS.has(e.reason ?? ""));
}

async function queryHistory(read: HistoryRead): Promise<ReportHistory> {
  read.beforeQuery();
  const startedAt = Date.now();
  let factsThroughMs = read.factsThroughMs;
  let rows: Row[];
  try {
    rows = await runQuery(read, factsThroughMs !== null);
  } catch (error) {
    // The facts are extra: without their table the page still has its uptime.
    if (factsThroughMs === null || !isRefusedQuery(error)) throw error;
    logger.warn("[account-report] no facts, the query with them was refused", { error: messageOf(error) });
    factsThroughMs = null;
    rows = await runQuery(read, false);
  }
  const history = toReportHistory(rows.map(toReportRow), { startMs: read.startMs, endMs: read.endMs }, factsThroughMs);
  logger.info("[account-report] read", { accountId: read.accountId, history: read.history, checks: rows.length, ms: Date.now() - startedAt });
  return history;
}

// ── Firestore ───────────────────────────────────────────────────────────────

/** Any failure means "not cached": the query can still answer. */
async function readStored(read: HistoryRead): Promise<ReportHistory | null> {
  try {
    const doc = (await firestore.collection(CACHE_COLLECTION).doc(docId(read)).get()).data();
    if (!doc || doc.version !== CACHE_VERSION) return null;
    const range = { startMs: Number(doc.startMs), endMs: Number(doc.endMs) };
    // Checked before unpacking: most misses are a document from an earlier rollup.
    const moments = { dataThroughMs: Number(doc.dataThroughMs), factsThroughMs: (doc.factsThroughMs ?? null) as number | null };
    const factsThroughMs = doc.hasFacts === true ? moments.factsThroughMs : null;
    if (!serves({ ...moments, history: { ...range, checks: {}, factsThroughMs } }, read)) return null;
    const checks = JSON.parse((await promisify(gunzip)(doc.checksGz as Buffer)).toString("utf8")) as ReportHistory["checks"];
    return { ...range, checks, factsThroughMs };
  } catch (error) {
    logger.warn("[account-report] cached answer not readable", { doc: docId(read), error: messageOf(error) });
    return null;
  }
}

/** Never throws: the answer is already there, only the next instance has to ask again. */
async function store(read: HistoryRead, history: ReportHistory): Promise<void> {
  try {
    const checksGz = await promisify(gzip)(JSON.stringify(history.checks));
    if (checksGz.length > CACHE_MAX_BYTES) {
      logger.warn("[account-report] too large to cache, kept in memory only", { doc: docId(read), bytes: checksGz.length });
      return;
    }
    await withDeadline(write(read, history, checksGz), CACHE_WRITE_DEADLINE_MS, "Writing the cached answer");
  } catch (error) {
    logger.warn("[account-report] could not cache the answer", { doc: docId(read), error: messageOf(error) });
  }
}

/** Only for an account that still exists, or an open tab would bring a deleted account's history back. */
async function write(read: HistoryRead, history: ReportHistory, checksGz: Buffer): Promise<void> {
  const ref = firestore.collection(CACHE_COLLECTION).doc(docId(read));
  await firestore.runTransaction(async (tx) => {
    if (!(await tx.get(userRef(read.accountId))).exists) return;
    tx.set(ref, {
      version: CACHE_VERSION,
      dataThroughMs: read.dataThroughMs,
      factsThroughMs: read.factsThroughMs,
      hasFacts: history.factsThroughMs !== null,
      startMs: history.startMs,
      endMs: history.endMs,
      checksGz,
      updatedAt: Date.now(),
    });
  });
}

function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
