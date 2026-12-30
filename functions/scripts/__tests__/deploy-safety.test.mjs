/**
 * Tests for the deploy guards (deploy-safety.mjs) and for the way
 * deploy-lib.mjs uses them.
 *
 * Nothing here deploys. The clock and the pid check are fakes wherever a
 * decision is tested. Lock, stamp and resume files live in a temp folder
 * (DEPLOY_LIB_TEST_TMP, else the system temp folder). The runs of
 * deploy-changed.mjs from start to end are in deploy-changed-e2e.test.mjs.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHUNK_DEFAULT, CHUNK_SAFE, hashLib, runBatches, toBatches } from '../deploy-lib.mjs';
import * as safety from '../deploy-safety.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_PARENT = process.env.DEPLOY_LIB_TEST_TMP || os.tmpdir();
mkdirSync(TMP_PARENT, { recursive: true });
const TMP = mkdtempSync(path.join(TMP_PARENT, 'deploy-safety-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

const MIN = 60 * 1000;
const names = (n, prefix = 'fn') => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, '0')}`);

// ---- 1. pacing -------------------------------------------------------------

test('batch size: 53 by default, 20 is one flag or one constant away', () => {
  assert.equal(CHUNK_DEFAULT, 53);
  assert.equal(CHUNK_SAFE, 20);
  assert.ok(CHUNK_DEFAULT + 7 <= safety.WRITE_LIMIT, 'a margin of 7 writes under the limit of 60');
  assert.deepEqual(toBatches(names(159), CHUNK_DEFAULT).map((b) => b.length), [53, 53, 53]);
  assert.deepEqual(toBatches(names(159), CHUNK_SAFE).map((b) => b.length), [20, 20, 20, 20, 20, 20, 20, 19]);
});

test('waitBeforeBatchMs: two batches of 53 need 90 s between their starts', () => {
  const wait = (started, nextCount, nowMs) => safety.waitBeforeBatchMs({ started, nextCount, nowMs });
  assert.equal(wait([], 53, 0), 0, 'the first batch never waits');
  assert.equal(wait([{ atMs: 0, count: 53 }], 53, 100_000), 0, 'a batch that took 100 s: the next starts at once');
  assert.equal(wait([{ atMs: 0, count: 53 }], 53, 90_000), 0, 'exactly 90 s is enough');
  assert.equal(wait([{ atMs: 0, count: 53 }], 53, 20_000), 70_000, 'a batch that came back in 20 s: wait the other 70');
  assert.equal(wait([{ atMs: 0, count: 53 }], 7, 20_000), 0, '53 + 7 is 60, which is allowed');
  assert.equal(wait([{ atMs: 0, count: 53 }], 8, 20_000), 70_000, '53 + 8 is 61, which is not');
});

test('waitBeforeBatchMs: small batches add up, and only as many as needed are waited out', () => {
  const started = [{ atMs: 0, count: 20 }, { atMs: 10_000, count: 20 }];
  assert.equal(safety.waitBeforeBatchMs({ started, nextCount: 20, nowMs: 20_000 }), 0, '20 + 20 + 20 fits');
  const three = [...started, { atMs: 20_000, count: 20 }];
  assert.equal(safety.waitBeforeBatchMs({ started: three, nextCount: 20, nowMs: 30_000 }), 60_000, 'the fourth waits for the first to be 90 s old');
  assert.equal(safety.waitBeforeBatchMs({ started: three, nextCount: 41, nowMs: 30_000 }), 80_000, 'a bigger one waits out two of them');
});

/** Run batches against a fake clock. `callSec(i)` is how long call i takes. */
async function paced(counts, callSec) {
  let clock = 1_000_000;
  const starts = [];
  const batches = counts.map((n, i) => names(n, `b${i}_`));
  const res = await runBatches({
    batches,
    deploy: async (batch, i) => {
      starts.push({ atMs: clock, count: batch.length });
      clock += callSec(i) * 1000;
      return 0;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  return { res, starts };
}

/** The most writes any 90 s stretch of starts holds. */
function worstWindow(starts) {
  let worst = 0;
  for (const a of starts) {
    const sum = starts.filter((b) => b.atMs >= a.atMs && b.atMs < a.atMs + safety.BURST_SPACING_SEC * 1000).reduce((s, b) => s + b.count, 0);
    worst = Math.max(worst, sum);
  }
  return worst;
}

test('runBatches: a full deploy of 159 at the measured 157 s per call never waits', async () => {
  const { res, starts } = await paced([53, 53, 53], () => 157);
  assert.equal(res.status, 'done');
  assert.deepEqual(res.batchWaitSeconds, [0, 0, 0]);
  assert.deepEqual(res.batchSeconds, [157, 157, 157]);
  assert.ok(worstWindow(starts) <= 60);
});

test('runBatches: calls that come back fast are held apart, so no 90 s holds more than 60 writes', async () => {
  const fast = await paced([53, 53, 53], () => 5);
  assert.deepEqual(fast.res.batchWaitSeconds, [0, 85, 85]);
  assert.ok(worstWindow(fast.starts) <= 60);

  const old = await paced([20, 20, 20, 20, 20, 20, 20, 19], () => 5);
  assert.ok(worstWindow(old.starts) <= 60, 'the same rule holds for batches of 20');

  // Any mix of sizes and call times.
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 40; round++) {
    const counts = Array.from({ length: 2 + rnd(6) }, () => 1 + rnd(53));
    const times = counts.map(() => rnd(130));
    const { starts } = await paced(counts, (i) => times[i]);
    assert.ok(worstWindow(starts) <= 60, `counts ${counts} times ${times}`);
  }
});

test('slowCallNote: only a call far over the model is flagged', () => {
  assert.deepEqual([9, 20, 53].map(safety.expectedCallSec), [103, 116, 156]);
  for (const sec of [89, 96, 110]) assert.equal(safety.slowCallNote(20, sec), null, `${sec}s was measured for 20 and is normal`);
  assert.equal(safety.slowCallNote(53, 120), null);
  // The line sits at the model plus the margin: 156 + 40 for a batch of 53.
  assert.equal(safety.slowCallNote(53, 196), null);
  assert.match(safety.slowCallNote(53, 197), /197s is long for 53 functions \(about 156s expected\)[\s\S]*--chunk 20/);
  assert.match(safety.slowCallNote(20, 157), /157s is long for 20 functions \(about 116s expected\)/);
});

test('slowCallNote: the real calls of 2026-12-30 are not flagged, a clearly slow one is', () => {
  // [functions, seconds]. The 96 s is the average of 32 older batches of 20.
  const measured = [[9, 99], [9, 106], [20, 96], [53, 148], [53, 157], [53, 164]];
  for (const [count, sec] of measured) {
    assert.equal(safety.slowCallNote(count, sec), null, `${count} functions in ${sec}s is a healthy call`);
    assert.ok(Math.abs(sec - safety.expectedCallSec(count)) <= 20, `the model is within 20 s of ${count} functions in ${sec}s`);
  }
  assert.match(safety.slowCallNote(53, 260), /260s is long for 53 functions \(about 156s expected\)/);
  assert.match(safety.slowCallNote(9, 260), /260s is long for 9 functions \(about 103s expected\)/);
});

// ---- 2. the lock -----------------------------------------------------------

const T0 = Date.UTC(2026, 11, 30, 12, 0, 0);
const heldBy = (over = {}) => ({
  token: 't-1',
  pid: 4242,
  host: 'pc',
  startedAtMs: T0,
  touchedAtMs: T0,
  command: 'deploy-changed --all --yes',
  cwd: 'C:/repo/functions',
  ...over,
});
const alive = () => true;
const dead = () => false;

test('lockVerdict: free, held by a live pid, held by the clock after a dead one, stale', () => {
  const at = (ms, lock, isAlive = alive, host = 'pc') => safety.lockVerdict(lock, { nowMs: T0 + ms, isAlive, host }).state;
  assert.equal(at(0, null), 'free');
  assert.equal(at(5 * MIN, heldBy()), 'held', 'the pid runs and the lock is young');
  assert.equal(at(44 * MIN, heldBy()), 'held', 'under the limit of 45 minutes');
  assert.equal(at(46 * MIN, heldBy()), 'stale', 'a live pid that said nothing for 46 minutes (the pid may belong to something else by now)');
  assert.equal(at(46 * MIN, heldBy({ touchedAtMs: T0 + 30 * MIN })), 'held', 'a long run that touched the lock 16 minutes ago');
  assert.equal(at(5 * MIN, heldBy({ host: 'other' }), dead), 'held', 'a pid on another machine cannot be checked here: only age counts');
  assert.equal(at(46 * MIN, heldBy({ host: 'other' }), dead), 'stale');

  // The pid is gone. That alone frees nothing: a call it started may still write.
  assert.equal(safety.LOCK_QUIET_MS, 6 * MIN);
  assert.ok(safety.HEARTBEAT_MS >= 20_000 && safety.HEARTBEAT_MS <= 30_000);
  assert.equal(at(0, heldBy(), dead), 'held', 'killed a moment ago');
  assert.equal(at(5 * MIN, heldBy(), dead), 'held');
  assert.equal(at(6 * MIN - 1, heldBy(), dead), 'held', 'one millisecond short of the quiet time');
  assert.equal(at(6 * MIN, heldBy(), dead), 'stale');
  assert.equal(at(9 * MIN, heldBy({ touchedAtMs: T0 + 4 * MIN }), dead), 'held', 'the quiet time counts from the last touch, not from the start');
  assert.equal(at(10 * MIN, heldBy({ touchedAtMs: T0 + 4 * MIN }), dead), 'stale');
  const waiting = safety.lockVerdict(heldBy(), { nowMs: T0 + 2 * MIN, isAlive: dead, host: 'pc' });
  assert.equal(waiting.waitMs, 4 * MIN, 'it says how long is left');
  assert.match(waiting.why, /script \(pid 4242\) is gone without releasing the lock, so a firebase call it started may still be writing/);
  assert.equal(safety.lockVerdict(heldBy(), { nowMs: T0 + 2 * MIN, isAlive: alive, host: 'pc' }).waitMs, undefined, 'a live holder is not a matter of waiting out the clock');
  assert.match(safety.lockVerdict(heldBy(), { nowMs: T0 + 7 * MIN, isAlive: dead, host: 'pc' }).why, /pid 4242 is not running and the lock has been quiet for 7 min/);
  // The quiet time is one number, and a test may shorten it.
  assert.equal(safety.lockVerdict(heldBy(), { nowMs: T0 + 2000, isAlive: dead, host: 'pc', quietMs: 1000 }).state, 'stale');
  assert.equal(safety.lockVerdict(heldBy(), { nowMs: T0 + 500, isAlive: dead, host: 'pc', quietMs: 1000 }).waitMs, 500);
});

test('lockVerdict: a dead script whose recorded call still runs holds the lock, and dead pids alone free nothing', () => {
  const only = (...pids) => (pid) => pids.includes(pid);
  const v = (lock, isAlive, ms = MIN) => safety.lockVerdict(lock, { nowMs: T0 + ms, isAlive, host: 'pc' });
  const withChild = heldBy({ childPid: 777 });

  const orphan = v(withChild, only(777));
  assert.deepEqual([orphan.state, orphan.childAlive, orphan.waitMs], ['held', true, undefined], 'the script is gone, the call is not');
  assert.match(orphan.why, /script \(pid 4242\) is gone, but the call it started \(pid 777\) is still running/);
  assert.equal(v(withChild, only(777), 20 * MIN).state, 'held', 'for as long as that pid runs, whatever the quiet time');
  assert.equal(v(withChild, only(4242)).state, 'held', 'the script runs, the call has ended');
  assert.equal(v(withChild, only(4242, 777)).state, 'held');

  // Both pids gone. On Windows the recorded pid is a cmd.exe wrapper, so this says nothing about firebase itself.
  const both = v(withChild, dead);
  assert.deepEqual([both.state, both.waitMs], ['held', 5 * MIN]);
  assert.equal(v(heldBy({ childPid: null }), dead).state, 'held');
  assert.equal(v(withChild, dead, 7 * MIN).state, 'stale', 'only the quiet time frees it');
  assert.equal(v(withChild, only(777), 46 * MIN).state, 'stale', 'after 45 silent minutes that pid belongs to something else');

  const file = 'C:/home/.exit1-deploy/lock-p.json';
  let text = safety.lockRefusal(withChild, file, T0 + MIN, orphan);
  assert.match(text, /^Another deploy of this Firebase project holds the lock on this machine\./);
  assert.match(text, /firebase call pid 777/);
  assert.match(text, /That script is gone, but the call it started \(pid 777\) still runs\. Wait for it to end\./);
  assert.match(text, /check first what that pid is \(tasklist \/FI "PID eq 777"\), then: taskkill \/PID 777 \/T \/F/);
  assert.match(text, /if you are sure no deploy and no firebase call runs, delete that file by hand/);

  // Killed, pids gone: the message says how long to wait and shows the lock.
  text = safety.lockRefusal(withChild, file, T0 + MIN, both);
  assert.match(text, /That script is gone and did not release the lock/);
  assert.match(text, /Wait 300 s more: a lock like this may be taken over after 6 quiet minutes, and it was last touched 60 s ago\./);
  assert.match(text, /Nothing was built or deployed\./);
  assert.ok(text.includes(`Its contents: ${JSON.stringify(withChild)}`), text);
  assert.doesNotMatch(text, /taskkill/, 'no pid to point at');

  // A live holder: plain wait, and the contents all the same.
  text = safety.lockRefusal(withChild, file, T0 + MIN, v(withChild, only(4242)));
  assert.match(text, /Wait for it to end, then run this again\./);
  assert.ok(text.includes('Its contents: {"token":"t-1"'));
});

test('the lock is per Firebase project and per user, not per checkout', () => {
  assert.equal(safety.projectIdFrom('{ "projects": { "default": "example-project" } }'), 'example-project');
  for (const bad of ['', '{', '{}', '{ "projects": {} }', '{ "projects": { "default": 5 } }', '{ "projects": { "default": " " } }']) {
    assert.equal(safety.projectIdFrom(bad), null, bad);
  }
  const file = safety.lockPathFor('example-project', path.join('C:', 'Users', 'someone'));
  assert.equal(file, path.join('C:', 'Users', 'someone', '.exit1-deploy', 'lock-example-project.json'));
  assert.notEqual(safety.lockPathFor('other-project', 'H'), safety.lockPathFor('example-project', 'H'));
  assert.equal(path.basename(safety.lockPathFor('../../evil id', 'H')), 'lock-.._.._evil_id.json', 'a project id cannot leave the folder');
  assert.ok(safety.lockPathFor('p').startsWith(os.homedir()));
});

test('lockVerdict: a lock file that does not parse is held while it may still be written, then stale', () => {
  const v = (age) => safety.lockVerdict({ corrupt: true, mtimeMs: T0 }, { nowMs: T0 + age, isAlive: alive, host: 'pc' }).state;
  assert.equal(v(2_000), 'held');
  assert.equal(v(60_000), 'stale');
});

test('acquireLock: a live lock is refused and the message says who holds it', () => {
  const file = path.join(TMP, 'live.lock');
  const first = safety.acquireLock({ file, command: 'deploy-changed --all --yes', cwd: 'C:/one/functions', pid: 111, host: 'pc', now: () => T0, isAlive: alive });
  assert.equal(first.ok, true);
  assert.equal(first.tookOver, null);

  const second = safety.acquireLock({ file, command: 'deploy-changed', cwd: 'C:/two/functions', pid: 222, host: 'pc', now: () => T0 + 3 * MIN, isAlive: alive });
  assert.equal(second.ok, false);
  assert.match(second.message, /Another deploy of this Firebase project holds the lock on this machine/);
  assert.match(second.message, /pid 111 on pc/);
  assert.match(second.message, /started 2026-12-30T12:00:00\.000Z \(3 min ago\)/);
  assert.match(second.message, /command "deploy-changed --all --yes", in C:\/one\/functions/);
  assert.equal(safety.readLock(file).pid, 111, 'the refused run left the lock alone');

  // Only the owner can release it.
  safety.releaseLock({ file, token: 'not-mine' });
  assert.equal(existsSync(file), true);
  safety.releaseLock({ file, token: first.token });
  assert.equal(existsSync(file), false);
  safety.releaseLock({ file, token: first.token }); // twice is fine
});

test('acquireLock: a lock whose pid is gone is refused until it has been quiet for 6 minutes, then taken over with a note', () => {
  for (const [label, isAlive, later, why] of [
    ['dead pid', dead, 7 * MIN, /pid 111 is not running and the lock has been quiet for 7 min/],
    ['age', alive, 50 * MIN, /no sign of life for 50 min/],
  ]) {
    const file = path.join(TMP, `stale-${label.replace(' ', '-')}.lock`);
    const old = safety.acquireLock({ file, command: 'old run', pid: 111, host: 'pc', now: () => T0, isAlive: alive });
    if (isAlive === dead) {
      // Right after the kill, and again 5 minutes later: not yet.
      for (const soon of [1000, 5 * MIN]) {
        const early = safety.acquireLock({ file, command: 'new run', pid: 222, host: 'pc', now: () => T0 + soon, isAlive });
        assert.equal(early.ok, false, `${soon} ms after the last touch`);
        assert.match(early.message, new RegExp(`Wait ${(6 * MIN - soon) / 1000} s more`));
        assert.match(early.message, /Its contents: \{"token":/);
        assert.equal(safety.readLock(file).token, old.token, 'the lock was left alone');
      }
    }
    const next = safety.acquireLock({ file, command: 'new run', pid: 222, host: 'pc', now: () => T0 + later, isAlive });
    assert.equal(next.ok, true, label);
    assert.match(next.tookOver, /took over a stale deploy lock/, label);
    assert.match(next.tookOver, why, label);
    assert.match(next.tookOver, /command "old run"/, label);
    assert.match(next.tookOver, /Nobody released that lock, so that run did not end cleanly\. Check what it left: firebase functions:list/, label);
    assert.equal(safety.readLock(file).pid, 222);
    // The run that lost the lock finds out before its next batch, and cannot remove the new one.
    assert.equal(safety.touchLock({ file, token: old.token }), false);
    safety.releaseLock({ file, token: old.token });
    assert.equal(safety.readLock(file).pid, 222);
    assert.equal(safety.touchLock({ file, token: next.token, now: () => T0 + later + MIN }), true);
    assert.equal(safety.readLock(file).touchedAtMs, T0 + later + MIN);
  }
});

test('acquireLock: a short quiet time can be passed in, and a takeover still needs it to have passed', () => {
  const file = path.join(TMP, 'short-quiet.lock');
  safety.acquireLock({ file, command: 'old run', pid: 111, host: 'pc', now: () => T0, isAlive: alive });
  const take = (ms) => safety.acquireLock({ file, command: 'new run', pid: 222, host: 'pc', now: () => T0 + ms, isAlive: dead, quietMs: 2000 });
  assert.equal(take(1999).ok, false);
  assert.equal(take(2000).ok, true);
});

test('touchLock keeps a long run alive past 45 minutes', () => {
  const file = path.join(TMP, 'long.lock');
  const mine = safety.acquireLock({ file, command: 'long run', pid: 111, host: 'pc', now: () => T0, isAlive: alive });
  safety.touchLock({ file, token: mine.token, now: () => T0 + 40 * MIN });
  const other = safety.acquireLock({ file, command: 'second', pid: 222, host: 'pc', now: () => T0 + 60 * MIN, isAlive: alive });
  assert.equal(other.ok, false, 'touched 20 minutes ago, so still held');
});

test('holdLockForProcess: released on exit, SIGTERM, SIGHUP and SIGBREAK', () => {
  for (const event of ['exit', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    const file = path.join(TMP, `proc-${event}.lock`);
    const proc = new EventEmitter();
    const exits = [];
    proc.exit = (code) => exits.push(code);
    const said = [];
    const got = safety.holdLockForProcess({ file, command: 'run', proc, log: (l) => said.push(l) });
    assert.equal(got.ok, true);
    assert.equal(existsSync(file), true);
    proc.emit(event, 0);
    assert.equal(existsSync(file), false, `${event} releases the lock`);
    if (event !== 'exit') {
      assert.deepEqual(exits, [143]);
      assert.match(said.join('\n'), new RegExp(`Stopped by ${event}`));
    }
  }
});

test('holdLockForProcess: the heartbeat touches the lock while the process runs, and stops with the release', async () => {
  const file = path.join(TMP, 'beat.lock');
  const proc = new EventEmitter();
  const got = safety.holdLockForProcess({ file, command: 'run', proc, log: () => {}, heartbeatMs: 15, isAlive: (pid) => pid === process.pid });
  got.setChild(4321);
  const first = safety.readLock(file).touchedAtMs;
  await new Promise((r) => setTimeout(r, 200));
  const later = safety.readLock(file);
  assert.ok(later.touchedAtMs > first, 'touched again without anybody asking');
  assert.equal(later.childPid, 4321, 'a beat does not drop the recorded call');
  got.setChild(null);
  proc.emit('exit', 0);
  assert.equal(existsSync(file), false);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(existsSync(file), false, 'no beat after the release');
  // Another run took the lock over: the beat of the old run must not write into it.
  const proc2 = new EventEmitter();
  const old = safety.holdLockForProcess({ file, command: 'old', proc: proc2, log: () => {}, heartbeatMs: 15 });
  assert.equal(old.ok, true);
  const thief = { token: 'thief', pid: 1, host: 'pc', startedAtMs: 5, touchedAtMs: 5, command: 'other', cwd: 'x' };
  writeFileSync(file, JSON.stringify(thief));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(safety.readLock(file), thief);
  proc2.emit('exit', 0);
  assert.deepEqual(safety.readLock(file), thief, 'and its release leaves the new lock alone');
  rmSync(file);
});

test('holdLockForProcess: a running firebase call is stopped before the lock goes, and the lock stays if it will not stop', () => {
  for (const [label, killWorks] of [['stops', true], ['will not stop', false]]) {
    for (const event of ['exit', 'SIGTERM']) {
      const file = path.join(TMP, `child-${killWorks}-${event}.lock`);
      const proc = new EventEmitter();
      proc.exit = () => {};
      const said = [];
      const running = new Set([555]);
      const killed = [];
      let paused = 0;
      const got = safety.holdLockForProcess({
        file,
        command: 'run',
        proc,
        log: (l) => said.push(l),
        isAlive: (pid) => pid === process.pid || running.has(pid),
        pause: (ms) => (paused += ms),
        kill: (pid) => {
          killed.push(pid);
          if (killWorks) running.delete(pid);
        },
      });
      assert.equal(got.setChild(555), true);
      assert.equal(safety.readLock(file).childPid, 555, 'the lock names the running call');
      proc.emit(event, 0);
      assert.deepEqual(killed, [555], `${label}, ${event}: the call is stopped first`);
      assert.equal(existsSync(file), !killWorks, `${label}, ${event}`);
      assert.equal(paused, killWorks ? 0 : 5000, 'it waits up to 5 s for the call to go');
      if (!killWorks) {
        assert.match(said.join('\n'), /The firebase call \(pid 555\) is still running\. The deploy lock stays until it ends\./);
        if (event === 'SIGTERM') assert.match(said.join('\n'), /Stopped by SIGTERM\. The deploy lock is kept\./);
        // And nobody can take it over while that call lives.
        const next = safety.acquireLock({ file, command: 'next', isAlive: (pid) => running.has(pid) });
        assert.equal(next.ok, false);
        assert.match(next.message, /the call it started \(pid 555\) still runs/);
      }
    }
  }
  // A call that ended by itself: setChild(null), then nothing is killed.
  const file = path.join(TMP, 'child-ended.lock');
  const proc = new EventEmitter();
  const killed = [];
  const got = safety.holdLockForProcess({ file, command: 'run', proc, log: () => {}, kill: (pid) => killed.push(pid) });
  got.setChild(process.pid);
  got.setChild(null);
  assert.equal(safety.readLock(file).childPid, null);
  assert.equal(got.touch(), true);
  proc.emit('exit', 0);
  assert.deepEqual([killed, existsSync(file)], [[], false]);
});

const SAFETY_URL = pathToFileURL(path.join(SCRIPTS_DIR, 'deploy-safety.mjs')).href;
const holder = (file, tail) =>
  `import(${JSON.stringify(SAFETY_URL)}).then((m) => { const got = m.holdLockForProcess({ file: ${JSON.stringify(file)}, command: 'child' }); console.log(got.ok ? 'held' : 'refused'); ${tail} });`;

test('a real process: the lock is gone after a thrown error and after process.exit', () => {
  for (const [label, tail, status] of [
    ['throw', `throw new Error('boom');`, 1],
    ['exit', `process.exit(3);`, 3],
    ['normal end', ``, 0],
  ]) {
    const file = path.join(TMP, `real-${label.replace(' ', '-')}.lock`);
    const out = spawnSync(process.execPath, ['-e', holder(file, tail)], { encoding: 'utf8', timeout: 30000 });
    assert.match(out.stdout, /held/, label);
    assert.equal(out.status, status, `${label}: it must end by itself, the heartbeat may not keep it running`);
    assert.equal(existsSync(file), false, `${label}: lock released (and the heartbeat does not keep the process alive)`);
  }
});

test('a real process: refused while it lives, refused right after it is killed, taken over once the quiet time is up', async () => {
  const file = path.join(TMP, 'real-live.lock');
  const child = spawn(process.execPath, ['-e', holder(file, `setInterval(() => {}, 1000);`)], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => (String(d).includes('held') ? resolve() : null));
      child.on('exit', () => reject(new Error('the child ended before it held the lock')));
    });
    const refused = safety.acquireLock({ file, command: 'second' });
    assert.equal(refused.ok, false);
    assert.match(refused.message, new RegExp(`pid ${child.pid} on `));
    assert.doesNotMatch(refused.message, /Wait \d+ s more/);
  } finally {
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL'); // a hard kill runs no handler, so the file stays behind
    await gone;
  }
  assert.equal(existsSync(file), true, 'a killed process cannot clean up');
  const soon = safety.acquireLock({ file, command: 'right after the kill' });
  assert.equal(soon.ok, false, 'the pid is gone, but nobody knows what it left running');
  assert.match(soon.message, /did not release the lock[\s\S]*Wait 3\d\d s more/);
  const next = safety.acquireLock({ file, command: 'after the quiet time', now: () => Date.now() + 7 * MIN });
  assert.equal(next.ok, true);
  assert.match(next.tookOver, new RegExp(`pid ${child.pid} is not running and the lock has been quiet for 7 min`));
  safety.releaseLock({ file, token: next.token });
  assert.equal(existsSync(file), false);
});

/** A script that holds the lock, starts a long call, records it, and prints the pid of the call. */
const holderWithCall = (file, tail) =>
  `import(${JSON.stringify(SAFETY_URL)}).then(async (m) => {
    const { spawn } = await import('node:child_process');
    const got = m.holdLockForProcess({ file: ${JSON.stringify(file)}, command: 'script with a call', log: () => {} });
    // Detached, so only killTree can end it: it is in no job object of this script.
    const call = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
    call.unref();
    got.setChild(call.pid);
    console.log('call ' + call.pid);
    ${tail}
  });`;
const firstLine = (child) =>
  new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => resolve(String(d).trim()));
    child.on('exit', () => reject(new Error('the child ended before it printed')));
  });
