/**
 * Shares the runner's check slots between accounts.
 *
 * The runner has one pool of slots. This module decides which due checks may
 * take one: at most N per account (by plan), at most N for all Free accounts
 * together, and fair turns between accounts when slots are short.
 *
 * There is no second queue. A check that has to wait simply stays in the
 * schedule with its old due time, so it keeps its place, cannot be lost and
 * cannot run twice. order() picks from the due list, take() records a slot,
 * release() gives it back.
 *
 * Fair turns: every candidate is ranked by the slot it would be for its
 * account (first, second, third, ...). Lower ranks go first, then accounts that
 * used little slot time lately, then the check that has been due longest. An
 * account with nothing running is therefore always ahead of one that already
 * holds slots, and an account with quick checks ahead of one with slow checks.
 *
 * Borrowing: while less than a set share of the pool is in use, checks may go
 * past the limits, so a limit costs nothing when there is room. From that share
 * on, the remaining slots go only to accounts inside their limits. A running
 * check is never stopped, so the rest of the pool must cover everyone else.
 * There is no borrowing while the runner warms up. A second Free limit (the
 * ceiling) counts borrowed slots too, so that Free accounts can never take the
 * part of the pool that is meant for paying ones.
 *
 * Within an account, checks whose failure waits to be confirmed go first and
 * checks that are already down go last. Repeats of a down check never borrow.
 *
 * Modes (RUNNER_SLOT_LIMITS_MODE):
 *   off      nothing is limited or counted
 *   log      nothing is limited, but what a limit would have held back is counted
 *   enforce  limits and fair turns apply
 *
 * No imports and no clock, so it can be unit-tested (same pattern as
 * in-flight-guard.ts).
 */

export type SlotTier = 'free' | 'indie' | 'nano' | 'pro';
export type SlotLimitMode = 'off' | 'log' | 'enforce';

export interface SlotLimits {
  mode: SlotLimitMode;
  /** Slots one account may hold at once. Infinity = no limit. */
  perAccount: Record<SlotTier, number>;
  /** Slots all Free accounts may hold together. Infinity = no limit. */
  freeTotal: number;
  /**
   * Slots all Free accounts may hold together with borrowed ones included. The
   * rest of the pool is always kept for paying accounts. Infinity = no limit.
   */
  freeCeiling: number;
  /** Share of the pool, 0 to 1, below which checks may go past the limits. 0 = never. */
  borrowBelow: number;
}

/** The fields of a check this module reads. */
export interface SlotCheck {
  id: string;
  userId?: string;
  userTier?: string;
  nextCheckAt?: number | null;
  status?: string;
  consecutiveFailures?: number;
  lastFailureTime?: number | null;
}

/** One held slot. Give it back with release(); a second release does nothing. */
export interface SlotLease {
  readonly account: string;
  readonly free: boolean;
  /** Taken past a limit. Does not count toward the Free total. */
  readonly borrowed: boolean;
  /** How long this module made the check wait for the slot. */
  readonly heldBackMs: number;
  readonly since: number;
  released: boolean;
}

export interface OrderOptions {
  now: number;
  /** Slots that can be handed out right now. */
  freeSlots: number;
  /** Pool size right now. Below the full size while the runner warms up. */
  effectivePool: number;
  /** True for a check that is already claimed or running. */
  isBusy: (checkId: string) => boolean;
}

const TIERS: readonly SlotTier[] = ['free', 'indie', 'nano', 'pro'];
const TIER_RANK: Record<SlotTier, number> = { free: 0, indie: 1, nano: 2, pro: 3 };
const TOP_IN_HEALTH = 20;
const TOP_IN_LOG = 5;
/** A down check that has waited this long is no longer put last. */
const DOWN_LAST_MAX_WAIT_MS = 5 * 60_000;
/**
 * A check that is due is offered on every dispatcher tick. A gap longer than
 * this means the dispatcher stood still. The gap itself is not a wait for a
 * slot, but the wait before it still counts.
 */
const OFFER_GAP_MS = 5_000;
/** A waiting check that was not offered for this long is forgotten. */
const OFFER_FORGET_MS = 10 * 60_000;
/** Share of the pool that should stay out of reach of Free accounts. */
const PAYING_ROOM_SHARE = 0.1;
/**
 * Free accounts may borrow up to this share of the Free ceiling. The last part
 * stays open for Free accounts inside their limit, so one that borrows does not
 * hold up the others.
 */
