/**
 * Shared helper utilities for check operations.
 * Used by both callable functions (checks.ts) and public API (public-api.ts).
 */
import * as crypto from "crypto";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { firestore } from "./init";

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

export interface UserCheckStats {
  checkCount: number;
  maxOrderIndex: number;
  lastCheckAddedAt: number;
  checksAddedLastMinute: number;
  checksAddedLastHour: number;
  checksAddedLastDay: number;
  lastMinuteWindowStart: number;
  lastHourWindowStart: number;
  lastDayWindowStart: number;
  // URL hash index for O(1) duplicate detection - maps hash -> checkId
  urlHashes?: Record<string, string>;
}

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
  return data as UserCheckStats;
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

export const initializeUserCheckStats = async (uid: string): Promise<UserCheckStats> => {
  const checksSnapshot = await firestore.collection("checks")
    .where("userId", "==", uid)
    .select("orderIndex", "createdAt", "url")
    .get();

  const now = Date.now();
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

  const stats: UserCheckStats = {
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

  await firestore.collection("user_check_stats").doc(uid).set(stats);
  return stats;
};

export const refreshRateLimitWindows = (stats: UserCheckStats, now: number): UserCheckStats => {
  const currentMinuteWindow = Math.floor(now / 60000) * 60000;
  const currentHourWindow = Math.floor(now / 3600000) * 3600000;
  const currentDayWindow = Math.floor(now / 86400000) * 86400000;

  if (currentMinuteWindow > stats.lastMinuteWindowStart) {
    stats.checksAddedLastMinute = 0;
    stats.lastMinuteWindowStart = currentMinuteWindow;
  }
  if (currentHourWindow > stats.lastHourWindowStart) {
    stats.checksAddedLastHour = 0;
    stats.lastHourWindowStart = currentHourWindow;
  }
  if (currentDayWindow > stats.lastDayWindowStart) {
    stats.checksAddedLastDay = 0;
    stats.lastDayWindowStart = currentDayWindow;
  }

  return stats;
};
