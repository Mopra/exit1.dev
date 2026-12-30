/**
 * deploy-safety.mjs: the guards around a deploy run.
 *
 *   1. pacing      two batches never put their write bursts in the same 60 s
 *   2. the lock    one deploy at a time on this machine
 *   3. the gate    lint, build and tests ran for exactly these files
 *   4. the CLI     only a firebase-tools version that was looked at
 *   5. the output  what a failed call did deploy, and whether Google said "quota"
 *   6. resume      finish the functions a stopped run left behind
 *   7. timing      what the run spent where
 *
 * Nothing here deploys or builds. The decisions are plain functions that get
 * the clock, the pid check and the file contents handed in, so the tests run
 * them with fakes. The few functions that touch a file take its path.
 *
 * This file imports nothing from deploy-lib.mjs: that one imports this one.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- 1. pacing -------------------------------------------------------------

// Google allows 60 function writes (deploy or delete) per 60 s per region. It
// cannot be raised. One function is one write.
export const WRITE_LIMIT = 60;
// A firebase call sends most of its writes in one burst, 70 to 92 s after it
// starts (measured over 8 calls). Two calls that start at least 90 s apart
// (the 60 s window, the 22 s spread, some margin) cannot share a window.
export const BURST_SPACING_SEC = 90;
// What one firebase call costs: 92 s plus 1.2 s per function. Measured on
// 2026-12-30: 9 functions took 99 s and 106 s, 20 functions about 96 s (the
// average of 32 older batches), 53 functions took 148, 157 and 164 s. The
// model gives 103 s for 9, 116 s for 20 and 156 s for 53. The model before
// this one (85 s plus 0.5 s) was fitted on batches of 20 only. It gave 112 s
// for 53, so a healthy call of 157 s got a false quota warning.
export const CALL_FIXED_SEC = 92;
export const CALL_PER_FUNCTION_SEC = 1.2;
// A call this much slower than the model has most likely waited on a 429.
// All six measured calls above stay under the model plus this margin.
export const SLOW_CALL_MARGIN_SEC = 40;

/**
 * How long to wait before the next batch may start, in ms.
 *   started    the batches of this run so far: [{ atMs, count }]
 *   nextCount  functions in the batch about to start
 * Rule: the batches that started inside the last `spacingMs`, plus the next
 * one, may hold at most `limit` writes together. Otherwise wait until enough
 * of them are `spacingMs` old. A batch of 53 takes about 156 s, so two of them
 * in a row need no wait. A batch that came back fast does.
 */
export function waitBeforeBatchMs({
  started,
  nextCount,
  nowMs,
  limit = WRITE_LIMIT,
  spacingMs = BURST_SPACING_SEC * 1000,
}) {
  const recent = started.filter((b) => b.atMs + spacingMs > nowMs).sort((a, b) => a.atMs - b.atMs);
  let total = recent.reduce((sum, b) => sum + b.count, 0) + nextCount;
  let wait = 0;
  for (const b of recent) {
    if (total <= limit) break;
    wait = b.atMs + spacingMs - nowMs;
    total -= b.count;
  }
  return Math.max(0, wait);
}

/** Seconds one firebase call should take for `count` functions. */
export const expectedCallSec = (count) => Math.round(CALL_FIXED_SEC + CALL_PER_FUNCTION_SEC * count);

/** A warning when a call took far longer than the model, else null. */
export function slowCallNote(count, tookSec) {
  const expected = expectedCallSec(count);
  if (tookSec <= expected + SLOW_CALL_MARGIN_SEC) return null;
  return (
    `  Warning: ${tookSec}s is long for ${count} functions (about ${expected}s expected). ` +
    'The CLI retries after a quota answer, which looks like this. Count the UpdateFunction starts per 60 s ' +
    'in the audit log, and use --chunk 20 if this keeps happening.'
  );
}

// ---- 2. the lock -----------------------------------------------------------

// The stamp and the resume list belong to one checkout. They sit in functions/
// and end in ".local": functions/.gitignore ignores "*.local" and firebase.json
// keeps "*.local" out of the upload. A run with --fake-firebase uses its own
// two files, so a real run never trusts what a fake run left.
export const GATE_FILE = '.deploy-gate.local';
export const RESUME_FILE = '.deploy-resume.local';
export const GATE_FILE_FAKE = '.deploy-gate-fake.local';
export const RESUME_FILE_FAKE = '.deploy-resume-fake.local';