const FREE_BORROW_SHARE = 0.85;
/** How long an account keeps the highest plan seen on its checks. */
const PLAN_MEMORY_MS = 15 * 60_000;
/** An internal error is logged at most this often. */
const ERROR_LOG_MS = 60_000;
/** Used slot time counts half after this long. */
const USAGE_HALF_LIFE_MS = 10 * 60_000;
/** Accounts are compared in steps that double from here, so near equals go by due time. */
const USAGE_STEP_MS = 30_000;

const tierOf = (value: unknown): SlotTier =>
  TIERS.includes(value as SlotTier) ? (value as SlotTier) : 'free';
const isDown = (check: SlotCheck): boolean => check.status === 'offline';
const dueAt = (check: SlotCheck): number => check.nextCheckAt ?? 0;
const accountOf = (check: SlotCheck): string => check.userId || 'unknown';
/** JSON has no Infinity. null in /health means "no limit". */
const jsonLimit = (n: number): number | null => (Number.isFinite(n) ? n : null);

/** Read the settings from the environment. Anything unset or invalid means no limit. */
export function readSlotLimits(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = () => {},
): SlotLimits {
  const limit = (name: string): number => {
    const raw = env[name]?.trim();
    if (!raw) return Infinity;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) return n;
    warn(`${name}=${raw} is not a whole number of 1 or more, so it is ignored (no limit)`);
    return Infinity;
  };

  const rawBorrow = env.RUNNER_SLOTS_BORROW_BELOW_PERCENT?.trim();
  let borrowBelow = 0;
  if (rawBorrow) {
    const percent = Number(rawBorrow);
    if (Number.isInteger(percent) && percent >= 0 && percent <= 100) borrowBelow = percent / 100;
    else warn(`RUNNER_SLOTS_BORROW_BELOW_PERCENT=${rawBorrow} is not a whole number from 0 to 100, so it is ignored (no borrowing)`);
  }

  const rawMode = env.RUNNER_SLOT_LIMITS_MODE?.trim().toLowerCase();
  let mode: SlotLimitMode = 'off';
  if (rawMode === 'log' || rawMode === 'enforce') mode = rawMode;
  else if (rawMode && rawMode !== 'off') {
    warn(`RUNNER_SLOT_LIMITS_MODE=${rawMode} is unknown, so slot limits are off (use off, log or enforce)`);
  }

  const freeTotal = limit('RUNNER_SLOTS_FREE_TOTAL');
  const freeCeiling = limit('RUNNER_SLOTS_FREE_CEILING');
  return {
    mode,
    perAccount: {
      free: limit('RUNNER_SLOTS_PER_ACCOUNT_FREE'),
      indie: limit('RUNNER_SLOTS_PER_ACCOUNT_INDIE'),
      nano: limit('RUNNER_SLOTS_PER_ACCOUNT_NANO'),
      pro: limit('RUNNER_SLOTS_PER_ACCOUNT_PRO'),
    },
    freeTotal,
    // Without a ceiling of its own the Free total covers borrowed slots too.
    freeCeiling: Number.isFinite(freeCeiling) ? freeCeiling : freeTotal,
    borrowBelow,
  };
}

/** True while a check has failed but is not declared down yet. */
function isConfirming(check: SlotCheck, windowMs: number): boolean {
  return (
    Number(check.consecutiveFailures ?? 0) > 0 &&
    check.status !== 'offline' &&
    typeof check.lastFailureTime === 'number' &&
    typeof check.nextCheckAt === 'number' &&
    check.nextCheckAt - check.lastFailureTime <= windowMs
  );
}

/**
 * Down confirmation wants several failures inside a time window, and declares
 * the check down early once the window has passed. Time this module made the
 * check wait must not use up that window, so this returns the failure start
 * moved by exactly that wait, or null when there is nothing to move. Any other
 * delay (a deploy pause, a restart) stays in, so the rules for those see the
 * true age of the failures.
 */
export function failureStartWithoutWait(check: SlotCheck, heldBackMs: number, windowMs: number): number | null {
  if (heldBackMs <= 0 || !isConfirming(check, windowMs)) return null;
  return (check.lastFailureTime as number) + heldBackMs;
}

