/**
 * A model of the runner's dispatcher on virtual time, for slot-limiter tests.
 *
 * It uses the real CheckSchedule, InFlightGuard and SlotLimiter and replays
 * dispatch() and the worker's finally from runner.ts. Probes are replaced by
 * durations: a healthy check holds its slot briefly, a silent one (the target
 * never answers) holds it for the whole timeout. Failures follow the rules in
 * functions/src/checks.ts: a recheck soon after the first failures, down after
 * three failures, or earlier when the confirmation window has passed. Deploy
 * pauses, restarts and plan changes can be added, and the first run after a
 * pause follows the real rules in functions/src/server-resume.ts.
 */

// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { ResumeTracker, attemptsForDown, restartedStreak } from '../../../functions/lib/server-resume.js';
import { CheckSchedule } from '../check-schedule.js';
import { InFlightGuard } from '../in-flight-guard.js';
import { SlotLimiter, type SlotLimits, type SlotTier } from '../slot-limiter.js';

const TICK_MS = 500;
const RECHECK_MS = 30_000;
const CONFIRM_WINDOW_MS = 5 * 60_000;
const ATTEMPTS = 3;

export interface SimAccount {
  id: string;
  tier: SlotTier;
  intervalMs: number;
  healthy?: number;
  silent?: number;
  /** When the account arrives, and over how long its first checks are spread. */
  startMs?: number;
  spreadMs?: number;
}

export interface SimOptions {
  pool: number;
  limits: SlotLimits;
  accounts: SimAccount[];
  durationMs: number;
  /** Starts and waits before this are not counted. */
  measureFromMs?: number;
  healthyMs?: number;
  silentMs?: number;
  /** Pool size by time since the start or the last resume, for the warm-up. */
  effectivePool?: (sinceResumeMs: number) => number;
  /** Nothing is dispatched in between. With `restart` the runner's memory is lost too. */
  pauses?: Array<{ fromMs: number; toMs: number; restart?: boolean }>;
  /** An account's checks get another plan. `share` of them (default all) learn it. */
  planChanges?: Array<{ atMs: number; account: string; tier: SlotTier; share?: number }>;
}

export interface SimResult {
  /** Wait from due to start per account, sorted, in ms. Healthy checks only. */
  waits: Map<string, number[]>;
  /** Highest number of slots held at once, per account. */
  peakHeld: Map<string, number>;
  peakTotal: number;
  peakFree: number;
  averageHeld: number;
  /** Times a check was started while it was still running. */
  doubleRuns: number;
  /** Checks that never ran. */
  neverRan: number;
  /** Fewest failed probes behind any down verdict. */
  fewestFailuresAtDown: number;
  downs: number;
  /** Down verdicts that counted failures from before a pause outside the window. */
  staleDowns: number;
  /** Down verdicts per account, in ms since the start, in order. */
  downAtMs: Map<string, number[]>;
  /** Longest stretch without any check finishing. */
  longestStallMs: number;
  limiter: SlotLimiter;
  logLines: string[];
  heldAtEnd: number;
  slowestOrderMs: number;
}