const waitGone = async (pid) => {
  for (let i = 0; i < 100 && safety.isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !safety.isPidAlive(pid);
};

test('a real process: when it ends with a call running, the call is stopped and only then is the lock released', async () => {
  for (const [label, tail] of [['process.exit', 'process.exit(5);'], ['a thrown error', `setTimeout(() => { throw new Error('boom'); }, 10);`]]) {
    const file = path.join(TMP, `real-stop-${label.replace(/\W/g, '-')}.lock`);
    const script = spawn(process.execPath, ['-e', holderWithCall(file, tail)], { stdio: ['ignore', 'pipe', 'ignore'] });
    const done = new Promise((resolve) => script.once('exit', resolve));
    const callPid = Number((await firstLine(script)).replace('call ', ''));
    await done;
    assert.equal(await waitGone(callPid), true, `${label}: the call was stopped`);
    assert.equal(existsSync(file), false, `${label}: lock released`);
  }
});

const QUIET_AGO = 7 * MIN;

test('a stale lock is replaced only by the run that holds the claim file', () => {
  const file = path.join(TMP, 'claimed.lock');
  const stale = { token: 'old', pid: 111, host: 'pc', startedAtMs: T0, touchedAtMs: T0, command: 'dead run', cwd: 'x' };
  writeFileSync(file, JSON.stringify(stale));
  // Another run is in the middle of taking it over: its claim file is there.
  writeFileSync(`${file}.claim`, 'someone-else');
  const waiting = safety.acquireLock({ file, command: 'second taker', pid: 222, host: 'pc', now: () => T0 + QUIET_AGO, isAlive: dead, budgetMs: 300 });
  assert.equal(waiting.ok, false, 'no takeover without the claim');
  assert.equal(safety.readLock(file).token, 'old', 'the lock was not touched');

  // A claim left by a run that died half way is cleared after 30 s, and then the takeover goes through.
  const longAgo = new Date(Date.now() - 5 * MIN);
  utimesSync(`${file}.claim`, longAgo, longAgo);
  const next = safety.acquireLock({ file, command: 'second taker', pid: 222, host: 'pc', now: () => T0 + QUIET_AGO, isAlive: dead });
  assert.equal(next.ok, true);
  assert.match(next.tookOver, /took over a stale deploy lock/);
  assert.equal(existsSync(`${file}.claim`), false);
});

test('a stale lock that another run replaced in the meantime is not overwritten', () => {
  const file = path.join(TMP, 'swapped.lock');
  writeFileSync(file, JSON.stringify({ token: 'old', pid: 111, host: 'pc', startedAtMs: T0, touchedAtMs: T0, command: 'dead run', cwd: 'x' }));
  const fresh = { token: 'fresh', pid: 999, host: 'pc', startedAtMs: T0 + QUIET_AGO, touchedAtMs: T0 + QUIET_AGO, command: 'the run that got there first', cwd: 'y' };
  // The pid check is the last thing before the verdict. Here another run wins the lock right then.
  const isAlive = (pid) => {
    if (pid === 111) writeFileSync(file, JSON.stringify(fresh));
    return pid === 999;
  };
  const late = safety.acquireLock({ file, command: 'the late one', pid: 222, host: 'pc', now: () => T0 + QUIET_AGO, isAlive });
  assert.equal(late.ok, false, 'it judged the old lock stale, but that is not the lock on disk any more');
  assert.match(late.message, /pid 999 on pc/);
  assert.deepEqual(safety.readLock(file), fresh);
  assert.equal(existsSync(`${file}.claim`), false, 'and its claim is gone');
});

test('many processes at once: exactly one gets a fresh lock, and exactly one takes over a stale one', async () => {
  const worker = (file, startAt) =>
    `import(${JSON.stringify(SAFETY_URL)}).then((m) => {
      while (Date.now() < ${startAt}) {}
      const got = m.acquireLock({ file: ${JSON.stringify(file)}, command: 'racer' });
      console.log(JSON.stringify({ ok: got.ok, token: got.token ?? null, tookOver: !!got.tookOver }));
    });`;
  const gonePid = spawnSync(process.execPath, ['-e', '']).pid;
  const WORKERS = 8;
  // A worker that comes late, or ends early, changes nothing: the winner's
  // lock is young, so it holds whether or not the winner still runs.
  const oneRound = async (round) => {
    const stale = round % 3 !== 0; // two rounds in three start from a stale lock
    const file = path.join(TMP, `race-${round}.lock`);
    const longAgo = Date.now() - 10 * MIN;
    if (stale) writeFileSync(file, JSON.stringify({ token: `old-${round}`, pid: gonePid, host: os.hostname(), startedAtMs: longAgo, touchedAtMs: longAgo, command: 'dead run', cwd: 'x' }));
    const startAt = Date.now() + 1500;
    const results = await Promise.all(
      Array.from({ length: WORKERS }, () =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ['-e', worker(file, startAt)], { stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          child.stdout.on('data', (d) => (out += d));
          child.stderr.on('data', (d) => (err += d));
          child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
        }),
      ),
    );
    for (const r of results) assert.equal(r.code, 0, `round ${round}: a worker crashed: ${r.err}`);
    const answers = results.map((r) => JSON.parse(r.out));
    const winners = answers.filter((a) => a.ok);
    assert.equal(winners.length, 1, `round ${round} (${stale ? 'stale' : 'fresh'}): ${winners.length} of ${WORKERS} got the lock`);
    assert.equal(winners[0].tookOver, stale, `round ${round}`);
    assert.equal(safety.readLock(file).token, winners[0].token, 'the file names the winner');
    assert.equal(existsSync(`${file}.claim`), false, 'no claim file is left behind');
  };
  // 12 rounds, three at a time.
  for (let wave = 0; wave < 4; wave++) await Promise.all([0, 1, 2].map((i) => oneRound(wave * 3 + i)));
});