/** One line with the limits in effect, for the start of the log. */
export function describeSlotLimits(limits: SlotLimits, poolSize: number): string {
  if (limits.mode === 'off') return 'off';
  const show = (n: number) => jsonLimit(n) ?? 'no limit';
  return (
    `${limits.mode} | pool ${poolSize} | per account: ` +
    TIERS.map((t) => `${t} ${show(limits.perAccount[t])}`).join(', ') +
    ` | Free total ${show(limits.freeTotal)}, with borrowed ${show(limits.freeCeiling)} | borrowing below ${Math.round(limits.borrowBelow * 100)}%`
  );
}

/** Settings that are valid one by one but probably not what was meant. */
export function slotLimitWarnings(limits: SlotLimits, poolSize: number): string[] {
  if (limits.mode === 'off') return [];
  const warnings: string[] = [];
  const caps = TIERS.map((t) => limits.perAccount[t]);
  const { freeTotal, freeCeiling } = limits;
  const anyLimit = [...caps, freeTotal, freeCeiling].some(Number.isFinite);
  if (!anyLimit) {
    warnings.push(`mode is ${limits.mode} but no limit is set, so ${limits.mode === 'enforce' ? 'only fair turns apply' : 'there is nothing to report'}`);
  }
  TIERS.forEach((t, i) => {
    if (Number.isFinite(caps[i]) && caps[i] > poolSize) warnings.push(`the ${t} limit (${caps[i]}) is larger than the pool (${poolSize}), so it never applies`);
  });
  if (freeCeiling < freeTotal && Number.isFinite(freeTotal)) {
    warnings.push(`the Free ceiling (${freeCeiling}) is below the Free total (${freeTotal}), so the total never applies`);
  }
  const mostFree = Math.min(freeCeiling, poolSize);
  if (anyLimit && poolSize - mostFree < poolSize * PAYING_ROOM_SHARE) {
    warnings.push(`Free accounts can hold ${mostFree} of ${poolSize} slots together, so paying accounts may find no room (set RUNNER_SLOTS_FREE_CEILING lower)`);
  } else {
    const largest = Math.max(0, ...caps.slice(1).filter((cap) => cap <= poolSize));
    if (mostFree + largest > poolSize) {
      warnings.push(`the Free ceiling (${mostFree}) and one account at the largest limit (${largest}) add up to more than the pool (${poolSize}), so other paying accounts may have to wait`);
    }
  }
  if (limits.borrowBelow >= 1) warnings.push('borrowing is allowed up to 100%, so one account can fill the whole pool');
  return warnings;
}

/** Due checks of one account in one lane, oldest first. Only the first few are kept. */
interface Lane<T> {
  kept: T[];
  /** Due time of the first check that was not kept. */
  overflowAt: number | null;
}

interface AccountPass<T> {
  account: string;
  tier: SlotTier;
  ready: number;
  /** How many of the ready checks are already down. */
  readyDown: number;
  /** Failed, waiting to be confirmed. Goes first. */
  confirming: Lane<T>;
  normal: Lane<T>;
  /** Already down, but waiting so long that it takes turns with `normal`. */
  downLate: Lane<T>;
  /** Already down. Goes last. */
  down: Lane<T>;
  picked: Set<T>;
}

interface Candidate<T> {
  rank: number;
  used: number;
  check: T;
  pass: AccountPass<T>;
}

const emptyLane = <T>(): Lane<T> => ({ kept: [], overflowAt: null });
const lanesOf = <T>(p: AccountPass<T>): Lane<T>[] => [p.confirming, p.normal, p.downLate, p.down];
const byTurn = <T extends SlotCheck>(a: Candidate<T>, b: Candidate<T>): number =>
  a.rank - b.rank || a.used - b.used || dueAt(a.check) - dueAt(b.check);

/** The two Free limits, as they are right now. */
interface FreeLimits {
  total: number;
  ceiling: number;
}

const freeBorrowUpTo = (free: FreeLimits): number =>
  Number.isFinite(free.ceiling) ? Math.floor(free.ceiling * FREE_BORROW_SHARE) : Infinity;

interface Offer {
  /** Wait from before the last standstill of the dispatcher. */
  earnedMs: number;
  since: number;
  seenAt: number;
  dueAt: number;
  failedAt: number;
}

interface AccountWindow {
  tier: SlotTier;
  limit: number;
  peakHeld: number;
  peakWaiting: number;
  longestWaitMs: number;
}

interface WindowSummary {
  accountsAtLimit: number;
  peakWaiting: number;
  longestWaitMs: number;
  peakFreeHeld: number;
  freeTotalReached: boolean;
  accounts: Array<{
    userId: string; tier: SlotTier; limit: number | null;
    peakHeld: number; peakWaiting: number; longestWaitMs: number;
  }>;
}

