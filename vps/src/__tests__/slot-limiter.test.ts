/**
 * Slot limits: per account, for all Free accounts together, and fair turns.
 * The last part replays the dispatcher on virtual time (slot-sim.ts). All
 * numbers here are examples.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { ResumeTracker, restartedStreak } from '../../../functions/lib/server-resume.js';
import {
  SlotLimiter, describeSlotLimits, failureStartWithoutWait, readSlotLimits, slotLimitWarnings,
  type SlotCheck, type SlotLease, type SlotLimits,
} from '../slot-limiter.js';
import { percentile, simulate, type SimAccount, type SimOptions, type SimResult } from './slot-sim.js';

const NOW = 1_000_000;
const WINDOW_MS = 300_000;
const NONE = Infinity;

const limits = (over: Partial<Omit<SlotLimits, 'perAccount'>> & { perAccount?: Partial<SlotLimits['perAccount']> } = {}): SlotLimits => ({
  mode: over.mode ?? 'enforce',
  perAccount: { free: 2, indie: 4, nano: 6, pro: 8, ...over.perAccount },
  freeTotal: over.freeTotal ?? NONE,
  freeCeiling: over.freeCeiling ?? NONE,
  borrowBelow: over.borrowBelow ?? 0,
});

function setup(l: SlotLimits, poolSize = 20) {
  const limiter = new SlotLimiter({ limits: l, poolSize, confirmWindowMs: WINDOW_MS });
  const busy = new Set<string>();
  const order = (due: SlotCheck[], freeSlots = poolSize, effectivePool = poolSize) =>
    limiter.order(due, { now: NOW, freeSlots, effectivePool, isBusy: (id) => busy.has(id) });
  const start = (checks: SlotCheck[]): SlotLease[] =>
    checks.map((c) => { busy.add(c.id); return limiter.take(c, NOW) as SlotLease; });
  return { limiter, busy, order, start };
}

const checks = (userId: string, userTier: string, n: number, dueAt = NOW - 1000): SlotCheck[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${userId}${i}`, userId, userTier, nextCheckAt: dueAt + i, status: 'online' }));
const ids = (list: SlotCheck[]) => list.map((c) => c.id);
const byTime = (list: SlotCheck[]) => [...list].sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0));

test('settings: unset means off and no limits', () => {
  const l = readSlotLimits({});
  assert.equal(l.mode, 'off');
  assert.deepEqual(l.perAccount, { free: NONE, indie: NONE, nano: NONE, pro: NONE });
  assert.equal(l.freeTotal, NONE);
  assert.equal(l.borrowBelow, 0);
  assert.equal(readSlotLimits({ RUNNER_SLOTS_BORROW_BELOW_PERCENT: '50' }).borrowBelow, 0.5);
});

test('settings: invalid values warn and mean no limit, never zero slots', () => {
  const warnings: string[] = [];
  const l = readSlotLimits({
    RUNNER_SLOT_LIMITS_MODE: 'Enforce',
    RUNNER_SLOTS_PER_ACCOUNT_FREE: '0',
    RUNNER_SLOTS_PER_ACCOUNT_INDIE: 'abc',
    RUNNER_SLOTS_PER_ACCOUNT_NANO: '7',
    RUNNER_SLOTS_FREE_TOTAL: '-3',
    RUNNER_SLOTS_BORROW_BELOW_PERCENT: '150',
  }, (m) => warnings.push(m));
  assert.equal(l.mode, 'enforce');
  assert.deepEqual(l.perAccount, { free: NONE, indie: NONE, nano: 7, pro: NONE });
  assert.equal(l.freeTotal, NONE);
  assert.equal(l.borrowBelow, 0);
  assert.equal(warnings.length, 4);
  assert.equal(readSlotLimits({ RUNNER_SLOT_LIMITS_MODE: 'on' }, (m) => warnings.push(m)).mode, 'off');
  assert.equal(warnings.length, 5);
});

test('off: the due list comes back untouched and nothing is counted', () => {
  const { limiter, order } = setup(limits({ mode: 'off' }));
  const due = checks('a', 'free', 5);
  assert.equal(order(due, 1), due);
  assert.equal(limiter.take(due[0], NOW), null);
  limiter.release(null, NOW);
  assert.deepEqual(limiter.snapshot(), { mode: 'off' });
  assert.equal(limiter.closeWindow(NOW), null);
});

test('log: nothing is limited, and what would wait is reported', () => {
  const { limiter, order, start } = setup(limits({ mode: 'log', freeTotal: 3 }));
  const due = [...checks('a', 'free', 5), ...checks('b', 'free', 2)];
  assert.equal(order(due, 1), due);
  start(due);
  const s = limiter.snapshot() as { waiting: Record<string, number>; held: Record<string, number> };
  assert.equal(s.waiting.accountLimit, 3, 'a: 5 wanted, 2 allowed');
  assert.equal(s.waiting.freeLimit, 1, 'a and b: 4 inside their limits, 3 allowed together');
  assert.equal(s.held.total, 7);
  const line = limiter.closeWindow(NOW) ?? '';
  assert.match(line, /log only, would hold back up to 4 checks/);
  assert.match(line, /a \(free 5\/2, waiting 3\)/);
  assert.equal(limiter.closeWindow(NOW), null, 'a quiet window logs nothing');
});

test('an account stops at the limit of its plan and continues when a slot comes back', () => {
  const { order, start, limiter } = setup(limits());
  const due = checks('a', 'free', 5);
  const first = order(due);
  assert.deepEqual(ids(first), ['a0', 'a1'], 'oldest first');
  const leases = start(first);
  assert.deepEqual(order(due), []);
  limiter.release(leases[0], NOW);
  assert.deepEqual(ids(order(due)), ['a2'], 'the next one kept its place');
  limiter.release(leases[0], NOW);
  assert.equal(order(due).length, 1, 'a second release of the same slot does nothing');
  assert.equal(setup(limits()).order(checks('p', 'pro', 20)).length, 8);
});

test('one lagging plan copy does not shrink a paying account', () => {
  const { order } = setup(limits());
  assert.equal(order([...checks('p', 'free', 1), ...checks('p', 'pro', 9).slice(1)]).length, 8);
});

test('a missing or unknown plan counts as Free', () => {
  const { order } = setup(limits());
  assert.equal(order(checks('a', 'other', 5)).length, 2);
});

test('Free accounts together leave room for paying ones', () => {
  const { order, start, limiter } = setup(limits({ freeTotal: 5 }), 10);
  const free = ['a', 'b', 'c', 'd', 'e'].flatMap((u) => checks(u, 'free', 4, NOW - 60_000));
  const picked = order([...free, ...checks('p', 'pro', 4)], 10);
  assert.equal(picked.filter((c) => c.userTier === 'free').length, 5);
  assert.equal(picked.filter((c) => c.userTier === 'pro').length, 4);
  assert.equal(new Set(picked.filter((c) => c.userTier === 'free').map((c) => c.userId)).size, 5, 'one each');
  start(picked);
  const s = limiter.snapshot() as { waiting: Record<string, number> };
  assert.deepEqual(
    { total: s.waiting.total, account: s.waiting.accountLimit, free: s.waiting.freeLimit, pool: s.waiting.pool },
    { total: 15, account: 10, free: 5, pool: 0 },
  );
});

test('the Free total shrinks with the pool during warm-up', () => {
  const free = ['a', 'b', 'c', 'd', 'e'].flatMap((u) => checks(u, 'free', 2));
  assert.equal(setup(limits({ freeTotal: 10 }), 20).order(free, 4, 4).length, 2);
});

test('fair turns: an account with nothing running goes before a long backlog', () => {
  const { order, start } = setup(limits());
  const big = checks('big', 'pro', 50, NOW - 60_000);
  start(big.slice(0, 5));
  const due = byTime([...big, ...checks('small', 'free', 1), ...checks('other', 'indie', 1, NOW - 500)]);
  assert.deepEqual(ids(order(due, 2)), ['small0', 'other0']);
  assert.deepEqual(ids(order(due, 3)), ['small0', 'other0', 'big5']);
});

test('fair turns: equal accounts share the free slots evenly', () => {
  const { order } = setup(limits());
  const picked = order(byTime([...checks('a', 'pro', 9, NOW - 9000), ...checks('b', 'pro', 9), ...checks('c', 'pro', 9)]), 6);
  for (const u of ['a', 'b', 'c']) assert.equal(picked.filter((c) => c.userId === u).length, 2);
});

test('fair turns: with nothing running, the account that used little slot time goes first', () => {
  const { order, limiter } = setup(limits());
  const slow = checks('slow', 'free', 2, NOW - 90_000);
  limiter.release(limiter.take(slow[0], NOW - 60_000), NOW);
  const due = [slow[1], ...checks('quick', 'free', 1)];
  assert.deepEqual(ids(order(due, 1)), ['quick0']);
  assert.deepEqual(ids(order(due, 2)).sort(), ['quick0', 'slow1'], 'both run when there is room');
});

test('a check that is running or claimed is never picked, and no free slot means no picks', () => {
  const { order, busy } = setup(limits());
  busy.add('a0');
  assert.deepEqual(ids(order(checks('a', 'free', 2))), ['a1']);
  assert.deepEqual(order(checks('a', 'free', 2), 0), []);
  assert.deepEqual(order(checks('a', 'free', 2), -3), []);
});

test('a check waiting to be confirmed goes before the account\'s other checks', () => {
  const { order } = setup(limits());
  const due = checks('a', 'free', 6);
  Object.assign(due[5], { consecutiveFailures: 1, lastFailureTime: NOW - 40_000 });
  assert.deepEqual(ids(order(due)), ['a5', 'a0']);
  due[5].status = 'offline';
  assert.deepEqual(ids(order(due)), ['a0', 'a1']);
});

test('an account\'s checks that are already down go last, but not for ever', () => {
  const { order } = setup(limits());
  const due = checks('a', 'free', 4);
  due[0].status = 'offline';
  assert.deepEqual(ids(order(due)), ['a1', 'a2']);
  due[0].nextCheckAt = NOW - 6 * 60_000;
  assert.deepEqual(ids(order(due)), ['a0', 'a1']);
});

test('borrowing: past the limits while there is room, then only accounts inside their limits', () => {
  const { order, start, limiter } = setup(limits({ borrowBelow: 0.5, freeTotal: 3 }), 20);
  const big = checks('big', 'free', 30, NOW - 60_000);
  const first = order(big);
  assert.equal(first.length, 10, 'half of the pool');
  start(first);
  assert.deepEqual(order(big), [], 'the rest of the pool is kept for others');
  assert.deepEqual(ids(order([...big, ...checks('p', 'pro', 9)])), Array.from({ length: 8 }, (_, i) => `p${i}`));
  const s = limiter.snapshot() as { waiting: Record<string, number> };
  assert.equal(s.waiting.accountLimit, 21, '20 of big and 1 of p');
  assert.equal(s.waiting.total, 21);
});

test('borrowing: accounts inside their limits come first, and borrowers share evenly', () => {
  const { order } = setup(limits({ borrowBelow: 0.5 }), 20);
  const due = [...checks('a', 'free', 20, NOW - 9000), ...checks('b', 'free', 20, NOW - 8000), ...checks('p', 'pro', 4)];
  const picked = order(due);
  const count = (u: string) => picked.filter((c) => c.userId === u).length;
  assert.deepEqual([count('a'), count('b'), count('p')], [3, 3, 4]);
});

test('borrowing: slots one Free account borrowed do not block other Free accounts', () => {
  const { order, start } = setup(limits({ borrowBelow: 0.5, freeTotal: 5 }), 20);
  const big = checks('big', 'free', 30, NOW - 60_000);
  start(order(big));
  assert.deepEqual(ids(order([...big, ...checks('small', 'free', 2)])), ['small0', 'small1']);
});

test('borrowing: not for checks that are already down, and not during warm-up', () => {
  const l = limits({ borrowBelow: 0.5 });
  const down = checks('a', 'free', 8).map((c) => ({ ...c, status: 'offline' }));
  assert.equal(setup(l).order(down).length, 2);
  assert.equal(setup(l).order(checks('a', 'free', 8)).length, 8);
  assert.equal(setup(l).order(checks('a', 'free', 8), 10, 10).length, 2);
});

test('borrowing: log mode reports only what would really wait', () => {
  const quiet = setup(limits({ mode: 'log', borrowBelow: 0.5 }));
  quiet.order(checks('a', 'free', 8));
  assert.equal(quiet.limiter.closeWindow(NOW), null);
  const busy = setup(limits({ mode: 'log', borrowBelow: 0.5 }));
  busy.order(checks('a', 'free', 15));
  assert.match(busy.limiter.closeWindow(NOW) ?? '', /up to 5 checks/);
});

test('the longest wait is that of the oldest check left behind', () => {
  const { order, limiter } = setup(limits());
  order(byTime([...checks('a', 'free', 3, NOW - 40_000), ...checks('b', 'pro', 1)]));
  const s = limiter.snapshot() as { waiting: { longestWaitMs: number } };
  assert.equal(s.waiting.longestWaitMs, 40_000 - 2);
  assert.match(limiter.closeWindow(NOW) ?? '', /holding back up to 1 checks, longest wait 40s/);
});

test('waiting for a slot does not use up the confirmation window', () => {
  const failing: SlotCheck = {
    id: 'x', status: 'online', consecutiveFailures: 1, lastFailureTime: NOW - 400_000, nextCheckAt: NOW - 370_000,
  };
  assert.equal(failureStartWithoutWait(failing, 370_000, WINDOW_MS), NOW - 30_000);
  // Only the time this module held it back counts, not other delays.
  assert.equal(failureStartWithoutWait(failing, 0, WINDOW_MS), null);
  // Planned after the window, already down, or not failing.
  assert.equal(failureStartWithoutWait({ ...failing, nextCheckAt: NOW }, 1_000, WINDOW_MS), null);
  assert.equal(failureStartWithoutWait({ ...failing, status: 'offline' }, 1_000, WINDOW_MS), null);
  assert.equal(failureStartWithoutWait({ ...failing, consecutiveFailures: 0 }, 1_000, WINDOW_MS), null);
});

/** An account at its limit, with one failing check that has to wait. */
function heldBack(mode: SlotLimits['mode'] = 'enforce') {
  const limiter = new SlotLimiter({ limits: limits({ mode }), poolSize: 20, confirmWindowMs: WINDOW_MS });
  const t0 = 1_000_000_000;
  const failing: SlotCheck = {
    id: 'x', userId: 'a', userTier: 'free', status: 'online',
    consecutiveFailures: 2, lastFailureTime: t0 - 30_000, nextCheckAt: t0,
  };
  const running = [0, 1].map((i) => limiter.take({ id: `r${i}`, userId: 'a', userTier: 'free' }, t0));
  const tick = (now: number) =>
    limiter.order([failing], { now, freeSlots: 10, effectivePool: 20, isBusy: () => false }).length;
  const ticks = (from: number, to: number) => { for (let t = from; t <= to; t += 500) tick(t); };
  const finishRunning = (now: number) => running.forEach((lease) => limiter.release(lease, now));
  const start = (now: number) => {
    assert.equal(tick(now), 1);
    const lease = limiter.take(failing, now);
    const failureStart = limiter.failureStart(failing, lease);
    if (failureStart !== null) failing.lastFailureTime = failureStart;
    return lease as SlotLease;
  };
  return { limiter, failing, t0, ticks, finishRunning, start };
}