/** Small seeded generator, so every run is the same. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const percentile = (sorted: number[], p: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

export async function simulate(opts: SimOptions): Promise<SimResult> {
  const { pool, accounts, durationMs, healthyMs = 1_100, silentMs = 60_000 } = opts;
  const measureFrom = opts.measureFromMs ?? 0;
  const t0 = 1_000_000_000_000;
  const rnd = random(7);

  const intervals = new Map<string, number>();
  const silent = new Set<string>();
  const docs: Array<{ id: string; data: () => Record<string, unknown> }> = [];
  for (const account of accounts) {
    const total = (account.healthy ?? 0) + (account.silent ?? 0);
    for (let i = 0; i < total; i++) {
      const id = `${account.id}/${i}`;
      intervals.set(id, account.intervalMs);
      if (i >= (account.healthy ?? 0)) silent.add(id);
      const nextCheckAt = t0 + 1 + (account.startMs ?? 0) + Math.floor(rnd() * (account.spreadMs ?? account.intervalMs));
      docs.push({
        id,
        data: () => ({ userId: account.id, userTier: account.tier, status: 'online', consecutiveFailures: 0, nextCheckAt }),
      });
    }
  }
  let schedule = new CheckSchedule();
  const fakeFirestore = { collection: () => ({ where: () => ({ get: async () => ({ docs }) }) }) };
  await schedule.init('vps-eu-1', fakeFirestore as never, { now: t0 });

  let inFlight = new InFlightGuard();
  const executing = new Set<string>();
  const newLimiter = () => new SlotLimiter({
    limits: opts.limits, poolSize: pool, confirmWindowMs: CONFIRM_WINDOW_MS,
    onError: (message) => { throw new Error(message); },
  });
  let resume = new ResumeTracker();
  let resumedAt = t0;
  let pauseEndedAt = 0;
  /** Real time of the first failure of each running streak. */
  const streakStart = new Map<string, number>();
  let limiter = newLimiter();
  // Running probes in buckets of finish time, so a tick only looks at its own.
  const finishing = new Map<number, Array<() => void>>();

  const waits = new Map<string, number[]>();
  const heldBy = new Map<string, number>();
  const peakHeld = new Map<string, number>();
  const downAtMs = new Map<string, number[]>();
  const ran = new Set<string>();
  const logLines: string[] = [];
  let free = 0;
  let peakFree = 0;
  let peakTotal = 0;
  let heldSum = 0;
  let ticks = 0;
  let doubleRuns = 0;
  let downs = 0;
  let staleDowns = 0;
  let fewestFailuresAtDown = Infinity;
  let lastFinish = t0;
  let longestStallMs = 0;
  let slowestOrderMs = 0;

  for (let now = t0; now <= t0 + durationMs; now += TICK_MS) {
    const elapsed = now - t0;
    for (const finish of finishing.get(now) ?? []) finish();
    finishing.delete(now);
    if (elapsed % 60_000 === 0) {
      const line = limiter.closeWindow(now);
      if (line) logLines.push(line);
    }

    for (const change of opts.planChanges ?? []) {
      if (change.atMs !== elapsed) continue;
      const own = schedule.getChecksForUser(change.account);
      own.slice(0, Math.ceil(own.length * (change.share ?? 1))).forEach((c) => { c.userTier = change.tier; });
    }

    const pause = opts.pauses?.find((p) => elapsed >= p.fromMs && elapsed <= p.toMs);
    if (pause && elapsed < pause.toMs) {
      limiter.forgetWaits();
      continue;
    }
    if (pause) {
      if (pause.restart) {
        // A new process: only what the stored checks say is left.
        const stored = [...schedule.allChecks()].map((c) => ({ id: c.id, data: () => ({ ...c }) }));
        schedule = new CheckSchedule();
        await schedule.init('vps-eu-1', {
          collection: () => ({ where: () => ({ get: async () => ({ docs: stored }) }) }),
        } as never, { now, random: rnd });
        inFlight = new InFlightGuard();
        limiter = newLimiter();
        resume = new ResumeTracker();
        resume.noteLastSeen(t0 + pause.fromMs);
        executing.clear();
        finishing.clear();
        heldBy.clear();
        free = 0;
      }
      resumedAt = now;
      pauseEndedAt = now;
      lastFinish = now;
    }

    const effectivePool = Math.min(pool, opts.effectivePool?.(now - resumedAt) ?? pool);
    const dueNow = schedule.getDueChecks(now);
    const before = performance.now();
    const due = limiter.order(dueNow, {
      now,
      freeSlots: Math.min(effectivePool - inFlight.size, pool - executing.size),
      effectivePool,
      isBusy: (id) => inFlight.has(id) || executing.has(id),
    });
    slowestOrderMs = Math.max(slowestOrderMs, performance.now() - before);

    for (const check of due) {
      if (inFlight.has(check.id) || executing.has(check.id)) continue;
      if (inFlight.size >= effectivePool) break;
      const token = inFlight.claim(check.id);
      const lease = limiter.take(check, now);
      if (executing.has(check.id)) doubleRuns++;
      executing.add(check.id);
      ran.add(check.id);

      const account: string = check.userId;
      const isFree = check.userTier === 'free';
      const held = (heldBy.get(account) ?? 0) + 1;
      heldBy.set(account, held);
      peakHeld.set(account, Math.max(peakHeld.get(account) ?? 0, held));
      if (isFree) peakFree = Math.max(peakFree, ++free);
      peakTotal = Math.max(peakTotal, executing.size);

      const wasDueAt = check.nextCheckAt;
      const failureStart = limiter.failureStart(check, lease);
      if (failureStart !== null) check.lastFailureTime = failureStart;
      const run = resume.begin(check.id, pauseEndedAt, now);
      const restarted = restartedStreak(run, check, now, CONFIRM_WINDOW_MS);
      if (restarted) {
        Object.assign(check, restarted);
        streakStart.delete(check.id);
      }

      const isSilent = silent.has(check.id);
      if (!isSilent && elapsed >= measureFrom) {
        let list = waits.get(account);
        if (!list) waits.set(account, (list = []));
        list.push(now - wasDueAt);
      }

      const startedAt = now;
      const took = isSilent ? silentMs : healthyMs * (0.5 + rnd());
      const doneAt = startedAt + Math.max(TICK_MS, Math.ceil(took / TICK_MS) * TICK_MS);
      const finish = () => {
        const interval = intervals.get(check.id) as number;
        let next = startedAt + interval * (0.8 + 0.4 * rnd());
        if (isSilent) {
          const failures = check.consecutiveFailures + 1;
          // Set below on the first failure of every streak, so it is there for the second.
          const since = failures > 1 ? check.lastFailureTime! : startedAt;
          const inWindow = startedAt - since <= CONFIRM_WINDOW_MS;
          if (failures === 1) streakStart.set(check.id, startedAt);
          const attempts = attemptsForDown(run, ATTEMPTS, { peerConfirmedDown: true, immediateRecheck: true });
          if (inWindow && failures < attempts) next = startedAt + RECHECK_MS;
          else if (check.status !== 'offline') {
            check.status = 'offline';
            downs++;
            const first = streakStart.get(check.id) as number;
            if (first < pauseEndedAt && run.first && startedAt - first > CONFIRM_WINDOW_MS) staleDowns++;
            fewestFailuresAtDown = Math.min(fewestFailuresAtDown, failures);
            downAtMs.set(account, [...(downAtMs.get(account) ?? []), doneAt - t0]);
          }
          check.consecutiveFailures = failures;
          check.lastFailureTime = since;
        }
        check.lastChecked = startedAt;
        resume.finish(check.id, {});
        schedule.updateNextCheckAt(check.id, Math.round(next));
        inFlight.release(check.id, token);
        executing.delete(check.id);
        limiter.release(lease, doneAt);
        heldBy.set(account, (heldBy.get(account) as number) - 1);
        if (isFree) free--;
        longestStallMs = Math.max(longestStallMs, doneAt - lastFinish);
        lastFinish = doneAt;
      };
      const bucket = finishing.get(doneAt);
      if (bucket) bucket.push(finish);
      else finishing.set(doneAt, [finish]);
    }
    if (elapsed >= measureFrom) {
      heldSum += executing.size;
      ticks++;
    }
  }
  const heldAtEnd = executing.size;
  for (const list of waits.values()) list.sort((a, b) => a - b);

  return {
    waits, peakHeld, peakTotal, peakFree, averageHeld: heldSum / Math.max(1, ticks), doubleRuns,
    neverRan: docs.length - ran.size, fewestFailuresAtDown, downs, staleDowns, downAtMs, longestStallMs,
    limiter, logLines, heldAtEnd, slowestOrderMs,
  };
}