const emptyWaiting = () => ({ total: 0, accountLimit: 0, freeLimit: 0, pool: 0, longestWaitMs: 0 });

export class SlotLimiter {
  private readonly limits: SlotLimits;
  private readonly poolSize: number;
  private readonly confirmWindowMs: number;

  private readonly heldBy = new Map<string, number>();
  private held = 0;
  private freeHeld = 0;
  /** Free slots per account that were not borrowed. A slot keeps the plan it was taken with. */
  private readonly freeSlotsBy = new Map<string, number>();
  /** What counts toward the Free total: the above, at most the limit for each account. */
  private freeInside = 0;
  /** Picked past a limit by the last order(). */
  private borrowedPicks = new Set<string>();
  /** Highest recent plan per account, for accounts that pay. */
  private readonly plans = new Map<string, { tier: SlotTier; until: number }>();
  /**
   * Checks waiting to be confirmed that are due, and how long they waited.
   * The due and failure times tell a new wait from the old one.
   */
  private readonly offered = new Map<string, Offer>();
  private readonly onError: (message: string) => void;
  private errors = 0;
  private lastErrorLogAt = -Infinity;
  /** Plan per account as seen by the last order(). */
  private tiers = new Map<string, SlotTier>();
  /** Slot time each account used lately, fading out. `ms` is the value at `at`. */
  private readonly usage = new Map<string, { ms: number; at: number }>();

  private waiting = emptyWaiting();
  private windowAccounts = new Map<string, AccountWindow>();
  private windowPeakWaiting = 0;
  private windowLongestWaitMs = 0;
  private windowPeakFreeHeld = 0;
  private windowFreeTotalReached = false;
  private lastWindow: WindowSummary | null = null;
  private readonly peakHeldByTier: Record<SlotTier, number> = { free: 0, indie: 0, nano: 0, pro: 0 };

  constructor(opts: {
    limits: SlotLimits; poolSize: number; confirmWindowMs: number;
    /** Told about an internal error, at most once a minute. */
    onError?: (message: string) => void;
  }) {
    this.onError = opts.onError ?? (() => {});
    this.limits = opts.limits;
    this.poolSize = opts.poolSize;
    this.confirmWindowMs = opts.confirmWindowMs;
  }

  /**
   * The checks to start now, given everything that is due (oldest first).
   * Off and log mode return `due` itself. Enforce returns at most `freeSlots`
   * checks that fit the limits. One pass over `due`; sorting happens only when
   * not everything fits, and never over more than freeSlots checks per account.
   * If this module fails, everything that is due may run.
   */
  order<T extends SlotCheck>(due: T[], opts: OrderOptions): T[] {
    if (this.limits.mode === 'off') return due;
    return this.safely('order', opts.now, due, () => this.choose(due, opts));
  }

  /** Nothing is dispatched right now (a pause). Waiting from before it does not count. */
  forgetWaits(): void {
    this.offered.clear();
  }

  /** The check was edited or removed. */
  forgetCheck(checkId: string): void {
    this.offered.delete(checkId);
  }

  /** An error in here must never stop a check, so it is reported and `fallback` is used. */
  private safely<R>(what: string, now: number, fallback: R, run: () => R): R {
    try {
      return run();
    } catch (err) {
      this.errors++;
      if (now - this.lastErrorLogAt >= ERROR_LOG_MS) {
        this.lastErrorLogAt = now;
        const reason = err instanceof Error ? err.stack ?? err.message : String(err);
        try { this.onError(`${what} failed (${this.errors} errors so far), carrying on without limits: ${reason}`); } catch { /* ignore */ }
      }
      return fallback;
    }
  }