test('only the wait for a slot is credited, and an edit or a removal starts over', () => {
  const { limiter, failing, t0, ticks, finishRunning, start } = heldBack();
  ticks(t0, t0 + 100_000);
  limiter.forgetCheck('x');
  ticks(t0 + 100_500, t0 + 400_000);
  finishRunning(t0 + 400_500);
  assert.equal(start(t0 + 400_500).heldBackMs, 300_000);
  assert.equal(failing.lastFailureTime, t0 + 270_000);
});

test('a standstill of the dispatcher is not credited, but the wait before it is kept', () => {
  const { limiter, failing, t0, ticks, finishRunning, start } = heldBack();
  ticks(t0, t0 + 100_000);
  ticks(t0 + 110_000, t0 + 200_000);
  limiter.closeWindow(t0 + 209_000);
  finishRunning(t0 + 210_000);
  assert.equal(start(t0 + 210_000).heldBackMs, 100_000 + 90_000);
  assert.equal(failing.lastFailureTime, t0 - 30_000 + 190_000);
});

test('a check that starts right away gets no credit, however late it is', () => {
  const { failing, t0, finishRunning, start } = heldBack();
  finishRunning(t0);
  assert.equal(start(t0 + 600_000).heldBackMs, 0);
  assert.equal(failing.lastFailureTime, t0 - 30_000);
});

