// Pure rules for the "you have used 80% of your monthly emails" notice.
// No I/O so the threshold and dedupe are unit-testable.

export const EMAIL_CAP_WARNING_RATIO = 0.8;

/** The send count at which the warning fires: 80% of the cap, rounded up. */
export function emailCapWarningThreshold(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return Infinity;
  return Math.ceil(max * EMAIL_CAP_WARNING_RATIO);
}

/**
 * True when `count` sends in the window sit in the warning band: at or past 80%
 * of the cap but still under it. At the cap itself the limit-reached email
 * takes over, so the two never both fire for the same send.
 */
export function shouldWarnEmailCap(count: number, max: number): boolean {
  if (!Number.isFinite(count) || !Number.isFinite(max) || max <= 0) return false;
  return count >= emailCapWarningThreshold(max) && count < max;
}

/** Dedupe key: once per account per budget window. */
export function emailCapWarningDedupKey(userId: string, windowStart: number): string {
  return `${userId}__email_warn80__${windowStart}`;
}