  private choose<T extends SlotCheck>(due: T[], opts: OrderOptions): T[] {
    const enforce = this.limits.mode === 'enforce';
    this.borrowedPicks = new Set();
    const freeSlots = Math.max(0, opts.freeSlots);

    const accounts = new Map<string, AccountPass<T>>();
    for (const check of due) {
      if (opts.isBusy(check.id)) continue;
      const account = accountOf(check);
      let pass = accounts.get(account);
      if (!pass) {
        pass = {
          account, tier: 'free', ready: 0, readyDown: 0, picked: new Set(),
          confirming: emptyLane(), normal: emptyLane(), downLate: emptyLane(), down: emptyLane(),
        };
        accounts.set(account, pass);
      }
      pass.ready++;
      if (isDown(check)) pass.readyDown++;
      // The plan is stored per check and one copy can lag. The highest one
      // wins, so a lagging copy never shrinks a paying account.
      const tier = tierOf(check.userTier);
      if (TIER_RANK[tier] > TIER_RANK[pass.tier]) pass.tier = tier;
      if (!enforce) continue;
      const lane = this.laneFor(check, pass, opts.now);
      if (lane === pass.confirming) this.noteOffered(check, opts.now);
      if (lane.kept.length < freeSlots) lane.kept.push(check);
      else if (lane.overflowAt === null) lane.overflowAt = dueAt(check);
    }
    this.tiers = new Map();
    for (const pass of accounts.values()) {
      pass.tier = this.recentPlan(pass.account, pass.tier, opts.now);
      this.tiers.set(pass.account, pass.tier);
    }

    const free = {
      total: this.scaled(this.limits.freeTotal, opts.effectivePool),
      ceiling: this.scaled(this.limits.freeCeiling, opts.effectivePool),
    };
    const borrowUpTo =
      opts.effectivePool >= this.poolSize ? Math.floor(this.poolSize * this.limits.borrowBelow) : 0;
    const picks = enforce ? this.pick(accounts, freeSlots, free, borrowUpTo, opts.now) : due;
    this.measure(accounts, free, borrowUpTo, opts.now);
    return picks;
  }

  /** Record that a check takes a slot. Call right after claiming it. */
  take(check: SlotCheck, now: number): SlotLease | null {
    if (this.limits.mode === 'off') return null;
    return this.safely('take', now, null, () => {
      const account = accountOf(check);
      const tier = this.tiers.get(account) ?? tierOf(check.userTier);
      const offer = this.offered.get(check.id);
      this.offered.delete(check.id);
      const lease: SlotLease = {
        account,
        free: tier === 'free',
        borrowed: this.borrowedPicks.has(check.id),
        heldBackMs: offer && sameWait(offer, check) ? waitedMs(offer, now) : 0,
        since: now,
        released: false,
      };
      const held = (this.heldBy.get(account) ?? 0) + 1;
      this.heldBy.set(account, held);
      this.held++;
      if (held > this.peakHeldByTier[tier]) this.peakHeldByTier[tier] = held;
      const seen = this.windowAccounts.get(account);
      if (seen && held > seen.peakHeld) seen.peakHeld = held;
      if (lease.free) {
        this.freeHeld++;
        if (!lease.borrowed) this.countFree(account, 1);
        if (this.freeInside > this.windowPeakFreeHeld) this.windowPeakFreeHeld = this.freeInside;
      }
      return lease;
    });
  }

  /** Give a slot back. Safe to call twice and with null. */
  release(lease: SlotLease | null, now: number): void {
    if (!lease || lease.released) return;
    lease.released = true;
    this.safely('release', now, undefined, () => {
      this.held--;
      if (lease.free) {
        this.freeHeld--;
        if (!lease.borrowed) this.countFree(lease.account, -1);
      }
      const left = (this.heldBy.get(lease.account) ?? 0) - 1;
      if (left > 0) this.heldBy.set(lease.account, left);
      else this.heldBy.delete(lease.account);
      const ms = this.usedMs(lease.account, now) + Math.max(0, now - lease.since);
      this.usage.set(lease.account, { ms, at: now });
    });
  }

  /** The failure start this run should use, see failureStartWithoutWait(). null = keep it. */
  failureStart(check: SlotCheck, lease: SlotLease | null): number | null {
    if (this.limits.mode !== 'enforce' || !lease) return null;
    return failureStartWithoutWait(check, lease.heldBackMs, this.confirmWindowMs);
  }

  private countFree(account: string, change: 1 | -1): void {
    const limit = this.limits.perAccount.free;
    const before = this.freeSlotsBy.get(account) ?? 0;
    const after = before + change;
    if (after > 0) this.freeSlotsBy.set(account, after);
    else this.freeSlotsBy.delete(account);
    this.freeInside += Math.min(after, limit) - Math.min(before, limit);
  }

  private noteOffered(check: SlotCheck, now: number): void {
    const offer = this.offered.get(check.id);
    if (offer && sameWait(offer, check)) {
      if (now - offer.seenAt > OFFER_GAP_MS) {
        offer.earnedMs = waitedMs(offer, now);
        offer.since = now;
      }
      offer.seenAt = now;
    } else this.offered.set(check.id, { earnedMs: 0, since: now, seenAt: now, dueAt: dueAt(check), failedAt: check.lastFailureTime as number });
  }

