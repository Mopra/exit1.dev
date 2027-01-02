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
// A rollup only writes the days after its `completeThrough`. The rows of the days
// before that are in the document too, so after the next rollup only the open
// days are read and joined to them. The closed rows are used until one more day
// closes: a repair of old days shows within a day.
//
// Firestore holds at most two of these documents per account, stats_cache/{uid}_report_short
// and _long, overwritten in place. The uid prefix is what deleteAllUserData
// (users.ts) deletes stats_cache by, so they go with the account. It deletes
// the ids once more at the end, for a report that was loading meanwhile.
// An account looked at all day causes at most 28 writes per document, one per
// time the tables move.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { createBigQuery } from "./bigquery-client";
import { reportCacheId } from "./account-report-cache-ids";
import { joinReportRows, toReportHistory, type ReportHistory, type ReportRange, type ReportRow } from "./account-report-policy";
import { packRow, unpackRow, type PackedRow } from "./account-report-pack";
import { accountReportParams, buildAccountReportSql, isOpenRow, toReportRow } from "./account-report-sql";
import { CACHE_MAX_BYTES, cacheRef, messageOf, packJson, unpackJson, withDeadline, writeCacheDoc } from "./report-cache-io";

const bigquery = createBigQuery();

/** Bump when the stored form changes: older documents are then read as missing. */
const CACHE_VERSION = 2;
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
  /** End of the days no rollup writes again, a UTC midnight. Null: unknown, so all are read. */
  closedEndMs: number | null;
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

/** The rows of one range, closed and open days apart. */
interface RowParts {
  closed: ReportRow[];
  open: ReportRow[];
  /** False: the facts were not read, or not there. */
  hasFacts: boolean;
}

/** The rows of the closed days, kept from an earlier rollup of the same day. */
type ClosedPart = Pick<RowParts, "closed" | "hasFacts">;

/** What the document has for this read: the whole answer, or only its closed days. */
interface Stored {
  parts?: RowParts;
  closedPart?: ClosedPart;
}

const historyOf = (read: HistoryRead, parts: RowParts): ReportHistory => {
  const range = { startMs: read.startMs, endMs: read.endMs };
  return toReportHistory(joinReportRows(parts.closed, parts.open, range), range, parts.hasFacts ? read.factsThroughMs : null);
};

async function load(read: HistoryRead): Promise<ReportHistory> {
  const stored = read.memoryOnly ? {} : await readStored(read);
  const parts = stored.parts ?? await queryParts(read, stored.closedPart);
  const history = historyOf(read, parts);
  toMemory(read, history);
  if (!read.memoryOnly && !stored.parts) await store(read, parts);
  return history;
}

type Row = Record<string, unknown>;

async function runQuery(read: HistoryRead, range: ReportRange, facts: boolean): Promise<Row[]> {
  const [rows] = await bigquery.query({
    query: buildAccountReportSql({ facts }),
    ...accountReportParams(read.accountId, range, Math.max(range.startMs, read.closedEndMs ?? range.startMs)),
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

async function queryParts(read: HistoryRead, kept: ClosedPart | undefined): Promise<RowParts> {
  read.beforeQuery();
  const startedAt = Date.now();
  const done = (parts: RowParts, days: "open" | "all"): RowParts => {
    logger.info("[account-report] read", {
      accountId: read.accountId, history: read.history, days, rows: parts.closed.length + parts.open.length, ms: Date.now() - startedAt,
    });
    return parts;
  };
  const facts = read.factsThroughMs !== null;
  try {
    if (kept) {
      const open = await runQuery(read, { startMs: read.closedEndMs!, endMs: read.endMs }, facts);
      return done({ closed: kept.closed, open: open.map(toReportRow), hasFacts: facts }, "open");
    }
    return done(split(await runQuery(read, read, facts), facts), "all");
  } catch (error) {
    // The facts are extra: without their table the page still has its uptime.
    if (!facts || !isRefusedQuery(error)) throw error;
    logger.warn("[account-report] no facts, the query with them was refused", { error: messageOf(error) });
    // All days again: an answer has facts for its whole length or for none of it.
    return done(split(await runQuery(read, read, false), false), "all");
  }
}

const split = (rows: Row[], hasFacts: boolean): RowParts => ({
  closed: rows.filter((r) => !isOpenRow(r)).map(toReportRow),
  open: rows.filter(isOpenRow).map(toReportRow),
  hasFacts,
});

// ── Firestore ───────────────────────────────────────────────────────────────

/** Any failure means "not cached": the query can still answer. */
async function readStored(read: HistoryRead): Promise<Stored> {
  try {
    const doc = (await cacheRef(docId(read)).get()).data();
    if (!doc || doc.version !== CACHE_VERSION || Number(doc.startMs) > read.startMs) return {};
    const rows = async (packed: unknown) => ((await unpackJson(packed)) as PackedRow[]).map(unpackRow);
    const hasFacts = doc.hasFacts === true;
    const sameMoments = doc.dataThroughMs === read.dataThroughMs && (doc.factsThroughMs ?? null) === read.factsThroughMs;
    if (sameMoments && Number(doc.endMs) >= read.endMs) {
      return { parts: { closed: await rows(doc.closedGz), open: await rows(doc.openGz), hasFacts } };
    }
    // Facts for all days or for none: see queryParts.
    const closedServes = read.closedEndMs !== null && doc.closedEndMs === read.closedEndMs
      && read.closedEndMs > read.startMs && read.closedEndMs < read.endMs
      && hasFacts === (read.factsThroughMs !== null);
    return closedServes ? { closedPart: { closed: await rows(doc.closedGz), hasFacts } } : {};
  } catch (error) {
    logger.warn("[account-report] cached answer not readable", { doc: docId(read), error: messageOf(error) });
    return {};
  }
}

/** Never throws: the answer is already there, only the next instance has to ask again. */
async function store(read: HistoryRead, parts: RowParts): Promise<void> {
  try {
    const [closedGz, openGz] = await Promise.all([packJson(parts.closed.map(packRow)), packJson(parts.open.map(packRow))]);
    const bytes = closedGz.length + openGz.length;
    if (bytes > CACHE_MAX_BYTES) {
      logger.warn("[account-report] too large to cache, kept in memory only", { doc: docId(read), bytes });
      return;
    }
    await writeCacheDoc(read.accountId, docId(read), () => ({
      version: CACHE_VERSION,
      dataThroughMs: read.dataThroughMs,
      factsThroughMs: read.factsThroughMs,
      hasFacts: parts.hasFacts,
      startMs: read.startMs,
      endMs: read.endMs,
      closedEndMs: read.closedEndMs,
      closedGz,
      openGz,
      updatedAt: Date.now(),
    }), { readCurrent: false });
  } catch (error) {
    logger.warn("[account-report] could not cache the answer", { doc: docId(read), error: messageOf(error) });
  }
}
