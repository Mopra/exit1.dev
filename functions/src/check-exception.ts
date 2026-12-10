/**
 * Pure rules for an exception thrown inside processOneCheck (checks.ts).
 *
 * processOneCheck wraps the probe AND everything after it (peer confirm,
 * tier lookup, alert-settings read, alert dispatch, status write, history
 * enqueue) in one try block. Its catch used to treat every exception as a
 * failed probe of the customer's target: it advanced consecutiveFailures and,
 * at the confirmation threshold, wrote "offline" and alerted.
 *
 * On 2026-12-09 the EU runner lost its own network. The alert-settings read
 * (our Firestore dependency) timed out after 15 s inside processOneCheck, the
 * timeout landed in that catch, and customers got DOWN alerts whose error
 * text was `alertSettings(<uid>) timed out after 15000ms`.
 *
 * The rule now: only an exception thrown by the probe function itself is an
 * observation about the target. Anything else is OUR failure. It never
 * changes the status or the counters and never alerts; the check keeps its
 * previous state and is looked at again after the short recheck delay.
 *
 * That retry is bounded. A failure that repeats on every run (a bug of ours
 * that one check's data keeps hitting) would otherwise be probed every 30 s
 * for ever: 2,880 probes and error lines a day for a check nobody is told
 * about. InternalFailureTracker counts the failures in a row per check, in
 * memory. The first few keep the short delay; after that the check goes back
 * to its normal interval, one distinct log line is written, and the counts
 * show up in the runner's /health. A long streak still never becomes a
 * customer DOWN alert: that would be the 2026-12-09 bug again.
 *
 * Kept free of firebase imports so it can be unit-tested (same pattern as
 * abandoned-invocation.ts and status-transition.ts).
 */

/**
 * Where an invocation is when an exception surfaces.
 *  - 'probe': inside the probe function for the customer's target.
 *  - 'internal': everywhere else (settings, tier, peer plumbing, status
 *    buffer, history, alert dispatch).
 */
export type CheckStage = 'probe' | 'internal';

/** Fixed token at the start of the log line, so the event can be grepped. */
export const INTERNAL_CHECK_FAILURE_TAG = 'INTERNAL_CHECK_FAILURE';
/** Written once per streak, when a check uses up its quick retries. */
export const INTERNAL_CHECK_STUCK_TAG = 'INTERNAL_CHECK_STUCK';
/** Written once when a check that had been reported stuck completes a run. */
export const INTERNAL_CHECK_RECOVERED_TAG = 'INTERNAL_CHECK_RECOVERED';

/** Internal failures in a row that are retried after the short delay. */
export const INTERNAL_FAST_RETRIES = 5;

export interface CheckExceptionInput {
  stage: CheckStage;
  now: number;
  /** The check's stored counters and settings, as the catch block sees them. */
  consecutiveFailures?: number | null;
  lastFailureTime?: number | null;
  downConfirmationAttempts?: number | null;
  immediateRecheckEnabled?: boolean;
  /** When the check would next run on its normal interval. */
  regularNextCheckAt: number;
  /**
   * Internal failures in a row for this check, this one included (from
   * InternalFailureTracker.recordFailure). Left out: treated as the first.
   */
  internalStreak?: number;
  rules: {
    downConfirmationAttempts: number;
    downConfirmationWindowMs: number;
    immediateRecheckDelayMs: number;
    /** Defaults to INTERNAL_FAST_RETRIES. */
    internalFastRetries?: number;
  };
}

export type CheckExceptionPlan =
  /**
   * Our own failure. The update carries a schedule move and nothing else: no
   * status, no counters, no lastChecked (a restamped lastChecked would end a
   * pending post-deploy baseline without a probe result behind it).
   */
  | {
      kind: 'internal_retry';
      update: { updatedAt: number; nextCheckAt: number };
      /** False once the quick retries are used up and the normal interval applies. */
      fastRetry: boolean;
      /** How long until the next look, for the log line. */
      recheckDelayMs: number;
    }
  /** The probe threw and the failure is not confirmed yet: count it, no alert. */
  | {
      kind: 'confirming_down';
      update: {
        lastChecked: number;
        updatedAt: number;
        nextCheckAt: number;
        consecutiveFailures: number;
        consecutiveSuccesses: 0;
        lastFailureTime: number;
      };
    }
  /** The probe threw and the failure is confirmed: the caller writes offline and alerts. */
  | {
      kind: 'confirmed_down';
      nextConsecutiveFailures: number;
      failureStartTime: number;
    };