  /**
   * The plan to use for an account. Each check carries its own copy, and a copy
   * can lag or fall back to Free when the plan could not be read. So the
   * highest plan seen counts for a while, and a real downgrade follows then.
   */
  private recentPlan(account: string, seen: SlotTier, now: number): SlotTier {
    const known = this.plans.get(account);
    if (known && known.until > now && TIER_RANK[known.tier] > TIER_RANK[seen]) return known.tier;
    if (seen === 'free') this.plans.delete(account);
    else this.plans.set(account, { tier: seen, until: now + PLAN_MEMORY_MS });
    return seen;
  }

  /** For /health. */
  snapshot(): Record<string, unknown> {
    return this.safely('snapshot', this.lastErrorLogAt, { mode: this.limits.mode }, () => this.health());
  }

  private health(): Record<string, unknown> {
    const { mode, perAccount, freeTotal, freeCeiling, borrowBelow } = this.limits;
    if (mode === 'off') return { mode };
    return {
      mode,
      limits: {
        perAccount: Object.fromEntries(TIERS.map((t) => [t, jsonLimit(perAccount[t])])),
        freeTotal: jsonLimit(freeTotal),
        freeCeiling: jsonLimit(freeCeiling),
        borrowBelowPercent: Math.round(borrowBelow * 100),
      },
      held: { total: this.held, free: this.freeHeld, accounts: this.heldBy.size },
      // As of the last dispatcher tick. In log mode: what would be waiting.
      waiting: { ...this.waiting },
      // Highest number of slots one account held since start, per plan.
      peakHeldByTier: { ...this.peakHeldByTier },
      lastWindow: this.lastWindow,
      // Internal errors since start. Should be 0.
      errors: this.errors,
    };
  }

  /**
   * Close the current reporting window. Returns a log line when something was
   * held back (or would have been), otherwise null.
   */
  closeWindow(now: number): string | null {
    if (this.limits.mode === 'off') return null;
    return this.safely('closeWindow', now, null, () => this.summarise(now));
  }

  private summarise(now: number): string | null {
    const { mode, freeTotal } = this.limits;
    for (const account of this.usage.keys()) {
      if (this.usedMs(account, now) < 1_000) this.usage.delete(account);
    }
    for (const [account, plan] of this.plans) if (plan.until <= now) this.plans.delete(account);
    for (const [id, offer] of this.offered) if (now - offer.seenAt > OFFER_FORGET_MS) this.offered.delete(id);
    const accounts = [...this.windowAccounts.entries()]
      .map(([userId, a]) => ({ userId, ...a, limit: jsonLimit(a.limit) }))
      .sort((a, b) => b.peakWaiting - a.peakWaiting);
    const summary: WindowSummary = {
      accountsAtLimit: accounts.length,
      peakWaiting: this.windowPeakWaiting,
      longestWaitMs: this.windowLongestWaitMs,
      peakFreeHeld: this.windowPeakFreeHeld,
      freeTotalReached: this.windowFreeTotalReached,
      accounts: accounts.slice(0, TOP_IN_HEALTH),
    };
    this.lastWindow = summary;
    this.windowAccounts = new Map();
    this.windowPeakWaiting = 0;
    this.windowLongestWaitMs = 0;
    this.windowPeakFreeHeld = this.freeInside;
    this.windowFreeTotalReached = false;

    if (summary.peakWaiting === 0) return null;
    const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
    const top = summary.accounts.slice(0, TOP_IN_LOG)
      .map((a) => `${a.userId} (${a.tier} ${a.peakHeld}/${a.limit}, waiting ${a.peakWaiting})`)
      .join(', ');
    return (
      `[SlotLimits] ${mode === 'log' ? 'log only, would hold back' : 'holding back'} up to ${summary.peakWaiting} checks` +
      (mode === 'log' ? '' : `, longest wait ${seconds(summary.longestWaitMs)}`) +
      ` | accounts at limit: ${summary.accountsAtLimit}` +
      ` | Free slots peak ${summary.peakFreeHeld}/${jsonLimit(freeTotal) ?? 'no limit'}${summary.freeTotalReached ? ' (reached)' : ''}` +
      (top ? ` | ${top}` : '')
    );
  }

  private usedMs(account: string, now: number): number {
    const used = this.usage.get(account);
    return used ? used.ms * 2 ** (-Math.max(0, now - used.at) / USAGE_HALF_LIFE_MS) : 0;
  }

