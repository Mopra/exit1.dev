/**
 * Shared helper utilities for check operations.
 * Used by both callable functions (checks.ts) and public API (public-api.ts).
 */
import * as crypto from "crypto";
import { FieldPath, FieldValue, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import { firestore } from "./init";
import {
  decideEnable,
  isCompleteStats,
  refreshRateLimitWindows,
  refuseAdd,
  statsAfterAdd,
  type AddLimits,
  type AddRefusal,
  type UserCheckStats,
} from "./check-limits-policy";

export { refreshRateLimitWindows, type UserCheckStats };

// Sparse orderIndex gap - consistent with client-side for reduced Firestore writes
export const ORDER_INDEX_GAP = 1000;

export type CheckType = "website" | "rest_endpoint" | "llm" | "tcp" | "udp" | "ping" | "websocket" | "redirect" | "dns" | "heartbeat" | "domain";

export const normalizeCheckType = (value: unknown): CheckType =>
  value === "rest_endpoint" || value === "llm" || value === "tcp" || value === "udp" || value === "ping" || value === "websocket" || value === "redirect" || value === "dns" || value === "heartbeat" || value === "domain" ? value : "website";

export const getCanonicalUrlKey = (rawUrl: string): string => {
  // DNS checks store bare domain names — canonicalize without URL parsing.
  // Domain-only checks use the synthetic `domain://example.com` URL form so they
  // get a distinct dedup key (a user can have both a DNS check and a domain-expiry
  // check on the same hostname).
  if (!rawUrl.includes('://')) {
    return `dns://${rawUrl.toLowerCase().replace(/\.$/, '').trim()}`;
  }
  const url = new URL(rawUrl);
  const protocol = url.protocol.toLowerCase();
  let hostname = url.hostname.toLowerCase();
  hostname = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;

  let port = url.port;
  if ((protocol === "http:" && port === "80") || (protocol === "https:" && port === "443")) {
    port = "";
  }

  let pathname = url.pathname || "/";
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }

  return `${protocol}//${hostname}${port ? `:${port}` : ""}${pathname}${url.search}`;
};

export const getCanonicalUrlKeySafe = (rawUrl: string): string | null => {
  try {
    return getCanonicalUrlKey(rawUrl);
  } catch {
    return null;
  }
};

/**
 * The url a heartbeat check should have. The url is its ping token, so an edit
 * never changes it, and one that was lost is rebuilt from the token. Null when
 * the check has no token at all.
 */
export const heartbeatUrlOf = (check: { url?: unknown; heartbeatToken?: unknown }): string | null => {
  if (typeof check.url === "string" && /^heartbeat:\/\/./i.test(check.url)) return check.url;
  return typeof check.heartbeatToken === "string" && check.heartbeatToken ? `heartbeat://${check.heartbeatToken}` : null;
};

// Generate a short hash for URL indexing (used for duplicate detection)
export const hashCanonicalUrl = (canonicalUrl: string): string => {
  return crypto.createHash('sha256').update(canonicalUrl).digest('hex').slice(0, 16);
};