// A running script touches its lock every HEARTBEAT_MS. A lock nobody touched
// for LOCK_STALE_MS is stale even when its pids look alive: by then they
// belong to other programs.
export const LOCK_STALE_MS = 45 * 60 * 1000;
export const HEARTBEAT_MS = 20 * 1000;
// THE RULE AFTER A HARD KILL. A script that was killed leaves no word about
// its firebase call, and the pids in the lock do not settle it: on Windows the
// recorded pid is the cmd.exe wrapper, which dies with the script while the
// firebase process under it lives on. So a lock whose pids are gone may only
// be taken over after it has been quiet for this long. A call of 53 takes
// about 156 s by the model and the slowest measured call of 53 took 164 s:
// 6 minutes is more than twice that. A call that keeps retrying after 429
// answers can run longer than this. Nothing here covers that.
export const LOCK_QUIET_MS = 6 * 60 * 1000;
// How long acquireLock keeps trying when other runs reach for the lock too.
const ACQUIRE_BUDGET_MS = 10 * 1000;
// A lock file that cannot be read yet may be half written by its owner.
const LOCK_WRITE_GRACE_MS = 10 * 1000;
// A claim file older than this was left by a run that died while taking over.
const CLAIM_STALE_MS = 30 * 1000;
// What Windows answers when two processes reach for the same file at once.
const BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

/** The default project id out of the text of .firebaserc, or null. */
export function projectIdFrom(firebasercText) {
  try {
    const id = JSON.parse(firebasercText)?.projects?.default;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Where the lock for a Firebase project lives. Google counts writes per
 * project, so the lock is per project and per user of this machine, not per
 * checkout: two clones and two sessions find the same file.
 */
export function lockPathFor(projectId, home = os.homedir()) {
  return path.join(home, '.exit1-deploy', `lock-${String(projectId).replace(/[^\w.-]/g, '_')}.json`);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Is a process with this pid running on this machine? */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // it exists, it just is not ours
  }
}

/** Stop a process and everything it started. On Windows that needs taskkill /T. */
export function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

/** The lock file as an object, null when there is none, { corrupt, mtimeMs } when it does not parse. */
export function readLock(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (BUSY.has(err.code)) return { corrupt: true, mtimeMs: Date.now() }; // another run is writing it right now
    throw err;
  }
  try {
    const lock = JSON.parse(text);
    if (lock && typeof lock === 'object' && typeof lock.token === 'string') return lock;
  } catch {
    // falls through
  }
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    // gone in the meantime
  }
  return { corrupt: true, mtimeMs };
}

const agoText = (ms) => {
  const min = Math.round(ms / 60000);
  return min < 1 ? 'under a minute ago' : `${min} min ago`;
};

/**
 * Is this lock free, held or stale? Pure: the clock and the pid check come in.
 *
 * Held: the script that took it runs, or the call it recorded (childPid)
 * runs, or both are gone but the lock was touched less than `quietMs` ago.
 * That last case is a script that was killed: its firebase call may still be
 * writing to Google, and no pid in the lock can prove otherwise.
 * Stale: both pids are gone and the lock has been quiet for `quietMs`, or
 * nobody touched it for `staleMs` whatever the pids say. A lock from another
 * machine is only ever stale by `staleMs`.
 *
 * Returns { state: 'free' | 'held' | 'stale', why, childAlive, waitMs }.
 * `waitMs` is set when waiting is all that is needed.
 */
export function lockVerdict(lock, { nowMs, isAlive, host, staleMs = LOCK_STALE_MS, quietMs = LOCK_QUIET_MS }) {
  if (!lock) return { state: 'free', why: 'no lock file' };
  if (lock.corrupt) {
    if (nowMs - lock.mtimeMs < LOCK_WRITE_GRACE_MS) return { state: 'held', why: 'the lock file is being written' };
    return { state: 'stale', why: 'the lock file cannot be read' };
  }
  const lastSeen = Number(lock.touchedAtMs ?? lock.startedAtMs);
  if (!Number.isFinite(lastSeen)) return { state: 'stale', why: 'the lock has no start time' };
  const quiet = nowMs - lastSeen;
  if (quiet > staleMs) {
    return { state: 'stale', why: `no sign of life for ${Math.round(quiet / 60000)} min (limit ${Math.round(staleMs / 60000)})` };
  }
  if (lock.host !== host) return { state: 'held', why: `held on another machine (${lock.host}), so its pid cannot be checked` };
  if (isAlive(lock.pid)) return { state: 'held', why: `pid ${lock.pid} is running` };
  if (Number.isInteger(lock.childPid) && isAlive(lock.childPid)) {
    return {
      state: 'held',
      childAlive: true,
      why: `the script (pid ${lock.pid}) is gone, but the call it started (pid ${lock.childPid}) is still running and may still write to Google`,
    };
  }
  if (quiet < quietMs) {
    return {
      state: 'held',
      waitMs: quietMs - quiet,
      why: `the script (pid ${lock.pid}) is gone without releasing the lock, so a firebase call it started may still be writing to Google`,
    };
  }
  return { state: 'stale', why: `pid ${lock.pid} is not running and the lock has been quiet for ${Math.round(quiet / 60000)} min` };
}

