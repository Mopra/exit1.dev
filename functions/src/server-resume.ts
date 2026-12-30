/**
 * What a restart or a pause of ours means for alerts.
 *
 * Until 2026-12-23 the first run of every check after a deploy pause was a
 * silent new baseline: whatever had changed was stored and nobody was told.
 * That was the plan, not a slip, and it held in BOTH regions on every deploy,
 * restarted or only paused. Any site that came back or went down between its
 * last run before the pause and its first run after it (a few minutes for
 * most checks, up to a day for slow ones) changed without an alert. Three
 * deploys on 2026-12-23 dropped six UP alerts and one DOWN that way.
 *
 * The rule now: a restart is not a reason to stay silent. The first run
 * compares with the stored status, which is written at every change, and
 * alerts like any other run. Four things are special about it:
 *
 *   1. Failures counted before the pause, too long ago to belong to the same
 *      confirmation, do not count. A DOWN needs a full confirmation now.
 *   2. One failed run is not enough for a DOWN while the other region has not
 *      confirmed it. It is probed once more, 30 seconds later. This stands in
 *      for the old silence towards hiccups while the runner starts.
 *   3. After a long absence a recovery is old news: it is stored, not sent.
 *      A DOWN is never old news, because it is confirmed by fresh probes and
 *      is true right now.
 *   4. A heartbeat ping that was due while we were away, or within minutes of
 *      it, may have knocked on a closed door. The check waits one more interval
 *      before it can go down.
 *
 * Memory only, no Firestore. No firebase imports, so it can be unit-tested
 * and imported by vps/src/check-schedule.ts.
 */

/**
 * Longest absence after which a recovery is still sent.
 *
 * The longest pause deploy mode allows is two hours, and the runner takes up to
 * a minute more to notice both ends, so planned work never swallows anything.
 * It is also twice the runner's hourly flush, so the age of the stored docs
 * after a crash (see lastSeenFrom) cannot make a short absence look long. With
 * about 13 recoveries an hour in the whole fleet (week of 2026-12-16) it is at
 * most some 28 alerts for all customers together; an outage of a day would be
 * 300.
 */
export const OLD_NEWS_AFTER_MS = 130 * 60 * 1000;

/** Which newest doc to believe in lastSeenFrom: skips a few written by others. */
const LAST_SEEN_RANK = 5;

export interface ResumeRun {
  /**
   * The runner was away and no run of this check has finished since. False
   * when nothing says it was away: outside the runner no rule here applies.
   */
  first: boolean;
  /** How long the runner ran no checks before it resumed. null = unknown. */
  awayMs: number | null;
  /** When the runner resumed (its first run after the restart or pause). */
  resumedAt: number;
}

/**
 * Results that settle nothing about the target, so the next run is still the
 * first one: skipped runs, our own failures, and results nobody published.
 */
const UNSETTLED_REASONS = new Set([
  'disabled', 'domain-only', 'heartbeat-no-ping-yet', 'dns_grace', 'probe_blocked',
  'internal-error', 'aborted', 'superseded',
]);

export class ResumeTracker {
  private disabledAt: number | null = null;
  private lastSeenAt: number | null = null;
  private awayMs: number | null = null;
  private resumedAt = 0;
  private readonly settled = new Set<string>();

  /** At boot: when the previous process last ran a check. */
  noteLastSeen(at: number | null): void {
    if (at !== null) this.lastSeenAt = Math.max(this.lastSeenAt ?? 0, at);
  }

  /**
   * Call when a run starts. A new process, and a new `deployModeDisabledAt`
   * (a pause ended, with or without a restart), start a new count. A value
   * from before we resumed is an old pause we only now read about (the read at
   * boot can fail): the count goes on, or a long absence would look short.
   */
  begin(checkId: string, deployModeDisabledAt: number, now: number): ResumeRun {
    const known = this.disabledAt;
    this.disabledAt = deployModeDisabledAt;
    if (known === null || (known !== deployModeDisabledAt && deployModeDisabledAt > this.resumedAt)) {
      this.awayMs = this.lastSeenAt === null ? null : Math.max(0, now - this.lastSeenAt);
      this.resumedAt = now;
      this.settled.clear();
    }
    this.lastSeenAt = now;
    return { first: this.awayMs !== null && !this.settled.has(checkId), awayMs: this.awayMs, resumedAt: this.resumedAt };
  }