export function planCheckException(input: CheckExceptionInput): CheckExceptionPlan {
  const { stage, now, rules } = input;

  if (stage !== 'probe') {
    // The short delay, whatever immediateRecheckEnabled says: that option is
    // about confirming the customer's outages, and this is not one. Only the
    // first few failures in a row get it. After that the check is looked at
    // on its normal interval, so a check that fails internally on every run
    // costs no more probes than a healthy one. Never sooner than the short
    // delay, and never a status change or an alert however long it lasts.
    const fastRetries = rules.internalFastRetries ?? INTERNAL_FAST_RETRIES;
    const fastRetry = (input.internalStreak ?? 1) <= fastRetries;
    const shortRetryAt = now + rules.immediateRecheckDelayMs;
    const nextCheckAt = fastRetry ? shortRetryAt : Math.max(input.regularNextCheckAt, shortRetryAt);
    return {
      kind: 'internal_retry',
      update: { updatedAt: now, nextCheckAt },
      fastRetry,
      recheckDelayMs: nextCheckAt - now,
    };
  }

  const prevConsecutiveFailures = Number(input.consecutiveFailures || 0);
  const nextConsecutiveFailures = prevConsecutiveFailures + 1;
  const failureStartTime =
    prevConsecutiveFailures > 0 && input.lastFailureTime
      ? input.lastFailureTime
      : now;
  const requiredAttempts = input.downConfirmationAttempts ?? rules.downConfirmationAttempts;
  const withinConfirmationWindow = now - failureStartTime <= rules.downConfirmationWindowMs;
  const shouldConfirmDown = withinConfirmationWindow && nextConsecutiveFailures < requiredAttempts;

  if (shouldConfirmDown) {
    return {
      kind: 'confirming_down',
      update: {
        lastChecked: now,
        updatedAt: now,
        nextCheckAt: input.immediateRecheckEnabled !== false
          ? now + rules.immediateRecheckDelayMs
          : input.regularNextCheckAt,
        consecutiveFailures: nextConsecutiveFailures,
        consecutiveSuccesses: 0,
        lastFailureTime: failureStartTime,
      },
    };
  }

  return { kind: 'confirmed_down', nextConsecutiveFailures, failureStartTime };
}

/** The one log line for an internal failure. Starts with the greppable tag. */
export function internalFailureLogLine(
  check: { id: string; name?: string; url?: string; status?: string },
  errorMessage: string,
  recheckDelayMs: number,
  streak?: number,
): string {
  const label = check.name || check.url || check.id;
  const inARow = streak && streak > 1 ? ` (${streak} in a row)` : '';
  return `${INTERNAL_CHECK_FAILURE_TAG} check=${check.id} (${label}) status kept at ${check.status ?? 'unknown'}, ` +
    `counters unchanged, no alert, recheck in ${Math.round(recheckDelayMs / 1000)}s${inARow}: ${errorMessage}`;
}

/**
 * The escalation line: written once, when a check has used up its quick
 * retries. `grep INTERNAL_CHECK_STUCK` lists the checks that need a look.
 */
export function internalStuckLogLine(
  check: { id: string; name?: string; url?: string; status?: string },
  errorMessage: string,
  streak: number,
  firstFailureAt: number,
  recheckDelayMs?: number,
): string {
  const label = check.name || check.url || check.id;
  const nextLook = recheckDelayMs === undefined ? 'next look' : `next look in ${Math.round(recheckDelayMs / 1000)}s`;
  return `${INTERNAL_CHECK_STUCK_TAG} check=${check.id} (${label}) failed internally ${streak} times in a row ` +
    `since ${new Date(firstFailureAt).toISOString()}; status was ${check.status ?? 'unknown'}, no DOWN alert from this, ` +
    `quick retries used up, ${nextLook} on the normal interval: ${errorMessage}`;
}