/** One line that says who holds the lock. */
export function describeLock(lock, nowMs) {
  if (!lock || lock.corrupt) return 'an unreadable lock file';
  const started = Number.isFinite(lock.startedAtMs)
    ? `${new Date(lock.startedAtMs).toISOString()} (${agoText(nowMs - lock.startedAtMs)})`
    : 'an unknown time';
  const child = Number.isInteger(lock.childPid) ? `, firebase call pid ${lock.childPid}` : '';
  return `pid ${lock.pid} on ${lock.host}${child}, started ${started}, command "${lock.command}", in ${lock.cwd}`;
}

/** The message for the run that did not get the lock. */
export function lockRefusal(lock, file, nowMs, verdict = null) {
  const lines = [
    'Another deploy of this Firebase project holds the lock on this machine. Two at once overrun Google\'s limit of 60 function writes per 60 s.',
    `  Held by: ${describeLock(lock, nowMs)}`,
  ];
  if (verdict?.waitMs) {
    lines.push(
      `  That script is gone and did not release the lock (killed, or its window was closed). A firebase call it started may still be writing.`,
      `  Wait ${Math.ceil(verdict.waitMs / 1000)} s more: a lock like this may be taken over after ${LOCK_QUIET_MS / 60000} quiet minutes, and it was last touched ${Math.round((nowMs - Number(lock.touchedAtMs ?? lock.startedAtMs)) / 1000)} s ago.`,
    );
  } else if (verdict?.childAlive) {
    lines.push(
      `  That script is gone, but the call it started (pid ${lock.childPid}) still runs. Wait for it to end.`,
      `  To stop it, check first what that pid is (tasklist /FI "PID eq ${lock.childPid}"), then: taskkill /PID ${lock.childPid} /T /F`,
    );
  } else {
    lines.push('  Wait for it to end, then run this again.');
  }
  lines.push(
    '  Nothing was built or deployed.',
    `  Lock file: ${file} (if you are sure no deploy and no firebase call runs, delete that file by hand)`,
  );
  if (lock && !lock.corrupt) lines.push(`  Its contents: ${JSON.stringify(lock)}`);
  return lines.join('\n');
}