  /** The Free limits shrink with the pool while the runner warms up. */
  private scaled(limit: number, effectivePool: number): number {
    if (!Number.isFinite(limit) || effectivePool >= this.poolSize) return limit;
    return Math.max(1, Math.ceil((limit * effectivePool) / this.poolSize));
  }

  private laneFor<T extends SlotCheck>(check: T, pass: AccountPass<T>, now: number): Lane<T> {
    if (isDown(check)) return now - dueAt(check) > DOWN_LAST_MAX_WAIT_MS ? pass.downLate : pass.down;
    return isConfirming(check, this.confirmWindowMs) ? pass.confirming : pass.normal;
  }

  private pick<T extends SlotCheck>(
    accounts: Map<string, AccountPass<T>>, freeSlots: number, free: FreeLimits, borrowUpTo: number, now: number,
  ): T[] {
    if (freeSlots === 0) return [];
    const inside: Candidate<T>[] = [];
    const borrowers: Candidate<T>[] = [];
    const mayBorrow = this.held < borrowUpTo;
    for (const pass of accounts.values()) {
      const held = this.heldBy.get(pass.account) ?? 0;
      const room = Math.max(0, Math.min(freeSlots, this.limits.perAccount[pass.tier] - held));
      if (room === 0 && !mayBorrow) continue;
      const used = Math.floor(Math.log2(1 + this.usedMs(pass.account, now) / USAGE_STEP_MS));
      inOrder(pass).forEach((check, i) => {
        if (i < room) inside.push({ rank: held + i, used, check, pass });
        else if (mayBorrow && !isDown(check)) borrowers.push({ rank: held + i, used, check, pass });
      });
    }

    const picks: T[] = [];
    const start = ({ check, pass }: Candidate<T>) => {
      pass.picked.add(check);
      picks.push(check);
    };

    let freeRoom = free.total - this.freeInside;
    let freeCeilingRoom = free.ceiling - this.freeHeld;
    let freePicked = 0;
    if (inside.length > Math.min(freeSlots, freeRoom, freeCeilingRoom)) inside.sort(byTurn);
    for (const candidate of inside) {
      if (picks.length >= freeSlots) break;
      if (candidate.pass.tier === 'free') {
        if (freeCeilingRoom <= 0) continue;
        if (freeRoom <= 0) {
          if (mayBorrow && !isDown(candidate.check)) borrowers.push(candidate);
          continue;
        }
        freeRoom--;
        freeCeilingRoom--;
        freePicked++;
      }
      start(candidate);
    }

    let freeBorrowRoom = freeBorrowUpTo(free) - this.freeHeld - freePicked;
    let borrowRoom = Math.min(freeSlots, borrowUpTo - this.held) - picks.length;
    if (borrowers.length > Math.min(borrowRoom, freeBorrowRoom)) borrowers.sort(byTurn);
    for (const candidate of borrowers) {
      if (borrowRoom <= 0) break;
      if (candidate.pass.tier === 'free') {
        if (freeBorrowRoom <= 0) continue;
        freeBorrowRoom--;
      }
      borrowRoom--;
      this.borrowedPicks.add(candidate.check.id);
      start(candidate);
    }
    return picks;
  }