// ---- 3. the gate -----------------------------------------------------------

function makeTree(name) {
  const dir = path.join(TMP, name);
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  put('src/a.ts', 'export const a = 1;');
  put('src/__tests__/a.test.ts', 'test a');
  put('lib/a.js', 'a');
  put('lib/a.js.map', 'map');
  put('lib/__tests__/a.test.js', 'test a');
  put('scripts/deploy-lib.mjs', 'lib');
  put('scripts/__tests__/deploy-lib.test.mjs', 'test');
  put('package.json', '{}');
  put('package-lock.json', '{}');
  put('tsconfig.json', '{}');
  put('.env', 'A=1');
  return { dir, put };
}

test('gateHash: it moves with source, lib, the tests and the deploy scripts. hashLib alone would miss the last two.', () => {
  const { dir, put } = makeTree('gate-hash');
  const base = safety.gateHash(dir);
  assert.equal(safety.gateHash(dir), base, 'stable');
  const libBase = hashLib(dir);

  const moves = (rel, text, why) => {
    const before = safety.gateHash(dir);
    put(rel, text);
    assert.notEqual(safety.gateHash(dir), before, why);
  };
  moves('src/a.ts', 'export const a = 2;', 'a source file');
  moves('src/b.ts', '', 'a new source file, even an empty one');
  moves('package.json', '{ "x": 1 }', 'package.json');
  moves('package-lock.json', '{ "lockfileVersion": 3 }', 'package-lock.json: other dependencies are another test run');
  moves('tsconfig.json', '{ "x": 1 }', 'tsconfig.json');
  moves('.env', 'A=2', '.env');
  moves('lib/a.js', 'a2', 'a built file');

  const libNow = hashLib(dir);
  assert.notEqual(libNow, libBase);
  moves('lib/__tests__/a.test.js', 'test a, changed', 'a built test');
  moves('scripts/deploy-lib.mjs', 'lib, changed', 'a deploy script');
  moves('scripts/__tests__/deploy-lib.test.mjs', 'test, changed', 'a deploy script test');
  assert.equal(hashLib(dir), libNow, 'hashLib does not see tests or scripts, which is why the stamp has its own hash');

  // What the run itself writes must not move it.
  const settled = safety.gateHash(dir);
  put('lib/a.js.map', 'another map');
  put(safety.GATE_FILE, '{}');
  put(safety.RESUME_FILE, '{}');
  put(safety.GATE_FILE_FAKE, '{}');
  put(safety.RESUME_FILE_FAKE, '{}');
  put('firebase-debug.log', 'log');
  assert.equal(safety.gateHash(dir), settled);
  assert.notEqual(safety.gateHash(dir, { nodeVersion: '0.0.1' }), settled, 'another Node version is another test run');
});

