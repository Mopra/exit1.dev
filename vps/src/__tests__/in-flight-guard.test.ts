/**
 * One check never runs twice at once, also when an abandoned invocation
 * publishes late.
 *
 * The model below replays the dispatcher of runner.ts (dispatch(), the worker
 * finally with releaseSlot(), the status hook) around the real InFlightGuard.
 * Time is driven by hand.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InFlightGuard } from '../in-flight-guard.js';

const CHECK = 'check_x';
const INTERVAL_MS = 120_000;
const BACKOFF_MS = 30_000; // FAILED_CHECK_BACKOFF_MS

interface Task {
  name: string;
  token: number;
  released: boolean;
  running: boolean;
}

/** What the hook does with the guard when a status update carries nextCheckAt. */
type HookRule = (guard: Guard, checkId: string, publisher: Task | undefined) => void;
interface Guard {
  size: number;
  has(id: string): boolean;
  claim(id: string): number;
  release(id: string, token: number | undefined): boolean;
}

// The rule before the fix: any publish deletes the entry, whoever owns it.
class UnownedGuard implements Guard {
  private readonly ids = new Set<string>();
  get size() { return this.ids.size; }
  has(id: string) { return this.ids.has(id); }
  claim(id: string) { this.ids.add(id); return 0; }
  release(id: string) { return this.ids.delete(id); }
}

function createRunner(guard: Guard, permits: number) {
  let now = 0;
  let nextCheckAt = 0;
  let free = permits;
  const waiting: Task[] = [];
  const executing = new Map<string, Task>();
  const probesStarted: string[] = [];
  let concurrentPeak = 0;
  let counter = 0;

  const start = (task: Task) => {
    task.running = true;
    executing.set(CHECK, task);
    probesStarted.push(task.name);
    const runningNow = tasks.filter((t) => t.running).length;
    if (runningNow > concurrentPeak) concurrentPeak = runningNow;
  };
  const tasks: Task[] = [];

  return {
    get now() { return now; },
    get nextCheckAt() { return nextCheckAt; },
    get probesStarted() { return probesStarted; },
    get concurrentPeak() { return concurrentPeak; },
    get waiting() { return waiting.map((t) => t.name); },
    advanceTo(ms: number) { now = ms; },
    /** Other checks hold or return pool permits. */
    takePermits(n: number) { free -= n; },
    givePermit() {
      const next = waiting.shift();
      if (next) start(next); else free++;
    },
    /** One dispatcher tick for the one check of this model. */
    tick(): Task | null {
      if (nextCheckAt > now) return null;
      if (guard.has(CHECK) || executing.has(CHECK)) return null;
      const task: Task = { name: `run${++counter}`, token: guard.claim(CHECK), released: false, running: false };
      tasks.push(task);
      if (free > 0) { free--; start(task); } else waiting.push(task);
      return task;
    },
    /** The status hook: a status update with nextCheckAt from `publisher`. */
    publish(publisher: Task | undefined, at: number) {
      nextCheckAt = at;
      guard.release(CHECK, publisher?.token);
    },
    /** releaseSlot(): the worker's finally, on completion or on the timeout. */
    releaseSlot(task: Task, opts: { timedOut?: boolean } = {}) {
      if (opts.timedOut && nextCheckAt <= now) nextCheckAt = now + BACKOFF_MS;
      if (task.released) return;
      task.released = true;
      task.running = false;
      guard.release(CHECK, task.token);
      if (executing.get(CHECK) === task) executing.delete(CHECK);
      this.givePermit();
    },
    /** The invocation's code really stops (an abandoned one settles late). */
    settle(task: Task) { task.running = false; },
  };
}

// The same timeline against both rules. Returns what happened.
function lateAbandonedPublish(guard: Guard) {
  const r = createRunner(guard, 1);

  // t=0: A is dispatched and gets the pool's free permit.
  const a = r.tick();
  assert.ok(a);
  assert.deepEqual(r.probesStarted, ['run1']);

  // t=120s: A exceeds the invocation timeout. The worker's finally releases
  // its slot and reschedules the check on the failure backoff. A's code keeps
  // running in the background, parked in an alert send.
  r.advanceTo(120_000);
  r.releaseSlot(a, { timedOut: true });
  a.running = true; // abandoned, not stopped
  assert.equal(r.nextCheckAt, 150_000);
  // Other checks take the permit A returned: the pool is saturated.
  r.takePermits(1);

  // t=150s: B is claimed and waits for a permit.
  r.advanceTo(150_000);
  const b = r.tick();
  assert.ok(b);
  assert.deepEqual(r.waiting, ['run2']);
  assert.equal(r.tick(), null, 'B holds the guard while it waits');

  // t=151s: A's alert went out; it publishes the announced state with
  // nextCheckAt = now (toAlertedStateUpdate) and settles.
  r.advanceTo(151_000);
  r.publish(a, r.now);
  r.settle(a);

  // t=151.5s: the next dispatcher tick.
  r.advanceTo(151_500);
  const b2 = r.tick();

  // Permits come back; whatever waits gets to run.
  r.givePermit();
  r.givePermit();

  return { r, b, b2 };
}