for (const announced of [true, false]) {
  test(`a pause in the middle of a wait: old failures do not count (${announced ? 'announced' : 'seen as a gap'})`, () => {
    const { limiter, failing, t0, ticks, finishRunning, start } = heldBack();
    const tracker = new ResumeTracker();
    tracker.begin('x', 0, t0 - 30_000);
    tracker.finish('x', {});

    ticks(t0, t0 + 60_000);
    if (announced) limiter.forgetWaits();
    finishRunning(t0 + 70_000);
    const resumedAt = t0 + 660_000;
    start(resumedAt);

    const run = tracker.begin('x', resumedAt - 1_000, resumedAt);
    assert.equal(failing.lastFailureTime, t0 - 30_000 + (announced ? 0 : 60_000), 'the pause itself is never credited');
    assert.deepEqual(
      restartedStreak(run, failing, resumedAt, WINDOW_MS), { consecutiveFailures: 0, lastFailureTime: null },
      'so the streak starts over and one failed probe can not mean down',
    );
  });
}

test('Free slots are counted right when the plan changes while checks run', () => {
  for (const [from, to] of [['free', 'pro'], ['pro', 'free']]) {
    const { order, limiter } = setup(limits({ freeTotal: 5, borrowBelow: 1 }));
    const running = [checks('a', from, 4), checks('a', to, 4).map((c) => ({ ...c, id: `n${c.id}` }))]
      .flatMap((batch) => order(batch).map((c) => limiter.take(c, NOW)));
    for (const lease of running) limiter.release(lease, NOW);
    assertEmpty(limiter);
    assert.equal(order(checks('fresh', 'free', 2)).length, 2);
  }
});

