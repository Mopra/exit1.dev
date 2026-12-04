// Pure window arithmetic for callable-rate-limit.ts (no Firestore, no I/O),
// so it can be unit tested.

export interface RateLimitWindowState {
  windowStart: number;
  count: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  next: RateLimitWindowState;
  retryAfterSeconds: number;
}

/** Decide one call against a fixed window and return the window to store. */
export function evaluateRateLimitWindow(
  prev: RateLimitWindowState | null,
  now: number,
  limit: number,
  windowMs: number,
  cost = 1,
): RateLimitVerdict {
  const live = prev && now - prev.windowStart < windowMs && now >= prev.windowStart;
  const windowStart = live ? prev.windowStart : now;
  const count = live ? prev.count : 0;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  if (count + cost > limit) {
    return { allowed: false, next: { windowStart, count }, retryAfterSeconds };
  }
  return { allowed: true, next: { windowStart, count: count + cost }, retryAfterSeconds };
}