test('gateInputHash: everything but lib, so it can be taken before the build and compared after the tests', () => {
  const { dir, put } = makeTree('gate-input');
  const inputs = safety.gateInputHash(dir);
  put('lib/a.js', 'rebuilt');
  put('lib/new.js', 'new');
  assert.equal(safety.gateInputHash(dir), inputs, 'a build does not move it');
  for (const [rel, text] of [['src/a.ts', 'saved by someone'], ['scripts/deploy-lib.mjs', 'edited'], ['package-lock.json', '{ "v": 2 }'], ['package.json', '{ "v": 2 }'], ['.env', 'A=9']]) {
    const before = safety.gateInputHash(dir);
    put(rel, text);
    assert.notEqual(safety.gateInputHash(dir), before, rel);
  }
});

test('gateVerdict: missing, unreadable and stale stamps refuse. Only a match passes.', () => {
  assert.deepEqual([safety.gateVerdict(null, 'h').ok, safety.gateVerdict(null, 'h').why], [false, 'missing']);
  assert.deepEqual([safety.gateVerdict({ corrupt: true }, 'h').ok, safety.gateVerdict({ corrupt: true }, 'h').why], [false, 'unreadable']);
  const stale = safety.gateVerdict({ hash: 'old', passedAt: '2026-12-30T10:00:00.000Z' }, 'h');
  assert.deepEqual([stale.ok, stale.why], [false, 'stale']);
  assert.match(stale.message, /2026-12-30T10:00:00\.000Z is for other files/);
  assert.deepEqual(safety.gateVerdict({ hash: 'h', passedAt: 'then' }, 'h'), { ok: true, passedAt: 'then' });
});