test('a borrowed Free slot does not use up the Free total', () => {
  const { order, start, limiter } = setup(limits({ borrowBelow: 0.5, freeTotal: 3 }), 20);
  // Three accounts inside their limit fill the total, the rest is borrowed.
  start(order(['a', 'b', 'c', 'd', 'e'].flatMap((u) => checks(u, 'free', 1))));
  assert.equal(internals(limiter).held, 5);
  assert.equal(internals(limiter).freeInside, 3);
});

test('a paying account keeps its limit when only a lagging or failed plan copy is due, but not for ever', () => {
  const { order, start, limiter } = setup(limits());
  start(order(checks('p', 'pro', 5)));
  const lagging = checks('p', 'free', 1).map((c) => ({ ...c, id: 'lagging' }));
  assert.equal(order(lagging).length, 1);
  const later = (minutes: number) => limiter.order(checks('p', 'free', 9).map((c) => ({ ...c, id: `l${c.id}` })), {
    now: NOW + minutes * 60_000, freeSlots: 20, effectivePool: 20, isBusy: () => false,
  }).length;
  assert.equal(later(10), 3, 'pro: 5 of 8 are running');
  assert.equal(later(16), 0, 'a real downgrade follows');
});

test('an internal error lets everything run and is reported once a minute', () => {
  const errors: string[] = [];
  const limiter = new SlotLimiter({ limits: limits(), poolSize: 20, confirmWindowMs: WINDOW_MS, onError: (m) => errors.push(m) });
  const due = checks('a', 'free', 9);
  const broken = (now: number) =>
    limiter.order(due, { now, freeSlots: 20, effectivePool: 20, isBusy: () => { throw new Error('boom'); } });
  assert.equal(broken(NOW), due);
  assert.equal(broken(NOW + 500), due);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /order failed .*boom/s);
  broken(NOW + 60_000);
  assert.equal(errors.length, 2);
  assert.equal(limiter.snapshot().errors, 3);
  const lease = limiter.take(due[0], NOW);
  limiter.release(lease, NOW);
  assertEmpty(limiter);
  const log = new SlotLimiter({ limits: limits({ mode: 'log' }), poolSize: 20, confirmWindowMs: WINDOW_MS });
  assert.equal(log.order(due, { now: NOW, freeSlots: 20, effectivePool: 20, isBusy: () => { throw new Error('boom'); } }), due);
});