const removeFile = (file) => {
  try {
    unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
};

/** Create the claim file. Exactly one process can. A claim left by a dead run is cleared for the next try. */
function tryClaim(claim, token) {
  try {
    writeFileSync(claim, token, { flag: 'wx' });
    return true;
  } catch (err) {
    if (!BUSY.has(err.code)) throw err;
  }
  try {
    if (Date.now() - statSync(claim).mtimeMs > CLAIM_STALE_MS) removeFile(claim);
  } catch {
    // gone already, or busy: the next try sees
  }
  return false;
}

/**
 * Take the lock. Returns { ok: true, token, tookOver } or { ok: false, holder, message }.
 * `tookOver` is a note to print when a stale lock was replaced, else null.
 * A new lock is created with the "fail if it exists" flag. A stale lock is
 * replaced only by the one process that could create the claim file next to
 * it, and only if the lock is still the one it judged. So of any number of
 * runs that start together, exactly one gets it.
 */
export function acquireLock({
  file,
  command,
  cwd = process.cwd(),
  pid = process.pid,
  host = os.hostname(),
  now = Date.now,
  isAlive = isPidAlive,
  staleMs = LOCK_STALE_MS,
  quietMs = LOCK_QUIET_MS,
  budgetMs = ACQUIRE_BUDGET_MS,
}) {
  mkdirSync(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const claim = `${file}.claim`;
  const body = (nowMs) =>
    `${JSON.stringify({ token, pid, host, childPid: null, startedAtMs: nowMs, touchedAtMs: nowMs, startedAt: new Date(nowMs).toISOString(), command, cwd }, null, 2)}\n`;
  const refuse = (lock, nowMs, verdict) => ({ ok: false, holder: lock, message: lockRefusal(lock, file, nowMs, verdict) });

  // A time budget, not a number of tries: on a busy machine a try can be slow.
  const giveUpAt = Date.now() + budgetMs;
  for (let attempt = 0; attempt === 0 || Date.now() < giveUpAt; attempt++) {
    const nowMs = now();
    try {
      writeFileSync(file, body(nowMs), { flag: 'wx' });
      return { ok: true, token, tookOver: null };
    } catch (err) {
      if (!BUSY.has(err.code)) throw err;
    }
    const lock = readLock(file);
    if (!lock) continue; // it was released between the two lines above
    const verdict = lockVerdict(lock, { nowMs, isAlive, host, staleMs, quietMs });
    if (verdict.state === 'held') return refuse(lock, nowMs, verdict);

    // Stale. Only the holder of the claim may replace it.
    if (!tryClaim(claim, token)) {
      sleepSync(25);
      continue;
    }
    const tmp = `${file}.${token}.tmp`;
    try {
      const again = readLock(file);
      const same = again && (again.corrupt ? lock.corrupt : again.token === lock.token);
      if (!same) continue; // another run replaced or released it first: judge again
      writeFileSync(tmp, body(nowMs));
      renameSync(tmp, file); // one step: no moment without a lock file
    } catch (err) {
      if (!BUSY.has(err.code)) throw err;
      sleepSync(25);
      continue;
    } finally {
      try {
        removeFile(tmp);
        removeFile(claim);
      } catch {
        // busy: a claim that stays is cleared after 30 s
      }
    }
    if (readLock(file)?.token === token) {
      return {
        ok: true,
        token,
        tookOver:
          `Note: took over a stale deploy lock (${verdict.why}). It was held by ${describeLock(lock, nowMs)}.\n` +
          '  Nobody released that lock, so that run did not end cleanly. Check what it left: firebase functions:list',
      };
    }
  }
  const lock = readLock(file);
  return refuse(lock, now(), null);
}

/**
 * Write new values into the lock, if it is still ours. Returns false when it
 * is not: another run took it over.
 */
export function updateLock({ file, token, patch = {}, now = Date.now }) {
  const lock = readLock(file);
  if (!lock || lock.token !== token) return false;
  writeFileSync(file, `${JSON.stringify({ ...lock, ...patch, touchedAtMs: now() }, null, 2)}\n`);
  return true;
}

/** Is the lock still ours? If so, mark it as alive. Called before every batch. */
export const touchLock = ({ file, token, now = Date.now }) => updateLock({ file, token, now });

/** Remove the lock, but only when it is ours. Never throws. */
export function releaseLock({ file, token }) {
  try {
    if (readLock(file)?.token === token) removeFile(file);
  } catch {
    // A lock we cannot remove goes stale when this process ends.
  }
}

/**
 * Take the lock for the life of this process.
 *
 * What it does:
 * - It touches the lock every HEARTBEAT_MS for as long as this process runs.
 * - While a firebase call runs, the caller records the pid it started with
 *   setChild(pid) and clears it with setChild(null).
 * - When this process ends in a way that still runs code (a normal end,
 *   process.exit, a thrown error, the second Ctrl+C, SIGTERM, SIGHUP,
 *   SIGBREAK), a call that still runs is stopped first, with everything under
 *   it (taskkill /T on Windows), and only then is the file removed. If the
 *   call cannot be stopped, the lock stays and names its pid.
 *
 * What it cannot do: a hard kill (Task Manager, taskkill /F, a wrapper that
 * ends the process) and usually a closed console window run no code. The
 * file stays. On Windows the recorded pid is the cmd.exe wrapper, which dies
 * with the script, and the firebase process under it lives on unrecorded. So
 * after such an end no pid says whether a call still writes. The next run is
 * held off by time alone: LOCK_QUIET_MS after the last touch (see there for
 * what that does and does not cover).
 *
 * Returns the acquireLock answer plus { release, setChild, touch }.
 */
export function holdLockForProcess({
  proc = process,
  log = console.log,
  kill = killTree,
  isAlive = isPidAlive,
  pause = sleepSync,
  heartbeatMs = HEARTBEAT_MS,
  ...options
}) {
  const got = acquireLock({ isAlive, ...options });
  if (!got.ok) return got;
  if (got.tookOver) log(got.tookOver);
  const mine = { file: options.file, token: got.token };
  let childPid = null;
  let released = false;

  const touch = () => {
    try {
      return updateLock({ ...mine, patch: { childPid } });
    } catch {
      return true; // the file was busy for a moment: the next beat tells
    }
  };
  const beat = setInterval(touch, heartbeatMs);
  beat.unref?.();

  const setChild = (pid) => {
    childPid = pid ?? null;
    return touch();
  };
  const release = () => {
    if (released) return true;
    if (childPid !== null && isAlive(childPid)) {
      log(`  Stopping the firebase call (pid ${childPid}) before the deploy lock is released.`);
      kill(childPid);
      for (let i = 0; i < 50 && isAlive(childPid); i++) pause(100);
      if (isAlive(childPid)) {
        log(`  The firebase call (pid ${childPid}) is still running. The deploy lock stays until it ends.`);
        return false;
      }
    }
    clearInterval(beat);
    releaseLock(mine);
    released = true;
    return true;
  };
  proc.once('exit', release);
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    proc.once(signal, () => {
      const freed = release();
      log(`\n✖ Stopped by ${signal}. ${freed ? 'The deploy lock is released.' : 'The deploy lock is kept.'}`);
      proc.exit(143);
    });
  }
  return { ...got, release, setChild, touch: () => touchLock(mine) };
}

// ---- 3. the gate -----------------------------------------------------------

/** Every file under `dir`, node_modules left out. An absent folder is an empty list. */
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...listFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** The files the gate reads, without lib: source, deploy scripts, package files, settings, .env. */
function gateInputFiles(functionsDir) {
  const files = [...listFiles(path.join(functionsDir, 'src')), ...listFiles(path.join(functionsDir, 'scripts'))];
  for (const entry of existsSync(functionsDir) ? readdirSync(functionsDir, { withFileTypes: true }) : []) {
    if (!entry.isFile()) continue;
    const n = entry.name;
    const counts =
      n === 'package.json' || n === 'package-lock.json' || /^tsconfig.*\.json$/.test(n) ||
      /^\.eslintrc/.test(n) || /^eslint\.config\./.test(n) || n.startsWith('.env');
    if (counts) files.push(path.join(functionsDir, n));
  }
  return files;
}

function hashFiles(functionsDir, files, nodeVersion) {
  const rel = (f) => path.relative(functionsDir, f).split(path.sep).join('/');
  const hash = createHash('sha256');
  hash.update(`node ${nodeVersion}\0`);
  for (const f of files.sort((a, b) => (rel(a) < rel(b) ? -1 : rel(a) > rel(b) ? 1 : 0))) {
    hash.update(rel(f));
    hash.update('\0');
    hash.update(readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * One hash over what goes INTO the gate: everything gateHash covers except
 * lib. Taken before lint and build and again after the tests. If it moved,
 * some file was saved while the gate ran, and lib may not match src.
 */
export function gateInputHash(functionsDir, { nodeVersion = process.versions.node } = {}) {
  return hashFiles(functionsDir, gateInputFiles(functionsDir), nodeVersion);
}

/**
 * One hash over everything the gate looked at: the source, the built lib
 * with its tests, the deploy scripts with their tests, the package files, the
 * compiler and lint settings, the .env files and the Node version. hashLib
 * covers only what is uploaded and leaves the tests out, so a changed test or
 * deploy script would not move it. This one moves.
 *
 * Its limits: it is a hash and nothing more. A stamp copied from another
 * checkout with the same bytes passes, so does one written by hand, and a
 * stamp has no age limit. node_modules is not hashed, only package-lock.json.
 */
export function gateHash(functionsDir, { nodeVersion = process.versions.node } = {}) {
  const lib = listFiles(path.join(functionsDir, 'lib')).filter((f) => f.endsWith('.js'));
  return hashFiles(functionsDir, [...gateInputFiles(functionsDir), ...lib], nodeVersion);
}

/** The stamp the gate left, null when there is none, { corrupt: true } when it does not parse. */
export function readGateStamp(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const stamp = JSON.parse(text);
    if (stamp && typeof stamp.hash === 'string') return stamp;
  } catch {
    // falls through
  }
  return { corrupt: true };
}

/** Write the stamp. Only ever called after lint, build and tests all came back clean. */
export function writeGateStamp(file, { hash, seconds, now = Date.now }) {
  writeFileSync(file, `${JSON.stringify({ hash, passedAt: new Date(now()).toISOString(), seconds }, null, 2)}\n`);
}

/**
 * May these files be deployed? Pure: the stamp and the hash of the tree come in.
 * Returns { ok: true, passedAt } or { ok: false, why: 'missing' | 'unreadable' | 'stale', message }.
 */
export function gateVerdict(stamp, hash) {
  if (!stamp) {
    return { ok: false, why: 'missing', message: 'There is no gate stamp: lint, build and tests have not run for these files.' };
  }
  if (stamp.corrupt) {
    return { ok: false, why: 'unreadable', message: 'The gate stamp cannot be read, so it proves nothing.' };
  }
  if (stamp.hash !== hash) {
    return {
      ok: false,
      why: 'stale',
      message: `The gate stamp from ${stamp.passedAt ?? 'an unknown time'} is for other files: source, lib, tests or scripts changed since the tests ran.`,
    };
  }
  return { ok: true, passedAt: stamp.passedAt };
}

/** gateVerdict for a functions folder as it is on disk right now. */
export const checkGate = (functionsDir, stampFile = path.join(functionsDir, GATE_FILE)) =>
  gateVerdict(readGateStamp(stampFile), gateHash(functionsDir));

/**
 * Which program do the deploy calls go to? Pure.
 * EXIT1_FIREBASE_BIN only counts together with --fake-firebase. Alone it is
 * ignored with a warning, so a variable left in a shell cannot turn a real
 * deploy into a pretend one.
 * Returns { command, fake, warning, error }.
 */
export function firebaseCommand({ fakeFlag, envBin }) {
  if (fakeFlag) {
    if (!envBin) return { command: null, fake: true, warning: null, error: '--fake-firebase needs EXIT1_FIREBASE_BIN to name the fake program. It is for the tests of this script.' };
    return { command: envBin, fake: true, warning: null, error: null };
  }
  return {
    command: 'firebase',
    fake: false,
    error: null,
    warning: envBin ? 'Warning: EXIT1_FIREBASE_BIN is set but IGNORED. It only counts together with --fake-firebase. This run uses the real firebase.' : null,
  };
}

// ---- 4. the CLI version ----------------------------------------------------

// firebase-tools is a global install and pinned nowhere. From 15.27.0 the CLI
// skips the predeploy hook on a deploy with --only functions:name, and this
// script has only been read against 15.12.0. To clear a newer version: read
// its release notes for changes to deploy, retries and hooks, then raise `below`.
export const FIREBASE_TOOLS_CLEARED = { from: '15.12.0', below: '15.27.0' };

/** "15.12.0" out of what `firebase --version` printed, or null. */
export function parseCliVersion(text) {
  // The last one: an update notice above it names other versions.
  const all = [...String(text ?? '').matchAll(/(?:^|\s)(\d+\.\d+\.\d+)(?=\s|$)/g)];
  return all.length ? all[all.length - 1][1] : null;
}

const compareVersions = (a, b) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};

/** May this firebase-tools version deploy? Returns { ok, message }. */
export function cliVersionVerdict(version, cleared = FIREBASE_TOOLS_CLEARED) {
  const range = `${cleared.from} up to, not including, ${cleared.below}`;
  const fix = `  Install a cleared one (npm i -g firebase-tools@${cleared.from}), or clear this one in FIREBASE_TOOLS_CLEARED in scripts/deploy-safety.mjs after reading its release notes.`;
  if (!version) {
    return { ok: false, message: `Cannot read the firebase-tools version ("firebase --version" gave no version). Cleared: ${range}.\n${fix}` };
  }
  if (compareVersions(version, cleared.from) < 0 || compareVersions(version, cleared.below) >= 0) {
    return {
      ok: false,
      message:
        `firebase-tools ${version} has not been cleared for this script. Cleared: ${range}.\n` +
        `  From 15.27.0 the CLI skips the predeploy hook on filtered deploys, and retry behaviour may differ.\n${fix}`,
    };
  }
  return { ok: true, message: `firebase-tools ${version} (cleared)` };
}

// ---- 5. the output of a firebase call --------------------------------------

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

// What firebase-tools 15.12.0 prints on a 429 (gcp/cloudfunctionsv2.js,
// deploy/functions/release/reporter.js), and what Google's APIs put in the
// error text. A bare "429" is not enough: it also shows up in sizes and ids.
const QUOTA_PATTERNS = [
  /quota exceeded/i,
  /exceeded maximum retries while deploying functions/i,
  /RESOURCE_EXHAUSTED/,
  /\bquota\b[^\n]{0,80}\bexceeded\b/i,
  /\bexceeded\b[^\n]{0,80}\bquota\b/i,
  /too many requests/i,
  /\b(?:HTTP Error|status(?: code)?|code|error)\b[:=\s]{1,3}429\b/i,
];

/**
 * Read what one `firebase deploy` call printed. Pure.
 *   updated  functions of `batch` the CLI reported as done (or as unchanged)
 *   failed   functions it reported as failed
 *   unknown  functions with no result line: treat them as not deployed
 *   quota    true when Google answered with its write limit at any point
 * Names are matched without regard to case. A final error wins over an
 * earlier success line, and a success after a retry wins over the retry note.
 */
export function parseDeployOutput(text, batch) {
  const clean = String(text ?? '').replace(ANSI, '');
  const byLower = new Map(batch.map((fn) => [fn.toLowerCase(), fn]));
  const known = (name) => byLower.get(String(name).toLowerCase());
  const succeeded = new Set();
  const retried = new Set();
  const errored = new Set();

  for (const m of clean.matchAll(/functions\[([\w-]+)\([\w-]+\)\]\s+(?:Successful (?:create|update) operation|Skipped \(No changes detected\))/g)) {
    if (known(m[1])) succeeded.add(known(m[1]));
  }
  for (const m of clean.matchAll(/failed to (?:create|update) function\s+\S*\/functions\/([\w-]+)/gi)) {
    if (known(m[1])) retried.add(known(m[1]));
  }
  for (const m of clean.matchAll(/Failed to (?:create|update) function ([\w-]+) in region/g)) {
    if (known(m[1])) errored.add(known(m[1]));
  }
  // "Functions deploy had errors with the following functions:" and then one
  // tab, name(region), per line.
  const lines = clean.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/Functions deploy had errors with the following functions:/.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const m = /^\s+([\w-]+)\([\w-]+\)\s*$/.exec(lines[j]);
      if (!m) break;
      if (known(m[1])) errored.add(known(m[1]));
    }
  }

  const failed = batch.filter((fn) => errored.has(fn) || (retried.has(fn) && !succeeded.has(fn)));
  const failedSet = new Set(failed);
  const updated = batch.filter((fn) => succeeded.has(fn) && !failedSet.has(fn));
  const updatedSet = new Set(updated);
  const unknown = batch.filter((fn) => !failedSet.has(fn) && !updatedSet.has(fn));
  const quotaLines = lines.filter((line) => QUOTA_PATTERNS.some((re) => re.test(line))).map((line) => line.trim());
  return { updated, failed, unknown, quota: quotaLines.length > 0, quotaLines };
}