test('checkGate on a folder: no stamp refuses, a fresh stamp passes, any edit after it refuses', () => {
  const { dir, put } = makeTree('gate-check');
  const stampFile = path.join(dir, safety.GATE_FILE);
  assert.equal(safety.checkGate(dir).why, 'missing');

  safety.writeGateStamp(stampFile, { hash: safety.gateHash(dir), seconds: 59, now: () => T0 });
  assert.deepEqual(safety.checkGate(dir), { ok: true, passedAt: '2026-12-30T12:00:00.000Z' });
  assert.equal(safety.readGateStamp(stampFile).seconds, 59);

  put('lib/__tests__/a.test.js', 'a test edited after the gate');
  assert.equal(safety.checkGate(dir).why, 'stale', 'a changed test is not what was run');
  put('lib/__tests__/a.test.js', 'test a');
  assert.equal(safety.checkGate(dir).ok, true, 'back to the tested files');

  put('src/a.ts', 'export const a = 3;');
  assert.equal(safety.checkGate(dir).why, 'stale', 'source newer than the tested build');

  writeFileSync(stampFile, '{ not json');
  assert.equal(safety.checkGate(dir).why, 'unreadable');
});

// ---- 4. the CLI version ----------------------------------------------------

test('cliVersionVerdict: 15.12.0 up to 15.27.0 is cleared, nothing else', () => {
  assert.equal(safety.parseCliVersion('15.12.0\n'), '15.12.0');
  assert.equal(safety.parseCliVersion('Update available 15.12.0 -> 15.30.1\n15.12.0'), '15.12.0');
  assert.equal(safety.parseCliVersion("'firebase' is not recognized"), null);
  // An update notice names two versions. Neither is the installed one unless it stands last.
  assert.equal(safety.parseCliVersion('Update available 15.12.0 -> 16.0.1'), '16.0.1');
  assert.equal(safety.cliVersionVerdict(safety.parseCliVersion('Update available 15.12.0 -> 16.0.1')).ok, false);
  assert.equal(safety.parseCliVersion('Update available 15.12.0 -> 16.0.1\n15.12.0\n'), '15.12.0');
  for (const v of ['15.12.0', '15.12.3', '15.26.9']) assert.equal(safety.cliVersionVerdict(v).ok, true, v);
  for (const v of ['15.27.0', '15.27.1', '16.0.0', '15.11.9', '14.9.0', null]) {
    const verdict = safety.cliVersionVerdict(v);
    assert.equal(verdict.ok, false, String(v));
    assert.match(verdict.message, /npm i -g firebase-tools@15\.12\.0/);
  }
  assert.match(safety.cliVersionVerdict('15.27.0').message, /skips the predeploy hook on filtered deploys/);
});

// ---- 5. reading what firebase printed --------------------------------------

