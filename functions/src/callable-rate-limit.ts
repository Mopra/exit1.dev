// ============================================================================
// Firestore-backed fixed-window rate limit for callables.
//
// The in-memory FixedWindowRateLimiter counts per instance, so a caller who
// spreads requests across instances multiplies the limit. That is acceptable
// for cheap reads, not for callables that send SMS or email or drive probes
// from the VPS. This limiter keeps one doc per (action, key) in
// `callable_rate_limits`, so the limit holds across instances and restarts.
//
// Cost: 1 read + 1 write per call (one transaction). Clients cannot touch the
// collection (firestore.rules default deny). `expireAt` is a Timestamp so a
// Firestore TTL policy on the collection can remove idle docs.
// ============================================================================

import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { Timestamp } from "firebase-admin/firestore";
import { firestore } from "./init";
import { evaluateRateLimitWindow, type RateLimitVerdict, type RateLimitWindowState } from "./callable-rate-limit-policy";

const COLLECTION = "callable_rate_limits";

export interface CallableRateLimitOptions {
  /** Short action name, part of the doc id (for example "sendTestSms"). */
  action: string;
  /** Who or what is limited: a uid, or "uid__checkId". */
  key: string;
  /** Calls allowed per window. */
  limit: number;
  windowMs: number;
  /** Units this call consumes (default 1). */
  cost?: number;
  /** Shown to the caller when the limit is hit. */
  message?: string;
  /**
   * What to do when Firestore itself fails. Closed (default) refuses the
   * call, which is right for anything that costs money. Open lets it through.
   */
  failOpen?: boolean;
}

const docIdFor = (action: string, key: string): string =>
  `${action}__${key}`.replace(/\//g, "_").slice(0, 400);

/**
 * Count this call against the limit, or throw `resource-exhausted`.
 */
export async function enforceCallableRateLimit(options: CallableRateLimitOptions): Promise<void> {
  const { action, key, limit, windowMs, cost = 1, message, failOpen = false } = options;
  const ref = firestore.collection(COLLECTION).doc(docIdFor(action, key));

  let verdict: RateLimitVerdict;
  try {
    verdict = await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() as Partial<RateLimitWindowState>) : null;
      const prev = data && typeof data.windowStart === "number" && typeof data.count === "number"
        ? { windowStart: data.windowStart, count: data.count }
        : null;
      const now = Date.now();
      const result = evaluateRateLimitWindow(prev, now, limit, windowMs, cost);
      if (result.allowed) {
        tx.set(ref, {
          action,
          key,
          windowStart: result.next.windowStart,
          count: result.next.count,
          updatedAt: now,
          // One extra day so a TTL policy never removes a live window.
          expireAt: Timestamp.fromMillis(result.next.windowStart + windowMs + 24 * 60 * 60 * 1000),
        });
      }
      return result;
    });
  } catch (error) {
    logger.error(`Rate limit check failed for ${action}`, { key, error });
    if (failOpen) return;
    throw new HttpsError("unavailable", "Could not check the rate limit. Please try again in a moment.");
  }

  if (!verdict.allowed) {
    logger.warn(`Rate limit hit for ${action}`, { key, limit, windowMs });
    throw new HttpsError(
      "resource-exhausted",
      message ?? `Too many requests. Try again in ${verdict.retryAfterSeconds} seconds.`,
      { retryAfterSeconds: verdict.retryAfterSeconds },
    );
  }
}