/** Written once when a check that was reported stuck completes a run again. */
export function internalRecoveredLogLine(checkId: string, streak: number): string {
  return `${INTERNAL_CHECK_RECOVERED_TAG} check=${checkId} completed a run after ${streak} internal failures in a row`;
}

// ── Internal failure streaks ─────────────────────────────────────────────

export interface InternalFailureRecord {
  /** Failures in a row for this check, this one included. */
  streak: number;
  /** When the streak began. */
  firstFailureAt: number;
  /** True for the short retry delay, false once the quick retries are used up. */
  fastRetry: boolean;
  /** True exactly once per streak: on the first failure past the quick retries. */
  crossedThreshold: boolean;
}

export interface InternalFailureSnapshot {
  /** Checks whose last run ended in an internal failure. */
  checksFailing: number;
  /** Of those, checks past the quick retries (reported with INTERNAL_CHECK_STUCK). */
  checksStuck: number;
  /** The longest current streak, 0 when nothing is failing. */
  maxStreak: number;
  /** When the oldest current streak began, null when nothing is failing. */
  oldestStreakStartedAt: number | null;
  /** Internal failures since the process started. */
  totalSinceBoot: number;
  /** Checks that crossed the threshold since the process started. */
  stuckSinceBoot: number;
  fastRetries: number;
}

interface StreakEntry { streak: number; firstFailureAt: number; lastFailureAt: number }

/**
 * Counts internal failures in a row per check. In memory only: no Firestore,
 * no BigQuery. A restart forgets the streaks, which costs a stuck check at
 * most one more round of quick retries.
 *
 * Bounded three ways: an entry is removed by the first run that completes
 * without an internal failure, an entry not touched for staleAfterMs is
 * pruned (a check that was deleted or disabled mid-streak never completes a
 * run), and at maxEntries the entry touched longest ago makes room.
 */
export class InternalFailureTracker {
  private readonly entries = new Map<string, StreakEntry>();
  private readonly fastRetries: number;
  private readonly maxEntries: number;
  private readonly staleAfterMs: number;
  private readonly pruneEveryMs: number;
  private lastPrunedAt = 0;
  private total = 0;
  private stuckTotal = 0;

  constructor(opts: { fastRetries?: number; maxEntries?: number; staleAfterMs?: number; pruneEveryMs?: number } = {}) {
    this.fastRetries = opts.fastRetries ?? INTERNAL_FAST_RETRIES;
    this.maxEntries = Math.max(1, opts.maxEntries ?? 10_000);
    // Two days: a stuck check on a daily interval keeps its streak between
    // two runs. A slower one starts a new streak each time, which only means
    // it gets the quick retries again.
    this.staleAfterMs = opts.staleAfterMs ?? 48 * 60 * 60 * 1000;
    this.pruneEveryMs = opts.pruneEveryMs ?? 10 * 60 * 1000;
  }

  /** A run of this check ended in an internal failure. */
  recordFailure(checkId: string, now: number): InternalFailureRecord {
    this.pruneIfDue(now);
    const previous = this.entries.get(checkId);
    const entry: StreakEntry = previous
      ? { streak: previous.streak + 1, firstFailureAt: previous.firstFailureAt, lastFailureAt: now }
      : { streak: 1, firstFailureAt: now, lastFailureAt: now };
    // Delete before set: the Map then lists entries by last failure, oldest
    // first, which is the order the size bound and the prune walk in.
    this.entries.delete(checkId);
    this.entries.set(checkId, entry);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.total++;
    const crossedThreshold = entry.streak === this.fastRetries + 1;
    if (crossedThreshold) this.stuckTotal++;
    return {
      streak: entry.streak,
      firstFailureAt: entry.firstFailureAt,
      fastRetry: entry.streak <= this.fastRetries,
      crossedThreshold,
    };
  }