// REAL: batch 8 of 8 of the full deploy of 2026-12-30 04:32 UTC, as the heavy
// wrapper logged it (firebase-tools 15.12.0, colour codes and all). Only the
// project id, the folder and the URL suffix were replaced with neutral ones.
const REAL_BATCH_8 = [
  "\u25b6 Batch 8/8: telegramWebhook, testWebhook, toggleCheckStatus, toggleHeartbeatDefer, toggleMaintenanceMode, toggleSystemNotification, twilioInboundSms, unfollowPublicMonitor, updateCheck, updateCheckRegions, updateDomainExpiry, updateEmailPerCheck, updateEmailPerFolder, updateLogNote, updateOrganizationBillingProfile, updateSmsPerCheck, updateTeamMemberRole, updateWebhookSettings, upsertSlaReport",
  "",
  "\u001b[1m\u001b[37m===\u001b[39m Deploying to 'example-project'...\u001b[22m",
  "",
  "\u001b[36m\u001b[1mi \u001b[22m\u001b[39m deploying \u001b[1mfunctions\u001b[22m",
  "Running command: node functions/scripts/predeploy.mjs",
  "predeploy: lib matches the build from the start of this run. Lint and build skipped.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[32m\u001b[1mfunctions:\u001b[22m\u001b[39m Finished running \u001b[1mpredeploy\u001b[22m script.",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m preparing codebase \u001b[1mdefault\u001b[22m for deployment",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1mcloudfunctions.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1mcloudbuild.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  artifactregistry:\u001b[22m\u001b[39m ensuring required API \u001b[1martifactregistry.googleapis.com\u001b[22m is enabled...",
  "\u001b[33m\u001b[1m! \u001b[22m\u001b[39m \u001b[1m\u001b[33mfunctions: \u001b[39m\u001b[22mpackage.json indicates an outdated version of firebase-functions. Please upgrade using \u001b[1mnpm install --save firebase-functions@latest\u001b[22m in your functions directory.",
  "\u001b[33m\u001b[1m! \u001b[22m\u001b[39m \u001b[1m\u001b[33mfunctions: \u001b[39m\u001b[22mPlease note that there will be breaking changes when you upgrade.",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m Loading and analyzing source code for codebase default to determine what to deploy",
  "Serving at port 8182",
  "",
  "{\"severity\":\"WARNING\",\"message\":\"No Clerk secret keys found. User management features will be limited.\"}",
  "",
  "{\"severity\":\"WARNING\",\"message\":\"Available env vars: []\"}",
  "",
  "\u001b[36m\u001b[1mi  extensions:\u001b[22m\u001b[39m ensuring required API \u001b[1mfirebaseextensions.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m preparing \u001b[1mfunctions\u001b[22m directory for uploading...",
  "\u001b[36m\u001b[1mi \u001b[22m\u001b[39m \u001b[36m\u001b[1mfunctions:\u001b[22m\u001b[39m packaged \u001b[1mC:\\repo\\functions\u001b[22m (1.09 MB) for uploading",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1mrun.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1meventarc.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1mpubsub.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1mstorage.googleapis.com\u001b[22m is enabled...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m generating the service identity for \u001b[1mpubsub.googleapis.com\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m generating the service identity for \u001b[1meventarc.googleapis.com\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m ensuring required API \u001b[1msecretmanager.googleapis.com\u001b[22m is enabled...",
  "\u001b[32m\u001b[1m+  functions:\u001b[22m\u001b[39m \u001b[1mfunctions\u001b[22m source uploaded successfully",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateCheck(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtoggleCheckStatus(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtoggleMaintenanceMode(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateCheckRegions(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateWebhookSettings(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtestWebhook(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtelegramWebhook(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateEmailPerCheck(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateEmailPerFolder(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateSmsPerCheck(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateLogNote(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateOrganizationBillingProfile(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateTeamMemberRole(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupsertSlaReport(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1munfollowPublicMonitor(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtoggleSystemNotification(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtoggleHeartbeatDefer(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mupdateDomainExpiry(us-central1)\u001b[22m...",
  "\u001b[36m\u001b[1mi  functions:\u001b[22m\u001b[39m updating Node.js 22 (2nd Gen) function \u001b[1mtwilioInboundSms(us-central1)\u001b[22m...",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateCheck(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[telegramWebhook(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateOrganizationBillingProfile(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateWebhookSettings(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[testWebhook(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[twilioInboundSms(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[toggleCheckStatus(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateSmsPerCheck(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateEmailPerCheck(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateDomainExpiry(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateEmailPerFolder(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[toggleMaintenanceMode(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[upsertSlaReport(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[unfollowPublicMonitor(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateTeamMemberRole(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateCheckRegions(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[updateLogNote(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[toggleSystemNotification(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[32mfunctions[toggleHeartbeatDefer(us-central1)]\u001b[39m\u001b[22m Successful update operation.",
  "\u001b[1mFunction URL\u001b[22m (telegramWebhook(us-central1)): https://telegramwebhook-abcdefghij-uc.a.run.app",
  "\u001b[1mFunction URL\u001b[22m (twilioInboundSms(us-central1)): https://twilioinboundsms-abcdefghij-uc.a.run.app",
  "",
  "\u001b[32m\u001b[1m+ \u001b[22m\u001b[39m \u001b[1m\u001b[4mDeploy complete!\u001b[24m\u001b[22m",
  "",
  "\u001b[1mProject Console:\u001b[22m https://console.firebase.google.com/project/example-project/overview",
  "  batch 8 took 110s",
].join('\n');
const REAL_BATCH_8_FNS = [
  'telegramWebhook', 'testWebhook', 'toggleCheckStatus', 'toggleHeartbeatDefer', 'toggleMaintenanceMode',
  'toggleSystemNotification', 'twilioInboundSms', 'unfollowPublicMonitor', 'updateCheck', 'updateCheckRegions',
  'updateDomainExpiry', 'updateEmailPerCheck', 'updateEmailPerFolder', 'updateLogNote',
  'updateOrganizationBillingProfile', 'updateSmsPerCheck', 'updateTeamMemberRole', 'updateWebhookSettings', 'upsertSlaReport',
];

// NOT REAL: no deploy in the logs ever failed or met the quota. These are put
// together from the strings in the firebase-tools 15.12.0 source:
// gcp/cloudfunctionsv2.js (the two warnings per 429), fabricator.js (the
// success line) and release/reporter.js (the error list and the quota advice).
const esc = (code, text) => `\u001b[${code}m${text}\u001b[39m`;
const okLine = (fn) => `${esc(32, '+ ')} \u001b[1m${esc(32, `functions[${fn}(us-central1)]`)}\u001b[22m Successful update operation.`;
const quotaWarning = (fn) =>
  [
    `${esc(33, '! ')} ${esc(33, 'functions: ')}Request to https://cloudfunctions.googleapis.com/v2/projects/example-project/locations/us-central1/functions/${fn}?updateMask=name had HTTP Error: 429, Quota exceeded for quota metric 'Write requests' and limit 'Write requests per minute per region' of service 'cloudfunctions.googleapis.com'`,
    `${esc(33, '! ')} ${esc(33, 'functions: ')}Got "Quota Exceeded" error while trying to update projects/example-project/locations/us-central1/functions/${fn}. Waiting to retry...`,
    `${esc(33, '! ')} ${esc(33, 'functions: ')} failed to update function projects/example-project/locations/us-central1/functions/${fn}`,
  ].join('\n');
const errorList = (fns, quota) =>
  [
    '',
    `Functions deploy had errors with the following functions:${fns.map((fn) => `\n\t${fn}(us-central1)`).join('')}`,
    ...(quota
      ? ['', 'Exceeded maximum retries while deploying functions. If you are deploying a large number of functions, please deploy your functions in batches by using the --only flag, and wait a few minutes before deploying again. Go to https://firebase.google.com/docs/cli/#partial_deploys to learn more.']
      : []),
    '',
    `${esc(31, 'Error:')} There was an error deploying functions`,
  ].join('\n');

test('parseDeployOutput: a real clean batch reads as 19 updated, nothing failed, no quota', () => {
  const parsed = safety.parseDeployOutput(REAL_BATCH_8, REAL_BATCH_8_FNS);
  assert.deepEqual(parsed.updated, REAL_BATCH_8_FNS);
  assert.deepEqual([parsed.failed, parsed.unknown, parsed.quota, parsed.quotaLines], [[], [], false, []]);
});

test('parseDeployOutput: a real batch that was cut off lists the rest as unknown', () => {
  const lines = REAL_BATCH_8.split('\n');
  const firstOk = lines.findIndex((l) => l.includes('Successful update operation'));
  const parsed = safety.parseDeployOutput(lines.slice(0, firstOk + 5).join('\n'), REAL_BATCH_8_FNS);
  assert.equal(parsed.updated.length, 5);
  assert.equal(parsed.unknown.length, 14);
  assert.deepEqual(parsed.failed, []);
  // A function that is not in this batch is never reported, whatever the text says.
  assert.deepEqual(safety.parseDeployOutput(REAL_BATCH_8, ['addCheck']).unknown, ['addCheck']);
});

test('parseDeployOutput: updated, failed and unknown out of a failed call', () => {
  const batch = ['fnA', 'fnB', 'fnC', 'fnD', 'fnE'];
  const out = [okLine('fnA'), okLine('fnB'), quotaWarning('fnC'), quotaWarning('fnD'), okLine('fnC'), errorList(['fnD'], true)].join('\n');
  const parsed = safety.parseDeployOutput(out, batch);
  assert.deepEqual(parsed.updated, ['fnA', 'fnB', 'fnC'], 'fnC went through after a retry');
  assert.deepEqual(parsed.failed, ['fnD']);
  assert.deepEqual(parsed.unknown, ['fnE'], 'no line at all: treat as not deployed');
  assert.equal(parsed.quota, true);
  assert.ok(parsed.quotaLines.some((l) => /Got "Quota Exceeded" error/.test(l)));
  assert.ok(parsed.quotaLines.some((l) => /Exceeded maximum retries/.test(l)));

  // A final error wins over an earlier success line for the same function.
  const late = safety.parseDeployOutput([okLine('fnA'), okLine('fnB'), errorList(['fnA'], false)].join('\n'), ['fnA', 'fnB']);
  assert.deepEqual([late.updated, late.failed], [['fnB'], ['fnA']]);
  const lateToo = safety.parseDeployOutput(`${okLine('fnA')}\nError: Failed to update function fnA in region us-central1`, ['fnA']);
  assert.deepEqual([lateToo.updated, lateToo.failed], [[], ['fnA']]);

  // A failure that is not about quota.
  const plain = safety.parseDeployOutput([okLine('fnA'), errorList(['fnB'], false)].join('\n'), batch);
  assert.deepEqual([plain.updated, plain.failed, plain.quota], [['fnA'], ['fnB'], false]);
  // "Skipped (No changes detected)" means the function already runs this code.
  const skipped = safety.parseDeployOutput('functions[fnA(us-central1)] Skipped (No changes detected)', ['fnA']);
  assert.deepEqual(skipped.updated, ['fnA']);
});

test('parseDeployOutput: every quota wording counts, and look-alikes do not', () => {
  const quota = (text) => safety.parseDeployOutput(text, []).quota;
  for (const text of [
    'Got "Quota Exceeded" error while trying to update projects/p/locations/us-central1/functions/x. Waiting to retry...',
    'HTTP Error: 429, Too Many Requests',
    'had HTTP Error: 429, Quota exceeded for quota metric',
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
    'status: 429',
    'Exceeded maximum retries while deploying functions.',
    "Quota exceeded for quota metric 'Write requests'",
    'Rate limit: quota for writes was exceeded',
  ]) {
    assert.equal(quota(text), true, text);
  }
  for (const text of [
    REAL_BATCH_8,
    'Serving at port 8429',
    'functions[get429Stats(us-central1)] Successful update operation.',
    'packaged C:\\repo\\functions (429 KB) for uploading',
    'https://fn-429abc-uc.a.run.app',
    'GOOGLE_CLOUD_QUOTA_PROJECT is not usable when uploading source for Cloud Functions.',
    "Your current project quotas don't allow for the current max instances setting of 100.",
  ]) {
    assert.equal(quota(text), false, text.slice(0, 80));
  }
});

// ---- 6. stopping, and what is left -----------------------------------------

function fakeRun(overrides) {
  const out = [];
  const say = (line) => out.push(String(line));
  const calls = [];
  let clock = 5_000_000;
  const promise = runBatches({
    batches: [['a', 'b'], ['c', 'd', 'e'], ['f']],
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    commands: safety.resumeCommands(['--base', 'abc1234', '--committed-only', '--yes']),
    log: say,
    warn: say,
    error: say,
    ...overrides,
    deploy: async (batch, i) => {
      calls.push(batch.join('+'));
      clock += 100_000;
      return overrides.deploy(batch, i);
    },
  });
  return { out, calls, promise };
}

test('runBatches: a 429 in batch 2 of 3 stops the run and says what is live, what failed and what was not started', async () => {
  const run = fakeRun({
    deploy: async (batch) => {
      if (batch[0] !== 'c') return { code: 0, output: batch.map(okLine).join('\n') };
      return { code: 2, output: [okLine('c'), quotaWarning('d'), quotaWarning('e'), okLine('e'), errorList(['d'], true)].join('\n') };
    },
  });
  const res = await run.promise;
  assert.deepEqual(run.calls, ['a+b', 'c+d+e'], 'batch 3 is never started');
  assert.deepEqual([res.status, res.finished, res.exitCode, res.stoppedAt], ['quota', 1, 2, 1]);
  assert.deepEqual(res.remaining, ['d', 'f']);

  const text = run.out.join('\n');
  assert.match(text, /Stopped at batch 2 of 3: Google's write quota was hit \(exit 2\)\. Not starting another batch\./);
  assert.match(text, /Quota lines from the CLI:\n {4}.*429/);
  assert.match(text, /What is live and what is not:/);
  assert.match(text, /Updated in this run, the new code is live:\n {4}batch 1 \(2\): a, b\n {4}batch 2 \(2\): c, e\n/);
  assert.match(text, /Failed, still on the old code:\n {4}batch 2 \(1\): d\n/);
  assert.match(text, /Not started:\n {4}batch 3 \(1\): f\n/);
  assert.doesNotMatch(text, /No result line/);
  assert.match(text, /Wait at least 2 minutes[\s\S]*use batches of 20 for the rest/);
  assert.match(text, /To finish the 2 function\(s\) that are not live, from the same build:\n {4}npm run deploy:changed -- --resume --chunk 20\n/);
  assert.match(text, /run the whole deploy again:\n {4}npm run deploy:changed -- --base abc1234 --committed-only --yes --chunk 20$/);
});

test('runBatches: a quota answer the CLI retried through still stops the run, with that batch counted as live', async () => {
  const run = fakeRun({
    deploy: async (batch) => ({
      code: 0,
      // The call came back clean, so all of c, d, e went out, although the line for d is missing here.
      output: batch[0] === 'c' ? [quotaWarning('d'), okLine('c'), okLine('e')].join('\n') : batch.map(okLine).join('\n'),
    }),
  });
  const res = await run.promise;
  assert.deepEqual(run.calls, ['a+b', 'c+d+e']);
  assert.deepEqual([res.status, res.finished, res.exitCode], ['quota', 2, 1]);
  assert.deepEqual(res.remaining, ['f']);
  const text = run.out.join('\n');
  assert.match(text, /the CLI retried and the batch went through/);
  assert.match(text, /batch 2 \(3\): c, d, e/);
  assert.match(text, /Not started:\n {4}batch 3 \(1\): f/);
  assert.match(text, /--resume --chunk 20/);
});

test('runBatches: a quota answer in the last batch that went through leaves nothing to resume', async () => {
  const run = fakeRun({
    deploy: async (batch) => ({ code: 0, output: batch[0] === 'f' ? [quotaWarning('f'), okLine('f')].join('\n') : batch.map(okLine).join('\n') }),
  });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.remaining], ['quota', 3, []]);
  assert.match(run.out.join('\n'), /Every function of this run is live\. Nothing is left to deploy\./);
});

test('runBatches: a failure that is not quota lists the same three groups, without the quota advice', async () => {
  const run = fakeRun({
    deploy: async (batch) => (batch[0] === 'c' ? { code: 1, output: [okLine('c'), errorList(['e'], false)].join('\n') } : { code: 0, output: batch.map(okLine).join('\n') }),
  });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['failed', 1, 1]);
  assert.deepEqual(res.remaining, ['d', 'e', 'f']);
  const text = run.out.join('\n');
  assert.match(text, /Stopped at batch 2 of 3: Batch 2 failed \(exit 1\)\./);
  assert.match(text, /Failed, still on the old code:\n {4}batch 2 \(1\): e/);
  assert.match(text, /No result line, treat as not deployed:\n {4}batch 2 \(1\): d/);
  assert.doesNotMatch(text, /Wait at least 2 minutes/);
});

test('runBatches: Ctrl+C in a batch leaves out of the resume list what that call had already deployed', async () => {
  const stop = new AbortController();
  const run = fakeRun({
    signal: stop.signal,
    deploy: async (batch) => {
      if (batch[0] !== 'c') return { code: 0, output: batch.map(okLine).join('\n') };
      stop.abort();
      return { code: 130, output: [okLine('c'), okLine('e')].join('\n') }; // cut short: d has no line
    },
  });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['interrupted', 1, 130]);
  assert.deepEqual(run.calls, ['a+b', 'c+d+e']);
  assert.deepEqual(res.remaining, ['d', 'f'], 'c and e are live, d and the batch that never started are not');
});

test('runBatches: a missing or stale gate stamp refuses the batch before its call', async () => {
  for (const verdict of [safety.gateVerdict(null, 'h'), safety.gateVerdict({ hash: 'old', passedAt: 'then' }, 'h'), safety.gateVerdict({ corrupt: true }, 'h')]) {
    assert.equal(verdict.ok, false);
    const run = fakeRun({
      deploy: async (batch) => ({ code: 0, output: batch.map(okLine).join('\n') }),
      // Batch 1 is fine. Then a file changes, and the stamp no longer fits.
      beforeBatch: (i) => (i === 0 ? null : `${verdict.message} Untested code is not deployed.`),
    });
    const res = await run.promise;
    assert.deepEqual(run.calls, ['a+b'], 'no call is made for batch 2');
    assert.deepEqual([res.status, res.finished, res.exitCode], ['refused', 1, 1]);
    assert.deepEqual(res.remaining, ['c', 'd', 'e', 'f']);
    const text = run.out.join('\n');
    assert.match(text, /Stopped at batch 2 of 3: .*Untested code is not deployed\./);
    assert.match(text, /Updated in this run, the new code is live:\n {4}batch 1 \(2\): a, b\n/);
    assert.match(text, /Not started:\n {4}batch 2 \(3\): c, d, e\n {4}batch 3 \(1\): f/);
  }
  // Refused at the very first batch: nothing is live.
  const first = fakeRun({ deploy: async () => 0, beforeBatch: () => 'There is no gate stamp.' });
  const res = await first.promise;
  assert.deepEqual([first.calls, res.status, res.finished], [[], 'refused', 0]);
  assert.match(first.out.join('\n'), /Updated in this run: nothing\./);
});

test('resume: commands, the file, and when a resume is refused', () => {
  assert.deepEqual(safety.resumeCommands(['--all', '--yes', '--chunk', '53']), {
    resumeCommand: 'npm run deploy:changed -- --resume --chunk 20',
    rerunCommand: 'npm run deploy:changed -- --all --yes --chunk 20',
  });
  assert.equal(safety.resumeCommands(['--chunk=40', '--base', 'abc']).rerunCommand, 'npm run deploy:changed -- --base abc --chunk 20');
  assert.equal(safety.resumeCommands([]).rerunCommand, 'npm run deploy:changed -- --chunk 20');

  const file = path.join(TMP, 'resume.json');
  assert.equal(safety.readResume(file), null);
  assert.match(safety.resumeVerdict(null, { allFns: [], libHash: null }).message, /no stopped run to resume/);

  const first = safety.nextResume({ old: null, deployed: ['a', 'b', 'c', 'e'], own: ['d', 'f'], builtHash: 'H1', command: '--all --yes', reason: 'quota', now: () => T0 });
  safety.saveResume(file, first.body);
  const resume = safety.readResume(file);
  assert.deepEqual([resume.remaining, resume.libHash, resume.reason, resume.stoppedAt], [['d', 'f'], 'H1', 'quota', '2026-12-30T12:00:00.000Z']);

  const all = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.deepEqual(safety.resumeVerdict(resume, { allFns: all, libHash: 'H1' }), { ok: true, targets: ['d', 'f'] });
  assert.equal(safety.resumeVerdict(resume, { allFns: all, libHash: null }).ok, true, 'a dry run has no build to compare');
  const changed = safety.resumeVerdict(resume, { allFns: all, libHash: 'H2' });
  assert.equal(changed.ok, false);
  assert.match(changed.message, /The code changed since the run that stopped[\s\S]*--all --yes/);
  assert.match(safety.resumeVerdict(resume, { allFns: ['a', 'd'], libHash: 'H1' }).message, /no longer exports \(f\)/);

  safety.clearResume(file);
  safety.clearResume(file); // twice is fine
  assert.equal(existsSync(file), false);
});

test('nextResume: a function leaves the list only when this run deployed it', () => {
  const old = { stoppedAt: 'then', reason: 'quota', libHash: 'H1', command: '--all --yes', remaining: ['a', 'c', 'd', 'e'] };
  const next = (over) => safety.nextResume({ old, deployed: [], own: [], builtHash: 'H1', command: '--base x', reason: 'done', now: () => T0, ...over });

  // A clean run that deployed two of the four: the other two stay, under the old run's name.
  const partial = next({ deployed: ['d', 'e', 'zzz'] });
  assert.deepEqual(partial.body, { ...old, remaining: ['a', 'c'] });
  assert.deepEqual([partial.carried, partial.sameBuild], [['a', 'c'], true]);
  // The same from another build: still kept, still tied to the old build, and the caller is told.
  const other = next({ deployed: ['d', 'e'], builtHash: 'H2' });
  assert.deepEqual([other.body.remaining, other.body.libHash, other.sameBuild], [['a', 'c'], 'H1', false]);
  // A clean run that deployed none of them takes nothing off.
  assert.deepEqual(next({ deployed: ['x', 'y'] }).body.remaining, ['a', 'c', 'd', 'e']);
  // Only when every one of them was deployed is the list gone.
  assert.equal(next({ deployed: ['a', 'c', 'd', 'e'] }).body, null);
  assert.equal(safety.nextResume({ old: null, deployed: ['a'], own: [], builtHash: 'H', command: '', reason: 'done' }).body, null);

  // A run that stops itself: what it owes, plus what was already owed and it did not deploy.
  const stopped = next({ deployed: ['d'], own: ['x', 'e'], builtHash: 'H2', reason: 'quota' });
  assert.deepEqual(stopped.body, { stoppedAt: '2026-12-30T12:00:00.000Z', reason: 'quota', libHash: 'H2', command: '--base x', remaining: ['x', 'e', 'a', 'c'] });
});

// ---- 7. timing -------------------------------------------------------------

test('resumeInputs: what a run may take off the resume list, and what it adds', () => {
  const targets = ['a', 'b', 'c', 'd'];
  assert.deepEqual(safety.resumeInputs({ status: 'done', targets, remaining: [] }), { deployed: targets, own: [] });
  assert.deepEqual(safety.resumeInputs({ status: 'quota', targets, remaining: ['c', 'd'] }), { deployed: ['a', 'b'], own: ['c', 'd'] });
  assert.deepEqual(safety.resumeInputs({ status: 'failed', targets, remaining: ['b', 'c', 'd'] }), { deployed: ['a'], own: ['b', 'c', 'd'] });
  // After a split nobody knows which build runs where. Nothing counts as deployed, so an older list keeps every entry.
  const split = safety.resumeInputs({ status: 'split', targets, remaining: ['c', 'd'] });
  assert.deepEqual(split, { deployed: [], own: [] });
  const old = { remaining: ['a', 'x'], libHash: 'h-old', command: '--all', stoppedAt: 'T' };
  const next = safety.nextResume({ old, ...split, builtHash: 'h-new', command: '--all', reason: 'split', now: () => T0 });
  assert.deepEqual(next.body.remaining, ['a', 'x'], 'function a was in the split run, and stays on the list');
});

test('exitCodeFor: 0 only when everything is live', () => {
  const code = (status, leftovers = 0) => safety.exitCodeFor({ status, leftovers });
  assert.equal(code('done'), 0);
  assert.equal(code('done', 2), 3, 'a clean run next to an older list that still has functions on it');
  assert.equal(code('failed', 3), 3);
  assert.equal(code('refused', 3), 3);
  assert.equal(code('failed', 0), 3, 'a failed call is never a 0');
  assert.equal(code('quota', 4), 4);
  assert.equal(code('quota', 0), 4, 'the CLI retried through the quota and everything is live: still not a 0');
  assert.equal(code('split', 0), 1);
  assert.equal(code('split', 5), 1);
  assert.equal(code('interrupted', 2), 130);
  assert.deepEqual([safety.EXIT_OK, safety.EXIT_SPLIT, safety.EXIT_NOT_ALL_LIVE, safety.EXIT_QUOTA, safety.EXIT_INTERRUPTED], [0, 1, 3, 4, 130]);
});

test('timingLines: total, gate and every batch', () => {
  const ran = safety.timingLines({
    totalSec: 367,
    gate: { mode: 'ran', lintSec: 6, buildSec: 8, testsSec: 45 },
    batches: [{ count: 53, sec: 101, waitSec: 0, status: 'ok' }, { count: 53, sec: 12, waitSec: 0, status: 'ok' }, { count: 53, sec: 150, waitSec: 78, status: 'quota' }],
    planned: 3,
  });
  assert.match(ran, /^\nTiming\n {2}total: {4}367s\n {2}gate: {5}59s \(lint 6s, build 8s, tests 45s\)\n/);
  assert.match(ran, /batches: {2}263s in 3 call\(s\), plus 78s of waiting between them/);
  assert.match(ran, /batch 1: 53 functions, 101s \(model 156s\)\n/);
  assert.match(ran, /batch 3: 53 functions, 150s \(model 156s\), waited 78s first, quota$/);

  const reused = safety.timingLines({ totalSec: 110, gate: { mode: 'reused', passedAt: 'T' }, batches: [{ count: 4, sec: 90 }], planned: 2 });
  assert.match(reused, /gate: {5}0s \(stamp from T matches these files, tests not run again\)/);
  assert.match(reused, /1 batch\(es\) not started/);
  assert.match(safety.timingLines({ totalSec: 1, gate: { mode: 'no-tests', lintSec: 1, buildSec: 2 }, batches: [], planned: 0 }), /tests SKIPPED/);
});