/** The functions a stopped run still owes: failed, no result line, and never started. */
export function remainingAfterStop(batches, index, parsed) {
  const updated = new Set(parsed.updated);
  return [...batches[index].filter((fn) => !updated.has(fn)), ...batches.slice(index + 1).flat()];
}

const namesLine = (label, names) => `    ${label} (${names.length}): ${names.join(', ')}`;

/**
 * "What is live and what is not" after a run stopped in batch `index`. Pure.
 *   parsed          parseDeployOutput of that batch
 *   started         false when batch `index` was refused before its call began
 *   reason          one line: why it stopped
 *   quota           add the quota advice
 *   resumeCommand   finishes exactly the functions that are not live
 *   rerunCommand    the whole run again, for when the code changed since
 */
export function stopReport({ batches, index, parsed, reason, started = true, quota = false, resumeCommand, rerunCommand }) {
  const n = index + 1;
  const lines = ['', `✖ Stopped at batch ${n} of ${batches.length}: ${reason}`, '  What is live and what is not:'];

  const live = batches.slice(0, index).map((b, i) => namesLine(`batch ${i + 1}`, b));
  if (parsed.updated.length) live.push(namesLine(`batch ${n}`, parsed.updated));
  lines.push(live.length ? `  Updated in this run, the new code is live:\n${live.join('\n')}` : '  Updated in this run: nothing.');

  if (parsed.failed.length) lines.push(`  Failed, still on the old code:\n${namesLine(`batch ${n}`, parsed.failed)}`);
  if (parsed.unknown.length) {
    lines.push(`  No result line, treat as not deployed:\n${namesLine(`batch ${n}`, parsed.unknown)}`);
  }
  const firstIdle = started ? index + 1 : index;
  const later = batches.slice(firstIdle).map((b, i) => namesLine(`batch ${firstIdle + 1 + i}`, b));
  if (later.length) lines.push(`  Not started:\n${later.join('\n')}`);

  const remaining = remainingAfterStop(batches, index, parsed);
  if (remaining.length === 0) {
    lines.push('  Every function of this run is live. Nothing is left to deploy.');
    if (quota) lines.push('  The limit was reached all the same. Use --chunk 20 for the next deploy.');
    return lines.join('\n');
  }
  if (quota) {
    lines.push('  Google allows 60 function writes per 60 s per region. Wait at least 2 minutes so the window is empty,');
    lines.push('  and use batches of 20 for the rest.');
  }
  lines.push(`  To finish the ${remaining.length} function(s) that are not live, from the same build:`);
  lines.push(`    ${resumeCommand}`);
  lines.push('  If the code changed in the meantime that command refuses. Then run the whole deploy again:');
  lines.push(`    ${rerunCommand}`);
  return lines.join('\n');
}

