/**
 * Checks wake when a maintenance window opens or closes, also when they run
 * once a day, and nothing else about their timing changes.
 *
 * Needs the build of functions/ (npm run build there first).
 * Run: npm test (in vps/)
 */

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from '@google-cloud/firestore';
import { CheckSchedule } from '../check-schedule.js';
import type { ScheduledCheck } from '../check-types.js';
import { BOUNDARY_SPREAD_MS, MISSED_BOUNDARY_RETRY_MS, boundarySpreadMs, maintenanceWakeAt } from '../maintenance-wake.js';

type Doc = Record<string, unknown>;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Wednesday 2026-12-23, 12:00 UTC.
const T0 = Date.UTC(2026, 11, 23, 12, 0);
const EU = 'vps-eu-1' as never;
// How long after a boundary check 'a' wakes, and the loop's next full second.
const A = boundarySpreadMs('a');
const A_TICK = Math.ceil(A / SEC) * SEC;

const daily = (over: Doc = {}): Doc => ({
  userId: 'user_1',
  type: 'website',
  url: 'https://example.com',
  checkFrequency: 1440,
  checkRegion: 'vps-eu-1',
  disabled: false,
  status: 'online',
  lastChecked: T0 - HOUR,
  nextCheckAt: T0 + 23 * HOUR,
  ...over,
});
const oneOff = (start: number, duration: number): Doc => ({
  maintenanceScheduledStart: start,
  maintenanceScheduledDuration: duration,
});
const recurring = (over: Doc = {}): Doc => ({
  maintenanceRecurring: {
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startTimeMinutes: 14 * 60, durationMinutes: 60, timezone: 'UTC', ...over,
  },
});

type Listener = (snapshot: unknown) => void;

