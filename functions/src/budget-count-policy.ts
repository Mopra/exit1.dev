/**
 * Counting rules for the alert budgets (alert-throttle.ts).
 *
 * Pure and firestore-free so they are unit-tested
 * (__tests__/budget-count.test.ts). Pending counts are deltas, never totals:
 * two runners can count for the same account at the same time, and only sums of
 * deltas come out right whatever order they are written in.
 */

export interface BudgetWindow {
  windowStart: number;
  windowEnd: number;
  count: number;
}

export interface PendingBudgetWrite {
  userId: string;
  collection: string;
  windowStart: number;
  windowEnd: number;
  /** Units to add to the stored count; negative after a refund. */
  delta: number;
  ttlBufferMs: number;
}

export const budgetWriteKey = (w: Pick<PendingBudgetWrite, "collection" | "userId" | "windowStart">): string =>
  `${w.collection}:${w.userId}:${w.windowStart}`;

/** Add one write's delta to whatever is already pending for the same window. */
export function addPendingCount(pending: Map<string, PendingBudgetWrite>, write: PendingBudgetWrite): void {
  const key = budgetWriteKey(write);
  pending.set(key, { ...write, delta: (pending.get(key)?.delta ?? 0) + write.delta });
}

/** A cached count, only when it belongs to the window that is running now. */
export function windowCount(entry: BudgetWindow | undefined, windowStart: number): number | undefined {
  return entry && entry.windowStart === windowStart ? entry.count : undefined;
}

/**
 * Provider answers that mean the mail was refused before it was taken. Anything
 * else (a timeout, a 5xx, a code we do not know) leaves open that it went out.
 */
const REFUSAL_CODES: ReadonlySet<string> = new Set([
  "daily_quota_exceeded",
  "monthly_quota_exceeded",
  "rate_limit_exceeded",
  "validation_error",
  "missing_required_field",
  "invalid_parameter",
  "invalid_from_address",
  "missing_api_key",
  "invalid_api_key",
  "restricted_api_key",
  "invalid_access",
  "security_error",
  "not_configured",
  "domain_not_verified",
  "email_suppressed",
]);

/**
 * True only when a failed send is known not to have mailed anyone. After a
 * fallback the error comes from the second provider, and what the first one did
 * with the mail is unknown, so that never counts as certain.
 */
export function isCertainlyUnsent(
  error: { provider: string; code: string } | null,
  primaryProvider: string,
): boolean {
  return error !== null && error.provider === primaryProvider && REFUSAL_CODES.has(error.code);
}