// ---- 6. resume -------------------------------------------------------------

const withChunk20 = (args) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--chunk') i++;
    else if (!args[i].startsWith('--chunk=')) out.push(args[i]);
  }
  return [...out, '--chunk', '20'];
};

/** The two commands a stopped run prints. `argv` is what the run was started with. */
export function resumeCommands(argv) {
  const rest = argv.filter((a) => a !== '--resume');
  return {
    resumeCommand: 'npm run deploy:changed -- --resume --chunk 20',
    rerunCommand: `npm run deploy:changed -- ${withChunk20(rest).join(' ')}`,
  };
}

/** The resume file as an object, or null when there is none or it does not parse. */
export function readResume(file) {
  try {
    const body = JSON.parse(readFileSync(file, 'utf8'));
    if (body && Array.isArray(body.remaining) && typeof body.libHash === 'string') return body;
  } catch {
    // no file, or not ours
  }
  return null;
}

/**
 * What the resume list holds after a run. Pure.
 *   old        the list before this run (readResume), or null
 *   deployed   functions this run deployed with success
 *   own        functions this run was meant to deploy and did not
 *   builtHash  hashLib of the build this run sent out
 *   command    the arguments this run was started with
 * A function leaves the list only when this run really deployed it. The list
 * is gone only when it is empty.
 * Returns { body, carried, sameBuild }: `body` is what to write (null: remove
 * the file), `carried` are the older entries that are still open.
 */