  /**
   * A run of this check completed without an internal failure: the streak is
   * over and its entry is removed. Returns the streak that ended (0 when
   * there was none), so the caller can tell a stuck check that came back.
   */
  recordCompleted(checkId: string): number {
    const entry = this.entries.get(checkId);
    if (!entry) return 0;
    this.entries.delete(checkId);
    return entry.streak;
  }

  /** True when a streak of this length was reported as stuck. */
  wasStuck(streak: number): boolean {
    return streak > this.fastRetries;
  }

  /** Remove entries not touched for staleAfterMs. Returns how many went. */
  prune(now: number): number {
    this.lastPrunedAt = now;
    let removed = 0;
    for (const [checkId, entry] of this.entries) {
      // Oldest first, so the first fresh entry ends the walk.
      if (now - entry.lastFailureAt < this.staleAfterMs) break;
      this.entries.delete(checkId);
      removed++;
    }
    return removed;
  }

  snapshot(now: number): InternalFailureSnapshot {
    this.prune(now);
    let checksStuck = 0;
    let maxStreak = 0;
    let oldest: number | null = null;
    for (const entry of this.entries.values()) {
      if (entry.streak > this.fastRetries) checksStuck++;
      if (entry.streak > maxStreak) maxStreak = entry.streak;
      if (oldest === null || entry.firstFailureAt < oldest) oldest = entry.firstFailureAt;
    }
    return {
      checksFailing: this.entries.size,
      checksStuck,
      maxStreak,
      oldestStreakStartedAt: oldest,
      totalSinceBoot: this.total,
      stuckSinceBoot: this.stuckTotal,
      fastRetries: this.fastRetries,
    };
  }

  private pruneIfDue(now: number): void {
    if (now - this.lastPrunedAt >= this.pruneEveryMs) this.prune(now);
  }
}

/** The process-wide tracker processOneCheck writes to. */
export const internalFailures = new InternalFailureTracker();

/** For the runner's /health. Reads memory only. */
export function getInternalFailureSnapshot(now: number = Date.now()): InternalFailureSnapshot {
  return internalFailures.snapshot(now);
}

/**
 * Results of processOneCheck that do not end an internal failure streak: the
 * two that ARE an internal failure, and an abandoned invocation, which did not
 * complete a run.
 */
const STREAK_KEEPING_REASONS = new Set(['internal-error', 'alert-published-after-error', 'aborted', 'aborted-alert-published']);

export function endsInternalFailureStreak(result: { reason?: string }): boolean {
  return !(result.reason && STREAK_KEEPING_REASONS.has(result.reason));
}

// ── An exception after an alert was announced ────────────────────────────

/**
 * What the catch block does when the exception came after this invocation had
 * already announced an alert (a channel delivered, or a webhook went to the
 * retry queue). The customer has been told, so the state behind the alert
 * must be stored, or the matching UP (or DOWN) can never follow. Treating it
 * as an internal retry would leave the status as it was.
 *
 *  - 'none': nothing was announced, or no update had been built yet. The
 *    ordinary rules apply (abandoned: write nothing; otherwise plan the
 *    exception). No state is recorded for an alert that was not announced.
 *  - 'publish': write the update this invocation built, as the main path
 *    would have. Its nextCheckAt is seconds old and still right.
 *  - 'publish_abandoned': the caller had also given up on the invocation.
 *    Publish through toAlertedStateUpdate (fresh clocks, immediate recheck)
 *    and force the history row, exactly like the main path's abandoned
 *    publish.
 */
export type AnnouncedExceptionAction = 'none' | 'publish' | 'publish_abandoned';

export function announcedExceptionAction(input: {
  alertAnnounced: boolean;
  hasBuiltUpdate: boolean;
  aborted: boolean;
}): AnnouncedExceptionAction {
  if (!input.alertAnnounced || !input.hasBuiltUpdate) return 'none';
  return input.aborted ? 'publish_abandoned' : 'publish';
}