test('startup: the limits are described, and settings that look wrong are named', () => {
  const l = limits({ freeTotal: 10, freeCeiling: 12, borrowBelow: 0.5 });
  assert.equal(describeSlotLimits(l, 20), 'enforce | pool 20 | per account: free 2, indie 4, nano 6, pro 8 | Free total 10, with borrowed 12 | borrowing below 50%');
  assert.deepEqual(slotLimitWarnings(l, 20), []);
  assert.match(slotLimitWarnings({ ...l, freeCeiling: 13 }, 20).join(), /ceiling \(13\) and one account at the largest limit \(8\)/);
  assert.equal(describeSlotLimits(readSlotLimits({}), 20), 'off');
  assert.deepEqual(slotLimitWarnings(readSlotLimits({}), 20), []);
  assert.match(slotLimitWarnings(readSlotLimits({ RUNNER_SLOT_LIMITS_MODE: 'enforce' }), 20).join(), /no limit is set/);
  const odd = slotLimitWarnings(limits({ perAccount: { pro: 30 }, freeTotal: 10, freeCeiling: 5, borrowBelow: 1 }), 20);
  assert.equal(odd.length, 3);
  assert.match(odd.join(), /pro limit \(30\).*ceiling \(5\).*100%/);
  for (const over of [{ freeTotal: 10 }, { freeTotal: 20, freeCeiling: 20 }, { freeTotal: 10, freeCeiling: 19 }]) {
    assert.match(slotLimitWarnings(limits({ ...over, borrowBelow: 0.5 }), 20).join(), /paying accounts may find no room/);
  }
});

test('settings: without a ceiling the Free total covers borrowed slots too', () => {
  assert.equal(readSlotLimits({ RUNNER_SLOTS_FREE_TOTAL: '7' }).freeCeiling, 7);
  assert.equal(readSlotLimits({ RUNNER_SLOTS_FREE_TOTAL: '7', RUNNER_SLOTS_FREE_CEILING: '9' }).freeCeiling, 9);
});

test('Free accounts never pass their ceiling, whoever comes first, and paying ones find room', () => {
  const { order, start, limiter } = setup(limits({ freeTotal: 10, freeCeiling: 13, borrowBelow: 0.5 }), 20);
  const free = checks('big', 'free', 30, NOW - 60_000);
  start(order(free));
  const small = Array.from({ length: 12 }, (_, i) => checks(`s${i}x`, 'free', 2)).flat();
  start(order([...free, ...small], 10));
  assert.equal(internals(limiter).freeHeld, 13);
  assert.equal(order([...free, ...small, ...checks('p', 'pro', 7)], 7).filter((c) => c.userTier === 'pro').length, 7);
  assert.equal((limiter.snapshot() as { waiting: { freeLimit: number } }).waiting.freeLimit > 0, true);
});