/** Just enough Firestore for init(), fullResync() and an edit notification. */
function fakeFirestore(docs: Map<string, Doc>) {
  let listener: Listener = () => undefined;
  const firestore = {
    collection: (name: string) => ({
      where: (_field: string, _op: string, region: string) => ({
        get: async () => ({
          docs: [...docs]
            .filter(([, d]) => d.checkRegion === region)
            .map(([id, d]) => ({ id, data: () => ({ ...d }) })),
        }),
      }),
      doc: (id: string) => ({
        get: async () => ({ id, exists: docs.has(id), data: () => ({ ...docs.get(id) }) }),
      }),
      onSnapshot: (cb: Listener) => {
        assert.equal(name, 'check_edits');
        listener = cb;
        cb({ docChanges: () => [] });
        return () => undefined;
      },
    }),
  } as unknown as Firestore;
  return {
    firestore,
    async edit(checkId: string) {
      listener({ docChanges: () => [{ type: 'added', doc: { data: () => ({ checkId, action: 'modified' }) } }] });
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

async function loaded(docs: Map<string, Doc>, now = T0, region = EU) {
  const fake = fakeFirestore(docs);
  const schedule = new CheckSchedule();
  const info = mock.method(console, 'info', () => undefined);
  await schedule.init(region, fake.firestore, { now });
  info.mock.restore();
  return { schedule, ...fake };
}

type Run = { at: number; flag: boolean };

/** What checks.ts does with the maintenance fields in a run, then reschedules. */
function runLikeChecksTs(schedule: CheckSchedule, check: ScheduledCheck, now: number): Run {
  const start = check.maintenanceScheduledStart as number | undefined;
  const rule = check.maintenanceRecurring as { startTimeMinutes: number; durationMinutes: number } | undefined;
  if (!check.maintenanceMode && start) {
    const end = start + (check.maintenanceScheduledDuration as number);
    if (now >= start && now < end) Object.assign(check, { maintenanceMode: true, maintenanceExpiresAt: end });
    if (now >= start) Object.assign(check, { maintenanceScheduledStart: undefined, maintenanceScheduledDuration: undefined });
  }
  if (!check.maintenanceMode && rule && !(now < Number(check.maintenanceRecurringActiveUntil ?? 0))) {
    // Rules in these simulations are daily and in UTC.
    const minute = Math.floor((now % DAY) / MIN);
    const end = rule.startTimeMinutes + rule.durationMinutes;
    if (minute >= rule.startTimeMinutes && minute < end) {
      const until = now + (end - minute) * MIN;
      Object.assign(check, { maintenanceMode: true, maintenanceExpiresAt: until, maintenanceRecurringActiveUntil: until });
    }
  }
  if (check.maintenanceMode && now >= Number(check.maintenanceExpiresAt)) {
    schedule.updateNextCheckAt(check.id, now, now); // written before the flag is cleared
    Object.assign(check, { maintenanceMode: false, maintenanceExpiresAt: undefined });
  }
  schedule.updateNextCheckAt(check.id, now + (check.checkFrequency as number) * MIN, now);
  return { at: now, flag: check.maintenanceMode === true };
}

/** The runner's dispatch loop, once a second. */
function simulate(schedule: CheckSchedule, from: number, to: number): Run[] {
  const runs: Run[] = [];
  for (let now = from; now <= to; now += SEC) {
    for (const check of schedule.getDueChecks(now)) runs.push(runLikeChecksTs(schedule, check, now));
  }
  return runs;
}

const wake = (over: Doc, now = T0, retryMs = 0) =>
  maintenanceWakeAt(daily(over), daily(over).nextCheckAt as number, now, retryMs);

// ── The reported problem ───────────────────────────────────────────────────

test('a daily check leaves maintenance when the window ends, not at its next run', async () => {
  const docs = new Map([['a', daily({ maintenanceMode: true, maintenanceExpiresAt: T0 + HOUR })]]);
  const { schedule } = await loaded(docs);
  assert.deepEqual(simulate(schedule, T0, T0 + 20 * HOUR), [{ at: T0 + HOUR + A_TICK, flag: false }]);
});

test('a window that falls between two daily runs is entered and left on time', async () => {
  const { schedule } = await loaded(new Map([['a', daily(oneOff(T0 + 2 * HOUR, HOUR))]]));
  assert.deepEqual(simulate(schedule, T0, T0 + 26 * HOUR), [
    { at: T0 + 2 * HOUR + A_TICK, flag: true },
    { at: T0 + 3 * HOUR + A_TICK, flag: false },
  ]);
});

test('a recurring window is entered and left on time every day', async () => {
  const { schedule } = await loaded(new Map([['a', daily(recurring())]]));
  assert.deepEqual(simulate(schedule, T0, T0 + 2 * DAY - HOUR), [
    { at: T0 + 2 * HOUR + A_TICK, flag: true },
    { at: T0 + 3 * HOUR + A_TICK, flag: false },
    { at: T0 + 26 * HOUR + A_TICK, flag: true },
    { at: T0 + 27 * HOUR + A_TICK, flag: false },
  ]);
});

test('a recurring start is found although the next run is more than 24 hours away', () => {
  // Jitter can put a daily check up to 28.8 hours ahead.
  const next = T0 + 28 * HOUR;
  const check = daily({ ...recurring({ startTimeMinutes: 13 * 60, daysOfWeek: [4] }), nextCheckAt: next });
  assert.equal(maintenanceWakeAt(check, next, T0, 0), T0 + 25 * HOUR);
  // A one-off further ahead does not hide it.
  assert.equal(maintenanceWakeAt({ ...check, ...oneOff(T0 + 27 * HOUR, HOUR) }, next, T0, 0), T0 + 25 * HOUR);
});

// ── No loops ───────────────────────────────────────────────────────────────

test('a boundary that has passed does not make the check due again', () => {
  assert.equal(wake(oneOff(T0 - 2 * HOUR, HOUR)), T0 + 23 * HOUR, 'a window that is over');
  assert.equal(wake({ maintenanceMode: true, maintenanceExpiresAt: null }), T0 + 23 * HOUR, 'no end time');
  const over = { maintenanceMode: true, maintenanceExpiresAt: T0 };
  assert.equal(wake(over, T0, MISSED_BOUNDARY_RETRY_MS), T0 + MIN, 'an end the last run did not handle');
  assert.ok(MISSED_BOUNDARY_RETRY_MS > 0);
});

test('a run that ends without rescheduling is backed off, not repeated on every tick', async () => {
  const { schedule } = await loaded(new Map([['a', daily(oneOff(T0 + HOUR, HOUR))]]));
  const starts: number[] = [];
  for (let now = T0; now < T0 + 2 * HOUR; now += SEC) {
    for (const check of schedule.getDueChecks(now)) {
      starts.push(now);
      // The runner's rule for a run that threw or timed out (runner.ts, dispatch).
      const current = schedule.getCheck(check.id)?.nextCheckAt;
      if (typeof current !== 'number' || current <= now) schedule.updateNextCheckAt(check.id, now + 30 * SEC, now);
    }
  }
  assert.equal(starts[0], T0 + HOUR + A_TICK);
  assert.equal(starts.length, Math.ceil((HOUR - A_TICK) / (30 * SEC)), 'every 30 seconds for the hour the window lasts');
});

test('a window that opened while the check was running is picked up a minute later', async () => {
  const { schedule } = await loaded(new Map([['a', daily({ nextCheckAt: T0, ...oneOff(T0 + 5 * SEC, HOUR) })]]));
  schedule.getDueChecks(T0);
  // The probe started before the window and finished inside it.
  schedule.updateNextCheckAt('a', T0 + DAY, T0 + 10 * SEC);
  assert.deepEqual(simulate(schedule, T0 + 10 * SEC, T0 + 2 * HOUR), [
    { at: T0 + 70 * SEC, flag: true },
    { at: T0 + 5 * SEC + HOUR + A_TICK, flag: false },
  ]);
});

test('a hundred checks with the same window do not wake in one second', async () => {
  const ids = Array.from({ length: 100 }, (_, i) => `Qz7RkP2mXw${i}LbT4`);
  const docs = new Map(ids.map((id) => [id, daily({ checkFrequency: 5, nextCheckAt: T0 + 5 * MIN, ...recurring() })]));
  const { schedule } = await loaded(docs);
  const perSecond = new Map<number, number>();
  const boundaries = [T0 + 2 * HOUR, T0 + 3 * HOUR];
  for (const { at } of simulate(schedule, T0, T0 + 4 * HOUR)) perSecond.set(at, (perSecond.get(at) ?? 0) + 1);
  // Before the first window every check runs in step here, so count from it on.
  for (const boundary of boundaries) {
    for (let t = boundary; t < boundary + MIN; t += SEC) {
      if ((t - T0) % (5 * MIN) !== 0) assert.ok((perSecond.get(t) ?? 0) <= 10, `${perSecond.get(t)} at ${t}`);
    }
  }
});

test('the spread stays within a minute and covers it', () => {
  const spreads = Array.from({ length: 1000 }, (_, i) => boundarySpreadMs(`check-${i}`));
  assert.ok(spreads.every((ms) => ms >= 0 && ms < BOUNDARY_SPREAD_MS));
  const perTenSeconds = [0, 0, 0, 0, 0, 0];
  for (const ms of spreads) perTenSeconds[Math.floor(ms / (10 * SEC))]++;
  assert.ok(perTenSeconds.every((n) => n > 100 && n < 230), String(perTenSeconds));
});

// ── Checks this must not touch ─────────────────────────────────────────────

test('checks without maintenance keep their timing', async () => {
  const docs = new Map<string, Doc>([
    ['fast', daily({ checkFrequency: 2, nextCheckAt: T0 + 2 * MIN })],
    ['slow', daily({ nextCheckAt: T0 + 3 * MIN })],
    ['cleared', daily({
      nextCheckAt: T0 + 4 * MIN, maintenanceMode: false, maintenanceExpiresAt: null, maintenanceScheduledStart: null,
      maintenanceScheduledDuration: null, maintenanceRecurring: null, maintenanceRecurringActiveUntil: null,
    })],
  ]);
  const { schedule } = await loaded(docs);
  const due = (t: number) => schedule.getDueChecks(t).map((c) => [c.id, c.nextCheckAt]);
  assert.deepEqual(due(T0 + 2 * MIN - 1), []);
  assert.deepEqual(due(T0 + 4 * MIN), [['fast', T0 + 2 * MIN], ['slow', T0 + 3 * MIN], ['cleared', T0 + 4 * MIN]]);
  schedule.updateNextCheckAt('slow', T0 + DAY, T0 + 4 * MIN);
  assert.equal(schedule.getDueChecks(T0 + DAY - 1).some((c) => c.id === 'slow'), false);
  assert.equal(schedule.getDueChecks(T0 + DAY).some((c) => c.id === 'slow'), true);
});

test('a window after the next regular run changes nothing yet', () => {
  const next = T0 + 2 * MIN;
  assert.equal(maintenanceWakeAt(daily(oneOff(T0 + HOUR, HOUR)), next, T0, 0), next);
  assert.equal(maintenanceWakeAt(daily(recurring()), next, T0, 0), next);
});

test('disabled, domain and heartbeat checks are never woken', async () => {
  const window = oneOff(T0 + HOUR, HOUR);
  const { schedule } = await loaded(new Map([
    ['off', daily({ ...window, disabled: true })],
    ['domain', daily({ ...window, type: 'domain' })],
    ['heartbeat', daily({ ...window, type: 'heartbeat' })],
    ['on', daily(window)],
  ]));
  assert.deepEqual(schedule.getDueChecks(T0 + HOUR + BOUNDARY_SPREAD_MS).map((c) => c.id), ['on']);
  // Disabled between the plan and the boundary, as a plan downgrade does.
  schedule.updateCheck('on', { disabled: true });
  assert.deepEqual(schedule.getDueChecks(T0 + HOUR + BOUNDARY_SPREAD_MS), []);
  schedule.updateNextCheckAt('on', T0 + DAY, T0);
  assert.equal(schedule.getDueChecks(T0 + 2 * DAY).some((c) => c.id === 'on'), false);
});

test('a recurring window the owner ended early is not entered again', () => {
  const now = T0 + 2 * HOUR + 10 * MIN;
  const ended = { ...recurring(), maintenanceMode: false, maintenanceRecurringActiveUntil: T0 + 3 * HOUR };
  assert.equal(wake(ended, now), T0 + 23 * HOUR);
});

test('a document with odd maintenance fields keeps its interval', () => {
  const next = T0 + 23 * HOUR;
  assert.equal(wake(recurring({ timezone: 'Mars/Olympus' })), next);
  assert.equal(wake({ maintenanceRecurring: 'yes' }), next);
  assert.equal(wake({ maintenanceScheduledStart: 'soon', maintenanceScheduledDuration: HOUR }), next);
});

// ── Restart, resync, edits, regions ────────────────────────────────────────

test('a restart in the middle of a window, or after its end, catches up at once', async () => {
  const docs = new Map([
    ['open', daily(oneOff(T0 - HOUR, 2 * HOUR))],
    ['ended', daily({ maintenanceMode: true, maintenanceExpiresAt: T0 - HOUR })],
    ['on', daily({ maintenanceMode: true, maintenanceExpiresAt: T0 + HOUR })],
  ]);
  const { schedule } = await loaded(docs);
  const runs = simulate(schedule, T0, T0 + 2 * HOUR);
  assert.deepEqual(runs.slice(0, 2), [{ at: T0, flag: true }, { at: T0, flag: false }]);
  assert.equal(runs.length, 4);
  for (const { at, flag } of runs.slice(2)) {
    assert.equal(flag, false);
    assert.ok(at >= T0 + HOUR && at <= T0 + HOUR + BOUNDARY_SPREAD_MS);
  }
});

test('a full resync keeps the boundary', async () => {
  const { schedule } = await loaded(new Map([['a', daily(oneOff(T0 + 2 * HOUR, HOUR))]]));
  const info = mock.method(console, 'info', () => undefined);
  await schedule.fullResync({ now: T0 + HOUR });
  info.mock.restore();
  assert.deepEqual(simulate(schedule, T0 + HOUR, T0 + 4 * HOUR).map((r) => r.at), [T0 + 2 * HOUR + A_TICK, T0 + 3 * HOUR + A_TICK]);
});

test('planning, moving and cancelling a window takes effect at once', async () => {
  mock.timers.enable({ apis: ['Date'], now: T0 });
  const info = mock.method(console, 'info', () => undefined);
  try {
    const docs = new Map([['a', daily()]]);
    const { schedule, edit } = await loaded(docs);
    schedule.startRealtimeSync();
    const dueAt = (t: number) => schedule.getDueChecks(t).length === 1;

    docs.set('a', daily(oneOff(T0 + 2 * HOUR, HOUR)));
    await edit('a');
    assert.deepEqual([dueAt(T0 + 2 * HOUR + A - 1), dueAt(T0 + 2 * HOUR + A)], [false, true]);
    docs.set('a', daily(oneOff(T0 + 5 * HOUR, HOUR)));
    await edit('a');
    assert.deepEqual([dueAt(T0 + 5 * HOUR + A - 1), dueAt(T0 + 5 * HOUR + A)], [false, true]);
    docs.set('a', daily());
    await edit('a');
    assert.deepEqual([dueAt(T0 + 23 * HOUR - 1), dueAt(T0 + 23 * HOUR)], [false, true]);
    // A recurring rule whose window is open right now.
    docs.set('a', daily(recurring({ startTimeMinutes: 11 * 60 + 30 })));
    await edit('a');
    assert.equal(dueAt(T0), true);
  } finally {
    info.mock.restore();
    mock.timers.reset();
  }
});

test('an edit while the check runs does not lose the window', async () => {
  mock.timers.enable({ apis: ['Date'], now: T0 });
  const info = mock.method(console, 'info', () => undefined);
  try {
    const docs = new Map([['a', daily({ nextCheckAt: T0 })]]);
    const { schedule, edit } = await loaded(docs);
    schedule.startRealtimeSync();
    schedule.getDueChecks(T0);
    docs.set('a', daily(oneOff(T0, HOUR)));
    await edit('a');
    // The run that was under way knew nothing of the window.
    schedule.updateNextCheckAt('a', T0 + DAY, T0 + SEC);
    assert.deepEqual(simulate(schedule, T0 + SEC, T0 + 2 * HOUR), [
      { at: T0 + SEC + MIN, flag: true },
      { at: T0 + HOUR + A_TICK, flag: false },
    ]);
  } finally {
    info.mock.restore();
    mock.timers.reset();
  }
});

test('only the region that owns the check wakes it', async () => {
  const docs = new Map([['a', daily({ ...oneOff(T0 + HOUR, HOUR), checkRegion: 'vps-us-1' })]]);
  const eu = await loaded(docs);
  const us = await loaded(docs, T0, 'vps-us-1' as never);
  assert.deepEqual(eu.schedule.getDueChecks(T0 + 2 * HOUR), []);
  assert.equal(us.schedule.getDueChecks(T0 + 2 * HOUR).length, 1);
});

// ── Daylight saving ────────────────────────────────────────────────────────

const copenhagen = (startTimeMinutes: number, durationMinutes: number) =>
  recurring({ startTimeMinutes, durationMinutes, timezone: 'Europe/Copenhagen', daysOfWeek: [0] });

test('daylight saving: the start follows the local clock', () => {
  const start = (over: Doc, now: number) => maintenanceWakeAt(daily(over), now + DAY, now, 0);
  // Sunday 04:00 in Copenhagen: 03:00 UTC in winter, 02:00 UTC once summer time has begun.
  assert.equal(start(copenhagen(240, 60), Date.UTC(2027, 2, 20, 12)), Date.UTC(2027, 2, 21, 3));
  assert.equal(start(copenhagen(240, 60), Date.UTC(2027, 2, 27, 12)), Date.UTC(2027, 2, 28, 2));
  // 02:30 happens twice on 2027-10-31. The first one counts.
  assert.equal(start(copenhagen(150, 60), Date.UTC(2027, 9, 30, 12)), Date.UTC(2027, 9, 31, 0, 30));
});

test('daylight saving: a window inside the skipped hour causes no unprotected probe', () => {
  // On 2027-03-28 the clock in Copenhagen goes from 02:00 to 03:00 at 01:00 UTC.
  // checks.ts never enters a window of 02:00 to 03:00 that night.
  const before = Date.UTC(2027, 2, 27, 12);
  const skipped = daily(copenhagen(120, 60));
  assert.equal(maintenanceWakeAt(skipped, before + DAY, before, 0), before + DAY);
  const during = Date.UTC(2027, 2, 28, 1, 30);
  assert.equal(maintenanceWakeAt(skipped, before + DAY, during, MISSED_BOUNDARY_RETRY_MS), before + DAY);
  // One that reaches past it does open, at 03:00 local time.
  assert.equal(maintenanceWakeAt(daily(copenhagen(120, 120)), before + DAY, before, 0), Date.UTC(2027, 2, 28, 1));
});