test('the bug: with an unowned guard a late publish drops the waiting invocation\'s guard and the check runs twice', () => {
  const { r, b2 } = lateAbandonedPublish(new UnownedGuard());
  assert.ok(b2, 'a second invocation was dispatched next to the waiting one');
  assert.deepEqual(r.probesStarted, ['run1', 'run2', 'run3']);
  assert.equal(r.concurrentPeak, 2, 'B and B2 probe at once');
});

test('with the owned guard the late publish of an abandoned invocation cannot clear the newer claim', () => {
  const { r, b, b2 } = lateAbandonedPublish(new InFlightGuard());
  assert.equal(b2, null, 'no second invocation while B waits');
  assert.deepEqual(r.probesStarted, ['run1', 'run2']);
  assert.equal(r.concurrentPeak, 1);
  // The publish still moved the schedule: B runs from the published state,
  // and that is the immediate recheck.
  assert.equal(r.nextCheckAt, 151_000);

  // B completes normally: publishes its own schedule and releases.
  r.publish(b, r.now + INTERVAL_MS);
  r.releaseSlot(b);
  assert.equal(r.tick(), null, 'not due until the next interval');
  r.advanceTo(r.nextCheckAt);
  assert.ok(r.tick(), 'and then it is dispatched again as usual');
});

test('no newer invocation: the late publish still gets the check probed again on the next tick', () => {
  const r = createRunner(new InFlightGuard(), 1);
  const a = r.tick();
  assert.ok(a);
  r.advanceTo(120_000);
  r.releaseSlot(a, { timedOut: true });
  assert.equal(r.nextCheckAt, 150_000);

  // A publishes at 125 s, before the backoff reschedule came up.
  r.advanceTo(125_000);
  r.publish(a, r.now);
  r.settle(a);
  r.advanceTo(125_500);
  const next = r.tick();
  assert.ok(next, 'the UP does not wait for the backoff or a full interval');
  assert.deepEqual(r.probesStarted, ['run1', 'run2']);
  assert.equal(r.concurrentPeak, 1);
});

test('a newer invocation that is already running is not doubled either', () => {
  const r = createRunner(new InFlightGuard(), 2);
  const a = r.tick();
  assert.ok(a);
  r.advanceTo(120_000);
  r.releaseSlot(a, { timedOut: true });
  r.advanceTo(150_000);
  const b = r.tick();
  assert.ok(b);
  assert.deepEqual(r.probesStarted, ['run1', 'run2']);

  // A publishes while B probes.
  r.advanceTo(151_000);
  r.publish(a, r.now);
  r.advanceTo(151_500);
  assert.equal(r.tick(), null, 'B still owns the check');

  // B finds the baseline changed under it and skips its write (superseded in
  // processOneCheck), so the schedule still says "due": the recheck follows
  // as soon as B is done.
  r.releaseSlot(b);
  const c = r.tick();
  assert.ok(c);
  assert.equal(r.concurrentPeak, 1);
});

test('an invocation releases its own claim early through the hook, as before', () => {
  const guard = new InFlightGuard();
  const r = createRunner(guard, 1);
  const a = r.tick();
  assert.ok(a);
  assert.equal(guard.has(CHECK), true);
  r.publish(a, INTERVAL_MS);
  assert.equal(guard.has(CHECK), false, 'released at the status update, before the worker finishes');
  assert.equal(r.tick(), null, 'the executing entry and the schedule still hold the check');
  r.releaseSlot(a); // the second release of the same token is a no-op
  assert.equal(guard.size, 0);
});

test('a status update from outside any invocation releases nothing', () => {
  const guard = new InFlightGuard();
  const r = createRunner(guard, 0);
  const queued = r.tick();
  assert.ok(queued);
  r.publish(undefined, 0);
  assert.equal(guard.has(CHECK), true);
  assert.equal(r.tick(), null);
});

test('InFlightGuard: only the owner releases, tokens are never reused', () => {
  const guard = new InFlightGuard();
  const first = guard.claim('a');
  assert.equal(guard.size, 1);
  assert.equal(guard.release('a', undefined), false);
  assert.equal(guard.release('a', first + 1), false);
  assert.equal(guard.release('b', first), false, 'a token is for one check');
  assert.equal(guard.has('a'), true);
  assert.equal(guard.release('a', first), true);
  assert.equal(guard.release('a', first), false, 'released once');
  assert.equal(guard.size, 0);

  const second = guard.claim('a');
  assert.notEqual(second, first);
  assert.equal(guard.release('a', first), false, 'the old owner cannot release the new claim');
  assert.equal(guard.has('a'), true);
  assert.equal(guard.release('a', second), true);
});