  /** Count what is (or, in log mode, would be) held back after this tick. */
  private measure<T extends SlotCheck>(
    accounts: Map<string, AccountPass<T>>, free: FreeLimits, borrowUpTo: number, now: number,
  ): void {
    const enforce = this.limits.mode === 'enforce';
    const waiting = emptyWaiting();
    // Free checks inside their own account's limit: how many more slots they
    // ask for, and how many of those they got on this tick.
    let freeAsked = 0;
    let freePickedInside = 0;
    let freePicked = 0;
    // Log mode: what enforcing would have let through by borrowing.
    let wouldBorrow = 0;
    let freeWouldBorrow = 0;
    if (!enforce && borrowUpTo > 0) {
      let wantedInside = this.held;
      let freeWanted = this.freeHeld;
      for (const pass of accounts.values()) {
        const held = this.heldBy.get(pass.account) ?? 0;
        const more = Math.min(held + pass.ready, this.limits.perAccount[pass.tier]) - held;
        wantedInside += more;
        if (pass.tier === 'free') freeWanted += more;
      }
      freeWouldBorrow = Math.max(0, freeBorrowUpTo(free) - freeWanted);
      wouldBorrow = Math.max(0, borrowUpTo - wantedInside);
    }

    for (const pass of accounts.values()) {
      const held = this.heldBy.get(pass.account) ?? 0;
      const limit = this.limits.perAccount[pass.tier];
      const picked = pass.picked.size;
      let overLimit = Math.max(0, held + pass.ready - Math.max(limit, held + picked));
      if (!enforce) {
        const room = pass.tier === 'free' ? Math.min(wouldBorrow, freeWouldBorrow) : wouldBorrow;
        const borrowed = Math.min(room, Math.max(0, overLimit - pass.readyDown));
        wouldBorrow -= borrowed;
        if (pass.tier === 'free') freeWouldBorrow -= borrowed;
        overLimit -= borrowed;
      }
      if (pass.tier === 'free') {
        const asked = Math.max(0, Math.min(held + pass.ready, limit) - held);
        freeAsked += asked;
        freePickedInside += Math.min(asked, picked);
        freePicked += picked;
      }
      let waitMs = 0;
      if (enforce && picked < pass.ready) {
        waitMs = Math.max(0, now - oldestWaiting(pass, now));
        waiting.total += pass.ready - picked;
        waiting.longestWaitMs = Math.max(waiting.longestWaitMs, waitMs);
      }
      if (overLimit > 0) {
        waiting.accountLimit += overLimit;
        this.noteAccount(pass, limit, held + picked, overLimit, waitMs);
      }
    }

    if (enforce) {
      const freeTotalFull =
        this.freeInside + freePickedInside >= free.total || this.freeHeld + freePicked >= free.ceiling;
      waiting.freeLimit = freeTotalFull ? Math.max(0, freeAsked - freePickedInside) : 0;
      waiting.pool = Math.max(0, waiting.total - waiting.accountLimit - waiting.freeLimit);
    } else {
      waiting.freeLimit = Math.max(0, this.freeInside + freeAsked - free.total, this.freeHeld + freeAsked - free.ceiling);
      waiting.total = waiting.accountLimit + waiting.freeLimit;
    }

    this.waiting = waiting;
    this.windowPeakWaiting = Math.max(this.windowPeakWaiting, waiting.total);
    this.windowLongestWaitMs = Math.max(this.windowLongestWaitMs, waiting.longestWaitMs);
    if (waiting.freeLimit > 0) this.windowFreeTotalReached = true;
  }

  private noteAccount(
    pass: { account: string; tier: SlotTier }, limit: number, held: number, waiting: number, waitMs: number,
  ): void {
    const seen = this.windowAccounts.get(pass.account);
    if (!seen) {
      this.windowAccounts.set(pass.account, {
        tier: pass.tier, limit, peakHeld: held, peakWaiting: waiting, longestWaitMs: waitMs,
      });
      return;
    }
    seen.tier = pass.tier;
    seen.limit = limit;
    seen.peakHeld = Math.max(seen.peakHeld, held);
    seen.peakWaiting = Math.max(seen.peakWaiting, waiting);
    seen.longestWaitMs = Math.max(seen.longestWaitMs, waitMs);
  }
}

/** True when an offer still describes the wait this check is in. */
function sameWait(offer: Offer, check: SlotCheck): boolean {
  return offer.dueAt === dueAt(check) && offer.failedAt === check.lastFailureTime;
}

/** How long a check waited for a slot, without the time the dispatcher stood still. */
function waitedMs(offer: Offer, now: number): number {
  const until = now - offer.seenAt > OFFER_GAP_MS ? offer.seenAt : now;
  return offer.earnedMs + until - offer.since;
}

/** An account's kept checks in the order they should run. */
function inOrder<T extends SlotCheck>(pass: AccountPass<T>): T[] {
  const { confirming, normal, downLate, down } = pass;
  const middle = downLate.kept.length === 0
    ? normal.kept
    : [...normal.kept, ...downLate.kept].sort((a, b) => dueAt(a) - dueAt(b));
  return [...confirming.kept, ...middle, ...down.kept];
}

/** Due time of the oldest check of an account that was not picked. */
function oldestWaiting<T extends SlotCheck>(pass: AccountPass<T>, now: number): number {
  let oldest = now;
  for (const lane of lanesOf(pass)) {
    // Each lane is in due order, so its first check left behind is its oldest.
    const left = lane.kept.find((check) => !pass.picked.has(check));
    oldest = Math.min(oldest, left ? dueAt(left) : lane.overflowAt ?? now);
  }
  return oldest;
}
