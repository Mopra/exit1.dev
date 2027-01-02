// The closed days of the monitors an account looked at last, in one Firestore
// document: stats_cache/{uid}_report_metrics. Not in memory: the callable is
// asked about once an hour per open tab, and by then its instance is gone.
//
// Cost: one read per call. One write, with two reads, when closed days were
// read: three times a day per monitor that is open all day.

import * as logger from "firebase-functions/logger";
import { reportMetricsCacheId } from "./account-report-cache-ids";
import { CACHE_MAX_BYTES, cacheRef, messageOf, packJson, unpackJson, writeCacheDoc } from "./report-cache-io";
import type { KeptDays, TableDays } from "./report-days-policy";

/** Bump when the stored form changes: older documents are then read as missing. */
const CACHE_VERSION = 1;
const MAX_MONITORS = 12;

interface StoredEntry {
  startMs: number;
  endMs: number;
  readAtMs: number;
  daysGz: Buffer;
}
type Entries = Record<string, StoredEntry>;

const entriesOf = (doc: Record<string, unknown> | undefined): Entries =>
  (doc?.version === CACHE_VERSION ? (doc.entries as Entries) : {});

/** Any failure means "not kept": the tables can still answer. */
export async function readKeptDays(accountId: string, websiteId: string): Promise<KeptDays | null> {
  try {
    const entries = entriesOf((await cacheRef(reportMetricsCacheId(accountId)).get()).data());
    if (!Object.hasOwn(entries, websiteId)) return null;
    const { daysGz, startMs, endMs, readAtMs } = entries[websiteId];
    return { startMs, endMs, readAtMs, days: (await unpackJson(daysGz)) as TableDays };
  } catch (error) {
    logger.warn("[report] kept days not readable", { websiteId, error: messageOf(error) });
    return null;
  }
}

/**
 * The entries to store: this one, then the newest others that fit. Another
 * monitor's days from before a later day closed are of no more use.
 */
export function nextEntries(current: Entries, websiteId: string, entry: StoredEntry): Entries {
  let bytes = entry.daysGz.length;
  const others = Object.entries(current)
    .filter(([id, e]) => id !== websiteId && e.endMs >= entry.endMs)
    .sort(([, a], [, b]) => b.readAtMs - a.readAtMs)
    .slice(0, MAX_MONITORS - 1)
    .filter(([, e]) => (bytes += e.daysGz.length) <= CACHE_MAX_BYTES);
  return Object.fromEntries([[websiteId, entry], ...others]);
}

/** Never throws: the answer is already there, only the next call has to read more. */
export async function storeKeptDays(accountId: string, websiteId: string, kept: KeptDays): Promise<void> {
  try {
    const { startMs, endMs, readAtMs } = kept;
    const daysGz = await packJson(kept.days);
    if (daysGz.length > CACHE_MAX_BYTES) return;
    await writeCacheDoc(accountId, reportMetricsCacheId(accountId), (current) => ({
      version: CACHE_VERSION,
      entries: nextEntries(entriesOf(current), websiteId, { startMs, endMs, readAtMs, daysGz }),
      updatedAt: Date.now(),
    }), { readCurrent: true });
  } catch (error) {
    logger.warn("[report] could not keep the closed days", { websiteId, error: messageOf(error) });
  }
}