  /** Call when a run is over. */
  finish(checkId: string, result: { reason?: string }): void {
    if (!result.reason || !UNSETTLED_REASONS.has(result.reason)) this.settled.add(checkId);
  }
}

/** The process-wide tracker: processOneCheck and the runner's schedule share it. */
export const serverResume = new ResumeTracker();

/**
 * When the previous process last ran a check, read from the docs loaded at
 * boot anyway. One check's `lastChecked` says little: the runner lets it go
 * stale for up to a day. The newest ones in a whole region do: a clean stop
 * writes them all, and after a crash they are at most about an hour old. The
 * few newest are skipped, because a "check now" during our absence also
 * writes the field.
 */
export function lastSeenFrom(docs: Iterable<{ lastChecked?: unknown }>, now: number): number | null {
  const times: number[] = [];
  for (const { lastChecked } of docs) {
    if (typeof lastChecked === 'number' && lastChecked > 0 && lastChecked <= now) times.push(lastChecked);
  }
  if (times.length === 0) return null;
  times.sort((a, b) => b - a);
  return times[Math.min(LAST_SEEN_RANK, times.length) - 1];
}

/**
 * A recovery that is stored but not sent: found by the first run after an
 * absence longer than OLD_NEWS_AFTER_MS, or than the check's own interval when
 * that is longer (a daily check is always up to a day late).
 *
 * Only while first runs are due. A check that arrives later (created, or moved
 * here from the other region) was not waiting for us.
 */
export function isOldRecovery(
  run: ResumeRun,
  change: { from: string; to: string; checkFrequencyMinutes?: number | null; now: number },
): boolean {
  if (!run.first || run.awayMs === null) return false;
  if (change.from !== 'offline' || change.to === 'offline') return false;
  const intervalMs = Math.max(0, Number(change.checkFrequencyMinutes) || 0) * 60_000;
  if (change.now - run.resumedAt > intervalMs * 1.2 + 15 * 60_000) return false;
  return run.awayMs > Math.max(OLD_NEWS_AFTER_MS, intervalMs);
}

/**
 * The failure count to start the first run with, or null to keep it. A streak
 * that is older than the confirmation window would confirm a DOWN with a
 * single new failure. A streak inside the window simply goes on. A check that
 * is already offline keeps its history.
 */
export function restartedStreak(
  run: ResumeRun,
  check: { status?: string; consecutiveFailures?: number; lastFailureTime?: number | null },
  now: number,
  confirmationWindowMs: number,
): { consecutiveFailures: 0; lastFailureTime: null } | null {
  if (!run.first || check.status === 'offline' || !(Number(check.consecutiveFailures) > 0)) return null;
  const since = check.lastFailureTime;
  if (typeof since === 'number' && now - since <= confirmationWindowMs) return null;
  return { consecutiveFailures: 0, lastFailureTime: null };
}

/**
 * How many failures in a row make a DOWN in this run. With quick rechecks off
 * the owner's own number stands: another run could be a day away.
 */
export function attemptsForDown(
  run: ResumeRun,
  configured: number,
  opts: { peerConfirmedDown: boolean; immediateRecheck: boolean },
): number {
  if (!run.first || opts.peerConfirmedDown || !opts.immediateRecheck) return configured;
  return Math.max(2, configured);
}

/**
 * How far from its due time a ping may have come and still count as lost while
 * we were away. Much shorter than the grace period of a slow check: with 4.8
 * hours of slack, a daily job that stopped would get an extra day of silence
 * from any deploy in those hours.
 */
export const LOST_PING_SLACK_MS = 15 * 60 * 1000;

/**
 * True when a heartbeat ping was due while the runner was away, so nobody can
 * say it was missed. A ping can come a little early or late (never more than
 * `graceMs`), so a due time just outside the absence counts too. Any other ping
 * counts as missed as usual.
 */
export function pingMayBeLost(
  run: ResumeRun,
  check: { status?: string; lastPingAt: number; intervalMs: number; graceMs: number },
): boolean {
  if (!run.first || run.awayMs === null || check.status === 'offline') return false;
  const dueAt = check.lastPingAt + check.intervalMs;
  const slack = Math.min(check.graceMs, LOST_PING_SLACK_MS);
  return dueAt + slack >= run.resumedAt - run.awayMs && dueAt - slack <= run.resumedAt;
}