export function nextResume({ old, deployed, own, builtHash, command, reason, now = Date.now }) {
  const done = new Set(deployed);
  const carried = old ? old.remaining.filter((fn) => !done.has(fn)) : [];
  const sameBuild = !old || old.libHash === builtHash;
  if (own.length) {
    const remaining = [...new Set([...own, ...carried])];
    return { body: { stoppedAt: new Date(now()).toISOString(), reason, libHash: builtHash, command, remaining }, carried, sameBuild };
  }
  if (carried.length) return { body: { ...old, remaining: carried }, carried, sameBuild };
  return { body: null, carried, sameBuild };
}

/**
 * What a finished run did, for nextResume. Pure.
 *   status     what runBatches returned
 *   targets    every function the run was meant to deploy
 *   remaining  the ones runBatches reports as not live
 * After a split nobody knows which build runs where: nothing counts as
 * deployed, so nothing leaves the list, and the run owes the whole deploy
 * again instead of a resume.
 */
export function resumeInputs({ status, targets, remaining }) {
  if (status === 'split') return { deployed: [], own: [] };
  const notLive = new Set(remaining);
  return { deployed: targets.filter((fn) => !notLive.has(fn)), own: status === 'done' ? [] : [...remaining] };
}

// Exit codes of a run that got as far as its batches. Before that, every
// refusal (bad arguments, lock held, failing lint, build or tests, CLI
// version) exits 1, or with the code of the step that failed.
export const EXIT_OK = 0; // everything this run selected is live, and no older run left anything behind
export const EXIT_SPLIT = 1; // lib changed under the run: deploy everything again
export const EXIT_NOT_ALL_LIVE = 3; // functions are still on old code: they are on the resume list
export const EXIT_QUOTA = 4; // Google answered with its write quota, whether or not everything went through
export const EXIT_INTERRUPTED = 130; // Ctrl+C