interface Internals {
  held: number; freeHeld: number; freeInside: number;
  heldBy: Map<string, number>; freeSlotsBy: Map<string, number>; offered: Map<string, unknown>;
  plans: Map<string, unknown>; usage: Map<string, unknown>;
}
const internals = (limiter: SlotLimiter) => limiter as unknown as Internals;
function assertEmpty(limiter: SlotLimiter) {
  const i = internals(limiter);
  assert.deepEqual([i.held, i.freeHeld, i.freeInside, i.heldBy.size, i.freeSlotsBy.size], [0, 0, 0, 0, 0]);
}

test('random runs: every counter ends at 0, no check is lost or runs twice', () => {
  for (const mode of ['enforce', 'log'] as const) for (const borrowBelow of [0, 0.5]) for (let seed = 1; seed <= 15; seed++) {
    let state = seed * 7919;
    const rnd = () => (state = (state * 16807) % 2147483647) / 2147483647;
    const pickOne = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
    const pool = 20;
    const limiter = new SlotLimiter({
      limits: limits({ mode, freeTotal: 7, freeCeiling: 9, borrowBelow }), poolSize: pool, confirmWindowMs: WINDOW_MS,
      onError: (m) => { throw new Error(m); },
    });
    const plans = ['free', 'indie', 'nano', 'pro', 'other'];
    const all = new Map<string, SlotCheck>();
    const runs = new Map<string, number>();
    const running = new Map<string, { lease: SlotLease | null; endsAt: number }>();
    const endedLeases: Array<SlotLease | null> = [];
    let nextId = 0;
    const add = (now: number) => {
      const id = `c${nextId++}`;
      all.set(id, { id, userId: `u${Math.floor(rnd() * 8)}`, userTier: pickOne(plans), nextCheckAt: now + rnd() * 20_000, status: 'online', consecutiveFailures: 0 });
    };
    for (let i = 0; i < 80; i++) add(0);

    let pausedUntil = 0;
    let draining = false;
    let now = 0;
    const tick = () => {
      now += 500;
      for (const [id, run] of running) {
        if (run.endsAt > now) continue;
        running.delete(id);
        limiter.release(run.lease, now);
        endedLeases.push(run.lease);
        const check = all.get(id);
        if (!check) continue;
        const failed = rnd() < 0.4;
        check.consecutiveFailures = failed ? (check.consecutiveFailures ?? 0) + 1 : 0;
        check.lastFailureTime = failed ? check.lastFailureTime ?? now : null;
        check.status = check.consecutiveFailures >= 3 ? 'offline' : 'online';
        check.nextCheckAt = draining ? null : now + 1_000 + rnd() * 30_000;
      }
      if (!draining) {
        if (rnd() < 0.02) limiter.release(pickOne(endedLeases) ?? null, now);
        if (rnd() < 0.05) add(now);
        const check = pickOne([...all.values()]);
        const dice = rnd();
        if (dice < 0.05) check.userTier = pickOne(plans);
        else if (dice < 0.08) {
          const plan = pickOne(plans);
          for (const c of all.values()) if (c.userId === check.userId) c.userTier = plan;
        } else if (dice < 0.13) {
          // An edit replaces the record and asks for a run now.
          limiter.forgetCheck(check.id);
          all.set(check.id, { ...check, nextCheckAt: now, consecutiveFailures: 0, lastFailureTime: null });
        } else if (dice < 0.16) {
          limiter.forgetCheck(check.id);
          all.delete(check.id);
        } else if (dice < 0.165) pausedUntil = now + rnd() * 400_000;
      }
      if (now < pausedUntil) { limiter.forgetWaits(); return; }

      const due = [...all.values()].filter((c) => c.nextCheckAt != null && c.nextCheckAt <= now)
        .sort((a, b) => (a.nextCheckAt as number) - (b.nextCheckAt as number));
      const freeSlots = pool - running.size;
      const picks = limiter.order(due, { now, freeSlots, effectivePool: pool, isBusy: (id) => running.has(id) });
      if (mode === 'enforce') assert.ok(picks.length <= freeSlots);
      for (const check of picks) {
        if (mode === 'log' && (running.has(check.id) || running.size >= pool)) continue;
        assert.ok(!running.has(check.id), 'never twice at once');
        const lease = limiter.take(check, now);
        assert.ok((lease as SlotLease).heldBackMs <= now - (check.nextCheckAt as number) + 500);
        runs.set(check.id, (runs.get(check.id) ?? 0) + 1);
        running.set(check.id, { lease, endsAt: now + 500 + rnd() * (rnd() < 0.2 ? 60_000 : 2_000) });
      }
      const i = internals(limiter);
      assert.equal(i.held, running.size);
      assert.ok(i.freeInside >= 0 && i.freeInside <= i.freeHeld);
      assert.ok(i.offered.size <= due.length);
      if (mode === 'enforce') assert.ok(i.freeHeld <= 9, 'Free accounts stay under their ceiling');
      if (now % 60_000 === 0) limiter.closeWindow(now);
    };
    for (let t = 0; t < 4_000; t++) tick();
    draining = true;
    pausedUntil = 0;
    const waitingAtEnd = [...all.values()].filter((c) => c.nextCheckAt != null).map((c) => [c.id, runs.get(c.id) ?? 0] as const);
    for (let t = 0; t < 8_000 && (running.size > 0 || [...all.values()].some((c) => c.nextCheckAt != null)); t++) tick();
    assert.equal(running.size, 0);
    for (const [id, before] of waitingAtEnd) assert.equal(all.get(id)?.nextCheckAt, null, `${id} ran (${before} runs before)`);
    assertEmpty(limiter);
    limiter.closeWindow(now + 24 * 60 * 60_000);
    const i = internals(limiter);
    assert.deepEqual([i.offered.size, i.plans.size, i.usage.size], [0, 0, 0], 'nothing is remembered for ever');
  }
});

