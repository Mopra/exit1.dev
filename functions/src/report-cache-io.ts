// What the two caches of the Reports page share: account-report-repo.ts (the
// account's history) and report-metrics-cache.ts (one monitor's figures).
// Both keep documents in stats_cache, with the uid first in the id, because
// deleteAllUserData (users.ts) deletes that collection by it.

import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { firestore } from "./init";
import { userRef } from "./users-repo";

/** Firestore takes 1 MiB per document. */
export const CACHE_MAX_BYTES = 900_000;
/** A slow cache write must not hold up the answer for longer than this. */
const WRITE_DEADLINE_MS = 3_000;

/** Only the text: an Error logs as {}, and a raw Google error can hold an access token. */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const packJson = (value: unknown): Promise<Buffer> => promisify(gzip)(JSON.stringify(value));

export const unpackJson = async (packed: unknown): Promise<unknown> =>
  JSON.parse((await promisify(gunzip)(packed as Buffer)).toString("utf8"));

export const cacheRef = (id: string) => firestore.collection("stats_cache").doc(id);

/**
 * Writes one cache document, only for an account that still exists: an open tab
 * would bring a deleted account's history back. `next` gets the document that is
 * there now. Throws when it fails or takes too long.
 */
export async function writeCacheDoc(
  accountId: string,
  id: string,
  next: (current: Record<string, unknown> | undefined) => Record<string, unknown>,
  opts: { readCurrent: boolean },
): Promise<void> {
  const ref = cacheRef(id);
  const write = firestore.runTransaction(async (tx) => {
    if (!(await tx.get(userRef(accountId))).exists) return;
    const current = opts.readCurrent ? (await tx.get(ref)).data() : undefined;
    tx.set(ref, next(current));
  });
  await withDeadline(write, WRITE_DEADLINE_MS, "Writing the cached answer");
}

export function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