/** The exit code for a run. Pure. `leftovers` is the length of the resume list after the run. */
export function exitCodeFor({ status, leftovers }) {
  if (status === 'interrupted') return EXIT_INTERRUPTED;
  if (status === 'split') return EXIT_SPLIT;
  if (status === 'quota') return EXIT_QUOTA;
  if (status !== 'done' || leftovers > 0) return EXIT_NOT_ALL_LIVE;
  return EXIT_OK;
}

/** Write a resume list as nextResume gave it. */
export function saveResume(file, body) {
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

/** Remove the resume file. One known path, nothing else. */
export const clearResume = (file) => removeFile(file);

/**
 * May a resume go ahead? Pure.
 *   resume      readResume(...)
 *   allFns      every function index.ts exports today
 *   libHash     hashLib of the build on disk, or null to leave that check out
 * Returns { ok: true, targets } or { ok: false, message }.
 */
export function resumeVerdict(resume, { allFns, libHash }) {
  if (!resume) return { ok: false, message: 'There is no stopped run to resume. Run the deploy without --resume.' };
  if (resume.remaining.length === 0) return { ok: false, message: 'The stopped run left nothing behind. Run the deploy without --resume.' };
  const all = new Set(allFns);
  const gone = resume.remaining.filter((fn) => !all.has(fn));
  if (gone.length) {
    return { ok: false, message: `The stopped run names functions that index.ts no longer exports (${gone.join(', ')}). Run the whole deploy again without --resume.` };
  }
  if (libHash !== null && libHash !== resume.libHash) {
    return {
      ok: false,
      message:
        'The code changed since the run that stopped, so the functions it did update run another build than these would get.\n' +
        `  Run the whole deploy again without --resume. The stopped run was: ${resume.command || '(no arguments)'}`,
    };
  }
  return { ok: true, targets: [...resume.remaining].sort() };
}

// ---- 7. timing -------------------------------------------------------------

/**
 * The timing block at the end of every run. Pure.
 *   gate     { mode: 'ran' | 'reused' | 'no-tests', lintSec, buildSec, testsSec, passedAt }
 *   batches  [{ count, sec, waitSec, status }] for the batches that started
 */
export function timingLines({ totalSec, gate, batches, planned }) {
  const lines = ['', 'Timing'];
  lines.push(`  total:    ${totalSec}s`);
  if (gate.mode === 'reused') {
    lines.push(`  gate:     0s (stamp from ${gate.passedAt} matches these files, tests not run again)`);
  } else {
    const sum = (gate.lintSec ?? 0) + (gate.buildSec ?? 0) + (gate.testsSec ?? 0);
    const tests = gate.mode === 'no-tests' ? 'tests SKIPPED' : `tests ${gate.testsSec}s`;
    lines.push(`  gate:     ${sum}s (lint ${gate.lintSec}s, build ${gate.buildSec}s, ${tests})`);
  }
  const callSec = batches.reduce((s, b) => s + b.sec, 0);
  const waitSec = batches.reduce((s, b) => s + (b.waitSec ?? 0), 0);
  lines.push(`  batches:  ${callSec}s in ${batches.length} call(s)${waitSec ? `, plus ${waitSec}s of waiting between them` : ''}`);
  batches.forEach((b, i) => {
    const wait = b.waitSec ? `, waited ${b.waitSec}s first` : '';
    const status = b.status && b.status !== 'ok' ? `, ${b.status}` : '';
    lines.push(`    batch ${i + 1}: ${b.count} functions, ${b.sec}s (model ${expectedCallSec(b.count)}s)${wait}${status}`);
  });
  if (planned > batches.length) lines.push(`    ${planned - batches.length} batch(es) not started`);
  return lines.join('\n');
}