// ── The dispatcher on virtual time ─────────────────────────────────────

const MINUTE = 60_000;
const POOL = 40;
const SIM_LIMITS = (mode: SlotLimits['mode'], borrowBelow = 0): SlotLimits => ({
  mode, perAccount: { free: 4, indie: 6, nano: 10, pro: 16 }, freeTotal: 24, freeCeiling: 30, borrowBelow,
});
const others: SimAccount[] = [
  ...Array.from({ length: 40 }, (_, i): SimAccount => ({ id: `free${i}`, tier: 'free', intervalMs: 5 * MINUTE, healthy: 5 })),
  { id: 'indie', tier: 'indie', intervalMs: MINUTE, healthy: 20 },
  { id: 'pro', tier: 'pro', intervalMs: MINUTE, healthy: 60 },
];
const run = (mode: SlotLimits['mode'], extra: SimAccount[], borrowBelow = 0, more: Partial<SimOptions> = {}) =>
  simulate({ pool: POOL, limits: SIM_LIMITS(mode, borrowBelow), accounts: [...others, ...extra], durationMs: 70 * MINUTE, measureFromMs: 10 * MINUTE, ...more });
const waitsOfOthers = (r: SimResult) => others.flatMap((a) => r.waits.get(a.id) ?? []).sort((a, b) => a - b);

function assertSound(r: SimResult) {
  assert.equal(r.doubleRuns, 0);
  assert.equal(r.neverRan, 0, 'no check is lost');
  assert.ok(r.longestStallMs < 2 * MINUTE, 'checks keep finishing, so the watchdog stays quiet');
}

test('simulation: one account with many silent targets slows only itself', async () => {
  const slow: SimAccount[] = [{ id: 'slow', tier: 'pro', intervalMs: 5 * MINUTE, silent: 300 }];
  const before = await run('off', slow);
  assert.ok(percentile(waitsOfOthers(before), 0.5) > 60_000, 'without limits everyone waits');

  const after = await run('enforce', slow);
  assertSound(after);
  assert.ok(percentile(waitsOfOthers(after), 1) <= 1_000, 'with limits nobody else waits');
  assert.equal(after.peakHeld.get('slow'), 16);
  assert.equal(after.fewestFailuresAtDown, 3, 'waiting never makes a down verdict come early');
  assert.ok(after.logLines.length > 0);
});

test('simulation: many small Free accounts with silent targets', async () => {
  const slow = Array.from({ length: 30 }, (_, i): SimAccount => ({ id: `slow${i}`, tier: 'free', intervalMs: 5 * MINUTE, silent: 8 }));
  const before = await run('off', slow);
  assert.ok(percentile(waitsOfOthers(before), 0.5) > 60_000);

  const after = await run('enforce', slow);
  assertSound(after);
  assert.ok(after.peakFree <= 24);
  assert.ok(percentile(after.waits.get('pro') as number[], 1) <= 1_000, 'paying accounts do not wait');
  assert.ok(percentile(after.waits.get('indie') as number[], 1) <= 1_000);
  // At worst a healthy Free check waits until one slow check is done.
  assert.ok(percentile(waitsOfOthers(after), 1) <= 60_000 + 1_000, 'healthy Free accounts get their turn');
  assert.ok(percentile(waitsOfOthers(before), 1) > 3 * MINUTE);
  assert.equal(after.fewestFailuresAtDown, 3);
});