// ── Alert-settings edit notifications ──────────────────────────────────────
// The VPS runner caches each user's alert settings (emailSettings, smsSettings,
// webhooks) for 5 minutes with no other invalidation — so without this, a user
// who unchecks a check's email alert keeps receiving emails for up to 5 minutes
// while alerts evaluate against the stale cached settings.
//
// Rides the existing `check_edits` collection (same onSnapshot listener on the
// VPS, same TTL policy on `expiresAt`) with a distinct doc shape: the check
// scheduler ignores docs without `checkId`, and the settings-invalidation
// handler keys off `settingsUserId`. Fire-and-forget from settings mutation
// callables — a failed notification only means the old 5-minute TTL applies.
export const notifySettingsEdit = (userId: string): Promise<unknown> =>
  firestore.collection('check_edits').add({
    settingsUserId: userId,
    timestamp: Date.now(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  }).catch((err) => {
    console.warn(`notifySettingsEdit failed for ${userId} (VPS falls back to settings-cache TTL):`, err);
  });

// --- Firestore retry helper ---

export interface RetryOptions {
  attempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const retryWithBackoff = async <T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> => {
  let attempt = 0;
  let delay = options.initialDelayMs;

  while (attempt < options.attempts) {
    try {
      return await fn();
    } catch (error) {
      attempt += 1;
      if (attempt >= options.attempts) {
        throw error;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, options.maxDelayMs);
    }
  }

  throw new Error("retryWithBackoff exhausted attempts");
};

const FIRESTORE_RETRY_OPTIONS: RetryOptions = {
  attempts: 5,
  initialDelayMs: 500,
  maxDelayMs: 5_000,
};

export const withFirestoreRetry = async <T>(operation: () => Promise<T>): Promise<T> => {
  return retryWithBackoff(operation, FIRESTORE_RETRY_OPTIONS);
};

// --- User check stats for rate limiting ---

// Older writes used set({ [`urlHashes.${hash}`]: id }, { merge: true }). set()
// does not read dots as paths, so those landed as literal top-level fields
// named "urlHashes.<hash>" and never reached the urlHashes map. Deletes had the
// same flaw, so the map kept hashes of deleted checks and blocked re-adding
// them. Always write the index through these two helpers.
const LEGACY_URL_HASH_PREFIX = "urlHashes.";

export const urlHashSet = (hash: string, checkId: string) => ({ urlHashes: { [hash]: checkId } });

export const urlHashDelete = (hash: string) => ({ urlHashes: { [hash]: FieldValue.delete() } });

const buildUrlHashIndex = async (uid: string): Promise<Record<string, string>> => {
  const snap = await firestore.collection("checks").where("userId", "==", uid).select("url").get();
  const urlHashes: Record<string, string> = {};
  snap.docs.forEach((doc) => {
    const url = doc.data().url;
    const canonical = typeof url === "string" ? getCanonicalUrlKeySafe(url) : null;
    if (canonical) urlHashes[hashCanonicalUrl(canonical)] = doc.id;
  });
  return urlHashes;
};

export const getUserCheckStats = async (uid: string): Promise<UserCheckStats | null> => {
  const ref = firestore.collection("user_check_stats").doc(uid);
  const doc = await ref.get();
  if (!doc.exists) return null;
  const data = doc.data() as UserCheckStats & Record<string, unknown>;

  // One-time repair of a doc written by the old dotted-key writes: rebuild the
  // map from the user's checks and drop the literal fields.
  const legacyKeys = Object.keys(data).filter((k) => k.startsWith(LEGACY_URL_HASH_PREFIX));
  if (legacyKeys.length > 0) {
    const urlHashes = await buildUrlHashIndex(uid);
    const moreFields: unknown[] = [];
    for (const key of legacyKeys) {
      moreFields.push(new FieldPath(key), FieldValue.delete());
      delete data[key];
    }
    await ref.update(new FieldPath("urlHashes"), urlHashes, ...moreFields);
    data.urlHashes = urlHashes;
  }
  // A partial doc counts as missing, so the caller rebuilds it.
  return isCompleteStats(data) ? data : null;
};

/**
 * The id of the user's check that already uses this URL hash, or null.
 * A hit is confirmed against the check doc (one read, only on a hit); a hash
 * left behind by a deleted check is removed from the index and ignored.
 */
export const findDuplicateCheckId = async (
  uid: string,
  stats: UserCheckStats,
  hash: string,
): Promise<string | null> => {
  const checkId = stats.urlHashes?.[hash];
  if (!checkId) return null;
  const snap = await firestore.collection("checks").doc(checkId).get();
  if (snap.exists && snap.data()?.userId === uid) return checkId;
  await firestore.collection("user_check_stats").doc(uid).set(urlHashDelete(hash), { merge: true });
  if (stats.urlHashes) delete stats.urlHashes[hash];
  return null;
};

/**
 * Count the user's checks. `previous` is the stored doc, if it is usable: its
 * windows are kept, because a recount by createdAt misses checks added and
 * deleted since and would hand back daily allowance that was already used.
 */
const recountStats = async (
  uid: string,
  previous: UserCheckStats | null,
  now: number,
  db: Firestore,
): Promise<UserCheckStats> => {
  const checksSnapshot = await db.collection("checks")
    .where("userId", "==", uid)
    .select("orderIndex", "createdAt", "url")
    .get();

  const oneMinuteAgo = now - (60 * 1000);
  const oneHourAgo = now - (60 * 60 * 1000);
  const oneDayAgo = now - (24 * 60 * 60 * 1000);

  let maxOrderIndex = 0;
  let checksLastMinute = 0;
  let checksLastHour = 0;
  let checksLastDay = 0;
  const urlHashes: Record<string, string> = {};

  checksSnapshot.docs.forEach(doc => {
    const data = doc.data();
    if (typeof data.orderIndex === 'number' && data.orderIndex > maxOrderIndex) {
      maxOrderIndex = data.orderIndex;
    }
    const createdAt = data.createdAt || 0;
    if (createdAt >= oneMinuteAgo) checksLastMinute++;
    if (createdAt >= oneHourAgo) checksLastHour++;
    if (createdAt >= oneDayAgo) checksLastDay++;

    if (data.url) {
      const canonical = getCanonicalUrlKeySafe(data.url);
      if (canonical) {
        const hash = hashCanonicalUrl(canonical);
        urlHashes[hash] = doc.id;
      }
    }
  });

  const counted: UserCheckStats = {
    checkCount: checksSnapshot.size,
    maxOrderIndex,
    lastCheckAddedAt: now,
    checksAddedLastMinute: checksLastMinute,
    checksAddedLastHour: checksLastHour,
    checksAddedLastDay: checksLastDay,
    lastMinuteWindowStart: Math.floor(now / 60000) * 60000,
    lastHourWindowStart: Math.floor(now / 3600000) * 3600000,
    lastDayWindowStart: Math.floor(now / 86400000) * 86400000,
    urlHashes,
  };
  if (!previous) return counted;
  return {
    ...refreshRateLimitWindows({ ...previous }, now),
    checkCount: counted.checkCount,
    maxOrderIndex,
    urlHashes,
  };
};

// ── Commands that move the counters ─────────────────────────────────────────
// Every add, enable and delete reads and writes the account's stats doc in its
// transaction, so two of them for one account can never both pass the same
// count. The queries inside run outside the transaction on purpose: the stats
// doc already serializes them, and a transactional query would lock every
// check of the account against the runner's status writes.

const statsRefFor = (uid: string, db: Firestore) => db.collection("user_check_stats").doc(uid);

/** Rebuild the stats doc from the user's checks. */
export const initializeUserCheckStats = (uid: string, db: Firestore = firestore): Promise<UserCheckStats> =>
  db.runTransaction(async (tx) => {
    const ref = statsRefFor(uid, db);
    const stored = (await tx.get(ref)).data();
    const stats = await recountStats(uid, isCompleteStats(stored) ? stored : null, Date.now(), db);
    tx.set(ref, stats);
    return stats;
  });

export interface NewCheck {
  /** Made by the caller, so a retry after a lost reply is recognised. */
  ref: DocumentReference;
  urlHash: string;
  data: Record<string, unknown>;
}

export type CreateChecksResult =
  | { status: "created"; stats: UserCheckStats; duplicateIds: Set<string> }
  | { status: "refused"; reason: AddRefusal; stats: UserCheckStats }
  // Firestore can't store one of the documents. Nothing was written.
  | { status: "invalid"; error: string };

const INVALID_ARGUMENT = 3;

const invalidDocumentMessage = (error: unknown): string | null => {
  const { code, message = "" } = (error ?? {}) as { code?: unknown; message?: string };
  return code === INVALID_ARGUMENT || message.startsWith("Value for argument") ? message : null;
};

/**
 * Create checks and count them in one transaction: all are created and
 * counted, or none are. Checks whose URL was taken in the meantime are left
 * out, not counted, and returned in duplicateIds. Clear stale index entries
 * with findDuplicateCheckId first.
 */
export const createChecksWithinLimits = (
  uid: string,
  checks: NewCheck[],
  limits: AddLimits,
  now: number,
  db: Firestore = firestore,
): Promise<CreateChecksResult> =>
  withFirestoreRetry(async (): Promise<CreateChecksResult> => {
    try {
      return await db.runTransaction(async (tx): Promise<CreateChecksResult> => {
        const statsRef = statsRefFor(uid, db);
        const stored = (await tx.get(statsRef)).data();
        const usable = isCompleteStats(stored);
        const stats = usable
          ? refreshRateLimitWindows({ ...stored }, now)
          : await recountStats(uid, null, now, db);

        const taken: Record<string, string> = { ...(stats.urlHashes ?? {}) };
        const duplicateIds = new Set<string>();
        const toCreate: NewCheck[] = [];
        for (const check of checks) {
          const holder = taken[check.urlHash];
          // Our own id: an earlier attempt committed and only its reply was
          // lost. The check exists and is counted.
          if (holder === check.ref.id) continue;
          if (holder) {
            duplicateIds.add(check.ref.id);
            continue;
          }
          taken[check.urlHash] = check.ref.id;
          toCreate.push(check);
        }
        if (toCreate.length === 0) return { status: "created", stats, duplicateIds };

        const reason = refuseAdd(stats, toCreate.length, limits);
        if (reason) return { status: "refused", reason, stats };

        let orderIndex = stats.maxOrderIndex || 0;
        const addedHashes: Record<string, string> = {};
        for (const { ref, urlHash, data } of toCreate) {
          orderIndex += ORDER_INDEX_GAP;
          tx.set(ref, { ...data, orderIndex });
          addedHashes[urlHash] = ref.id;
        }
        const counters = statsAfterAdd(stats, toCreate.length, orderIndex, now);
        // A recounted index is written whole, a stored one only gains entries.
        tx.set(statsRef, { ...counters, urlHashes: usable ? addedHashes : taken }, { merge: true });
        return { status: "created", stats: { ...counters, urlHashes: taken }, duplicateIds };
      });
    } catch (error) {
      // Retrying a document Firestore refuses only wastes the caller's time.
      const invalid = invalidDocumentMessage(error);
      if (invalid !== null) return { status: "invalid", error: invalid };
      throw error;
    }
  });

/**
 * Create many checks. One document Firestore refuses must not sink the rest,
 * so if the group can't be stored they are created one by one. Returns the
 * reason per failed check id; a refusal of the whole group is returned as is.
 */
export const createChecksBulk = async (
  uid: string,
  checks: NewCheck[],
  limits: AddLimits,
  now: number,
  db: Firestore = firestore,
): Promise<
  | { status: "refused"; reason: AddRefusal; stats: UserCheckStats }
  | { status: "done"; failed: Map<string, "duplicate" | AddRefusal | { error: string }> }
> => {
  const failed = new Map<string, "duplicate" | AddRefusal | { error: string }>();
  if (checks.length === 0) return { status: "done", failed };

  const group = await createChecksWithinLimits(uid, checks, limits, now, db);
  if (group.status === "refused") return group;
  if (group.status === "created") {
    group.duplicateIds.forEach((id) => failed.set(id, "duplicate"));
    return { status: "done", failed };
  }

  for (const check of checks) {
    const id = check.ref.id;
    try {
      const one = await createChecksWithinLimits(uid, [check], limits, now, db);
      if (one.status === "refused") failed.set(id, one.reason);
      else if (one.status === "invalid") failed.set(id, { error: one.error });
      else if (one.duplicateIds.has(id)) failed.set(id, "duplicate");
    } catch (error) {
      // Report it on its row: the checks before it already exist.
      failed.set(id, { error: error instanceof Error ? error.message : "Unknown error" });
    }
  }
  return { status: "done", failed };
};

/** Checks one delete transaction handles. A larger set takes several. */
const DELETE_CHUNK = 100;

/**
 * Delete the account's own checks among these and give their slots back, in
 * one transaction. Returns the ids it deleted: a check that is gone or belongs
 * to someone else is left out, so a slot is given back once per check.
 */
const deleteChunk = (uid: string, checkIds: string[], db: Firestore): Promise<Set<string>> =>
  withFirestoreRetry(() => db.runTransaction(async (tx) => {
    const ids = [...new Set(checkIds)];
    const snaps = await tx.getAll(...ids.map((id) => db.collection("checks").doc(id)));
    const deleted = new Set<string>();
    const freedHashes: Record<string, FieldValue> = {};
    for (const snap of snaps) {
      const data = snap.data();
      if (!data || data.userId !== uid) continue;
      const canonical = typeof data.url === "string" ? getCanonicalUrlKeySafe(data.url) : null;
      tx.delete(snap.ref);
      if (canonical) Object.assign(freedHashes, urlHashDelete(hashCanonicalUrl(canonical)).urlHashes);
      deleted.add(snap.id);
    }
    if (deleted.size > 0) {
      tx.set(statsRefFor(uid, db), {
        checkCount: FieldValue.increment(-deleted.size),
        ...(Object.keys(freedHashes).length > 0 ? { urlHashes: freedHashes } : {}),
      }, { merge: true });
    }
    return deleted;
  }));

/** Delete a check and give its slot back, once however often it is called. */
export const deleteCheckAndCount = async (uid: string, checkId: string, db: Firestore = firestore): Promise<boolean> =>
  (await deleteChunk(uid, [checkId], db)).has(checkId);

export type DeleteCheckResult = "deleted" | "not_found" | "failed";

/**
 * Delete many checks at once: a few transactions one after another instead of
 * one per check, which would all queue on the account's stats doc. If a later
 * part of a large set can't be written, its checks come back as "failed" and
 * the earlier parts stay deleted. `afterPart` runs once a part is written,
 * with the ids of that part, before the next part starts.
 */
export const deleteChecksAndCount = async (
  uid: string,
  checkIds: string[],
  db: Firestore = firestore,
  afterPart?: (ids: string[]) => Promise<unknown>,
): Promise<Map<string, DeleteCheckResult>> => {
  const results = new Map<string, DeleteCheckResult>();
  for (let i = 0; i < checkIds.length; i += DELETE_CHUNK) {
    const part = checkIds.slice(i, i + DELETE_CHUNK);
    try {
      const deleted = await deleteChunk(uid, part, db);
      part.forEach((id) => results.set(id, deleted.has(id) ? "deleted" : "not_found"));
    } catch (error) {
      if (i === 0) throw error;
      console.warn(`deleteChecksAndCount stopped after ${i} checks for ${uid}:`, error);
      checkIds.slice(i).forEach((id) => { if (!results.has(id)) results.set(id, "failed"); });
      break;
    }
    await afterPart?.(part);
  }
  return results;
};

export type EnableCheckResult =
  | { status: "enabled"; raisedInterval: number | null }
  /**
   * `unprobed`: the doc still has the `lastChecked: 0` an enable writes, so the
   * runner may never have heard of that enable. False once it has probed.
   */
  | { status: "already_enabled"; unprobed: boolean }
  | { status: "refused"; enabledCount: number }
  | { status: "not_found" };

export interface EnableLimits {
  maxChecks: number;
  minIntervalMinutes: number;
}

/** Checks one enable transaction handles. A larger set takes several. */
const ENABLE_CHUNK = 100;

/**
 * Enable disabled checks, in the order given, while the account has room.
 * One that is enabled already is left untouched: it needs no slot, and
 * resetting it would trigger a probe on every call, whatever its interval.
 */
const enableChunk = (
  uid: string,
  checkIds: string[],
  limits: EnableLimits,
  now: number,
  db: Firestore,
): Promise<Map<string, EnableCheckResult>> =>
  withFirestoreRetry(() => db.runTransaction(async (tx) => {
    const ids = [...new Set(checkIds)];
    const statsRef = statsRefFor(uid, db);
    const [, ...snaps] = await tx.getAll(statsRef, ...ids.map((id) => db.collection("checks").doc(id)));
    const results = new Map<string, EnableCheckResult>();
    const disabled = snaps.filter((snap) => {
      const check = snap.data();
      if (!check || check.userId !== uid) results.set(snap.id, { status: "not_found" });
      else if (check.disabled === false) {
        results.set(snap.id, { status: "already_enabled", unprobed: !(Number(check.lastChecked) > 0) });
      }
      return !results.has(snap.id);
    });
    if (disabled.length === 0) return results;

    const countSnap = await db.collection("checks")
      .where("userId", "==", uid)
      .where("disabled", "==", false)
      .count()
      .get();
    const enabledBefore = countSnap.data().count;
    let enabledCount = enabledBefore;
    for (const snap of disabled) {
      const decision = decideEnable({ enabledCount, checkFrequency: snap.data()?.checkFrequency, ...limits });
      if (decision.action === "refuse") {
        results.set(snap.id, { status: "refused", enabledCount });
        continue;
      }
      tx.update(snap.ref, {
        disabled: false,
        updatedAt: now,
        disabledAt: null,
        disabledReason: null,
        // Start clean and probe on the next scheduler run.
        consecutiveFailures: 0,
        lastFailureTime: null,
        lastChecked: 0,
        nextCheckAt: now,
        status: "unknown",
        ...(decision.raisedInterval !== null ? { checkFrequency: decision.raisedInterval } : {}),
      });
      results.set(snap.id, { status: "enabled", raisedInterval: decision.raisedInterval });
      enabledCount++;
    }
    // The write is what makes parallel enables wait for each other.
    if (enabledCount > enabledBefore) tx.set(statsRef, { lastCheckEnabledAt: now }, { merge: true });
    return results;
  }));

/**
 * Enable many checks at once. As many as fit are enabled, in the order given,
 * and the rest are refused. If a later part of a large set can't be written,
 * its checks come back as "failed" and the earlier parts stay enabled.
 * `afterPart` runs once a part is written, with the results of that part,
 * before the next part starts.
 */
export const enableChecksWithinLimits = async (
  uid: string,
  checkIds: string[],
  limits: EnableLimits,
  now: number,
  db: Firestore = firestore,
  afterPart?: (part: Map<string, EnableCheckResult>) => Promise<unknown>,
): Promise<Map<string, EnableCheckResult | { status: "failed" }>> => {
  const results = new Map<string, EnableCheckResult | { status: "failed" }>();
  for (let i = 0; i < checkIds.length; i += ENABLE_CHUNK) {
    let part: Map<string, EnableCheckResult>;
    try {
      part = await enableChunk(uid, checkIds.slice(i, i + ENABLE_CHUNK), limits, now, db);
    } catch (error) {
      if (i === 0) throw error;
      console.warn(`enableChecksWithinLimits stopped after ${i} checks for ${uid}:`, error);
      checkIds.slice(i).forEach((id) => { if (!results.has(id)) results.set(id, { status: "failed" }); });
      break;
    }
    part.forEach((result, id) => results.set(id, result));
    await afterPart?.(part);
  }
  return results;
};

interface WaitingEnable {
  checkId: string;
  resolve: (result: EnableCheckResult) => void;
  reject: (error: unknown) => void;
}

/** Enables waiting for the transaction their account has running in this instance. */
const waitingEnables = new Map<string, WaitingEnable[]>();

/**
 * Enable one check. Parallel calls for one account would each lock the same
 * stats doc and time out waiting for each other, so within an instance the
 * calls that arrive during a transaction share the next one.
 */
export const enableCheckWithinLimits = (
  uid: string,
  checkId: string,
  limits: EnableLimits,
  now: number,
  db: Firestore = firestore,
): Promise<EnableCheckResult> =>
  new Promise((resolve, reject) => {
    // Calls share a transaction only when they are held to the same limits.
    const key = `${uid}:${limits.maxChecks}:${limits.minIntervalMinutes}`;
    const running = waitingEnables.get(key);
    if (running) {
      running.push({ checkId, resolve, reject });
      return;
    }
    const queue: WaitingEnable[] = [{ checkId, resolve, reject }];
    waitingEnables.set(key, queue);
    void (async () => {
      while (queue.length > 0) {
        const batch = queue.splice(0, ENABLE_CHUNK);
        try {
          const results = await enableChunk(uid, batch.map((call) => call.checkId), limits, now, db);
          batch.forEach((call) => call.resolve(results.get(call.checkId) ?? { status: "not_found" }));
        } catch (error) {
          batch.forEach((call) => call.reject(error));
        }
      }
      waitingEnables.delete(key);
    })();
  });