test('simulation: with borrowing one silent account is reported as fast as without limits', async () => {
  const silent: SimAccount[] = [{ id: 'silent', tier: 'free', intervalMs: 5 * MINUTE, silent: 20 }];
  const lastDown = (r: SimResult) => (r.downAtMs.get('silent') as number[]).at(-1) as number;
  const off = await run('off', silent);
  const strict = await run('enforce', silent);
  const soft = await run('enforce', silent, 0.6);
  assertSound(soft);
  assert.equal(soft.downs, 20);
  assert.equal(soft.fewestFailuresAtDown, 3);
  assert.ok(lastDown(soft) <= lastDown(off) + MINUTE);
  assert.ok(lastDown(strict) > lastDown(off) + 3 * MINUTE);
  assert.ok(percentile(waitsOfOthers(soft), 1) <= 1_000);
});

test('simulation: with borrowing a very large silent account still slows only itself', async () => {
  const after = await run('enforce', [{ id: 'slow', tier: 'pro', intervalMs: 5 * MINUTE, silent: 300 }], 0.6);
  assertSound(after);
  assert.equal(after.fewestFailuresAtDown, 3);
  assert.ok((after.peakHeld.get('slow') as number) <= 24);
  assert.ok(percentile(waitsOfOthers(after), 1) <= 1_000);
});

test('simulation: log mode runs exactly like off', async () => {
  const slow: SimAccount[] = [{ id: 'slow', tier: 'pro', intervalMs: 5 * MINUTE, silent: 100 }];
  const off = await run('off', slow);
  const log = await run('log', slow);
  assert.deepEqual([...log.waits], [...off.waits]);
  assert.equal(log.peakTotal, off.peakTotal);
  assert.ok(log.logLines.some((l) => l.includes('slow (pro')));
});

test('simulation: pauses, a restart and plan changes', async () => {
  const slow: SimAccount[] = [{ id: 'slow', tier: 'free', intervalMs: 5 * MINUTE, silent: 60 }];
  const more: Partial<SimOptions> = {
    durationMs: 120 * MINUTE,
    pauses: [
      { fromMs: 3 * MINUTE, toMs: 6 * MINUTE },
      { fromMs: 9 * MINUTE, toMs: 19 * MINUTE },
      { fromMs: 25 * MINUTE, toMs: 33 * MINUTE, restart: true },
    ],
    planChanges: [
      { atMs: 2 * MINUTE, account: 'slow', tier: 'pro', share: 0.5 },
      { atMs: 21 * MINUTE, account: 'slow', tier: 'free' },
      { atMs: 21 * MINUTE, account: 'pro', tier: 'free', share: 0.3 },
      { atMs: 40 * MINUTE, account: 'pro', tier: 'pro' },
    ],
  };
  for (const borrow of [0, 0.6]) {
    const r = await run('enforce', slow, borrow, more);
    assert.equal(r.doubleRuns, 0);
    assert.equal(r.neverRan, 0);
    assert.equal(r.downs, 60);
    assert.equal(r.staleDowns, 0, 'failures from before a pause never confirm a down after it');
    assert.equal(r.fewestFailuresAtDown, 3);
    const i = internals(r.limiter);
    assert.equal(i.held, r.heldAtEnd);
    assert.ok(i.freeInside >= 0 && i.freeInside <= i.freeHeld);
  }
});

test('Free accounts that borrow leave the last part of the ceiling to the others', () => {
  const { order, start, limiter } = setup(limits({ freeTotal: 10, freeCeiling: 10, borrowBelow: 0.9 }), 20);
  start(order(checks('big', 'free', 30, NOW - 60_000)));
  assert.equal(internals(limiter).freeHeld, 8);
  assert.equal(order(checks('small', 'free', 2)).length, 2);
});

test('simulation: Free accounts borrow first, then many small ones arrive, and paying checks still run', async () => {
  const silent: SimAccount[] = [
    ...Array.from({ length: 3 }, (_, i): SimAccount => ({ id: `first${i}`, tier: 'free', intervalMs: 5 * MINUTE, silent: 40, spreadMs: MINUTE })),
    ...Array.from({ length: 60 }, (_, i): SimAccount => ({ id: `then${i}`, tier: 'free', intervalMs: 5 * MINUTE, silent: 2, startMs: 3 * MINUTE, spreadMs: MINUTE })),
  ];
  const late: SimAccount = { id: 'late', tier: 'pro', intervalMs: 5 * MINUTE, healthy: 30, startMs: 5 * MINUTE, spreadMs: 1_000 };
  const r = await run('enforce', [...silent, late], 0.6, { measureFromMs: 0 });
  assert.equal(r.doubleRuns, 0);
  assert.ok(r.longestStallMs < 2 * MINUTE);
  assert.equal(r.peakFree, 30);
  for (const id of ['pro', 'indie']) assert.ok(percentile(r.waits.get(id) as number[], 1) <= 1_000);
  assert.ok(percentile(r.waits.get('late') as number[], 1) <= 10_000);
});
