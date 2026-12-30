#!/usr/bin/env node
/**
 * deploy-changed.mjs: selective, quota-safe Firebase Functions deploy.
 *
 * Why this exists: this codebase deploys about 160 Gen2 functions. A plain
 * `firebase deploy --only functions` issues one WRITE call per function and
 * blows past Gen2's hard quota of 60 deploy/delete calls per 60s per region
 * (not increasable). This script deploys only the functions your changes
 * affect, in batches of 53 (one function is one write, so 53 leaves a margin
 * of 7). Batches run one after the other, and a batch never starts less than
 * 90 s after the one before it when the two together would pass 60 writes.
 * THE WAY BACK to the old batches of 20: `--chunk 20` for one run, or set
 * CHUNK_DEFAULT to CHUNK_SAFE in deploy-lib.mjs for every run.
 *
 * Rule for all of it: when in doubt, deploy more, never less.
 *
 * How it picks functions: it reads src/index.ts to learn which functions exist
 * and which source file each comes from, then walks the import graph in reverse
 * so a change to a shared module redeploys every function that imports it,
 * directly or through others. The graph is read from the built lib/, so an
 * import that is only used for types does not count. `--graph source` reads the
 * source text instead, which counts every import.
 *
 * What it reads as changed: staged, unstaged and untracked files, plus the
 * commits from --base to HEAD when --base is given. --base must be an ancestor
 * of HEAD. A rename counts as a delete plus an add. Any git error stops the run.
 *
 * Every function is deployed when:
 *   - functions/package.json, package-lock.json, tsconfig.json, firebase.json or
 *     a functions/.env* file changed (git cannot see an ignored .env file: the
 *     plan prints a note when one exists);
 *   - src/index.ts changed its exports or its code (comments do not count). It
 *     is compared with HEAD, or with --base when that is given;
 *   - a changed file is loaded on every cold start: anything index requires
 *     outside a lazy(() => ...) call, and everything those files reach;
 *   - a changed path under src/ is gone from disk (deleted or renamed away);
 *   - a require() or import() with a computed target exists in lib or source.
 * Without --all or --yes such a run stops with a message, before lint and
 * build wherever it can already tell.
 *
 * It aborts when src/index.ts has an export it does not understand. It reads
 * `export { a, b } from './x'` and `lazy(...)`, nothing else.
 *
 * What a real run does, in order:
 *   1. check the firebase-tools version. Only a cleared version may deploy
 *      (FIREBASE_TOOLS_CLEARED in deploy-safety.mjs).
 *   2. take the deploy lock. It is one file per Firebase project, in the
 *      user's home folder (~/.exit1-deploy/lock-<project id>.json, the id is
 *      the default project in .firebaserc), so every checkout and every
 *      session of this user on this machine sees the same one. A second run
 *      stops and says who holds it. The script touches the lock every 20 s,
 *      and while a firebase call runs the pid it started is in the lock too.
 *      What the lock does:
 *      - A run that ends by itself, by an error, by the second Ctrl+C or by
 *        SIGTERM stops a firebase call that still runs (on Windows the whole
 *        process tree, taskkill /T) and only then removes the lock.
 *      - A run that was killed hard (Task Manager, taskkill /F, a wrapper
 *        that ends the process, usually also a closed console window) runs
 *        no code. Its lock stays, and its firebase call may live on: on
 *        Windows the pid in the lock is the cmd.exe wrapper, which dies with
 *        the script, while the firebase process under it does not. So pids
 *        cannot tell, and the next run waits by the clock: such a lock is
 *        taken over, with a note, only after 6 quiet minutes. Until then
 *        the next run refuses and says how long to wait.
 *      What it does not do: it does not see a deploy from another machine
 *      or another Windows user, it does not see a plain `firebase deploy`
 *      typed by hand, and the 6 minutes do not cover a call that keeps
 *      retrying after quota answers for longer than that.
 *      A lock nobody touched for 45 minutes is stale whatever its pids say.
 *   3. the gate, once per run: lint, delete lib/, build, run the test suite,
 *      then write a stamp (functions/.deploy-gate.local) with a hash of what
 *      was tested: src, lib with its tests, scripts, package files. The
 *      inputs are hashed before lint and again after the tests: if a file was
 *      saved in between, no stamp is written and the run stops. When a stamp
 *      for exactly these files is already there and lib is not older than
 *      src, the gate is not repeated. `--gate` runs the gate alone, ahead of
 *      a deploy, under the same lock.
 *   4. before every batch: the stamp must still match the files on disk, and
 *      the lock must still be ours. If not, the batch is not started. The
 *      predeploy hook (predeploy.mjs) still gets the hash of lib and skips
 *      lint and build when it matches.
 *   5. deploy batch after batch, checking the hash of lib after each one.
 *   6. stop when a call fails or Google answers with its write quota (429,
 *      "Quota Exceeded", RESOURCE_EXHAUSTED). The run then lists what is live,
 *      what failed and what was not started, and writes those names to
 *      functions/.deploy-resume.local. `--resume` deploys exactly them. A
 *      function leaves that list only when a run really deployed it. A run
 *      that ends clean but leaves entries behind says so in its last lines.
 *   7. print the summary line and the timing: total, gate, every batch.
 * Ctrl+C stops it: it waits for the running step, then lists the batches that
 * finished and the functions that were not deployed. A second Ctrl+C leaves at
 * once.
 *
 * There is no way to deploy without the gate except --skip-tests, which says
 * so loudly at the start and at the end of the run.
 *
 * Exit codes:
 *     0  everything this run selected is live, and no older run left
 *        functions behind on the resume list
 *     1  nothing was deployed (bad arguments, lock held, lint, build or tests
 *        failed, files changed during the gate, CLI version not cleared), or
 *        lib changed under the run and the fleet is split
 *     3  not everything is live: a call failed or a batch was refused, or the
 *        run itself was clean but an older stopped run still has functions
 *        on the resume list. The last lines name them and the command.
 *     4  Google answered with its write quota. Also when the CLI retried
 *        through it and everything is live: the next deploy should use
 *        --chunk 20.
 *   130  Ctrl+C
 *
 * Usage (run from functions/):
 *   npm run deploy:changed                 # deploy fns affected by uncommitted changes
 *   npm run deploy:changed -- --base <sha>    # ...and by the commits from <sha> to HEAD
 *   npm run deploy:changed -- --base <sha> --committed-only
 *                                          # ...by commits since <sha> ONLY, ignoring the dirty
 *                                          # tree. Use when another session has uncommitted edits
 *                                          # in the same checkout that must not ship.
 *   npm run deploy:changed -- --all        # batched full deploy (quota-safe replacement for `deploy`)
 *   npm run deploy:changed -- --dry-run    # print the plan. Deploys nothing, builds nothing,
 *                                          # never touches lib/.
 *   npm run deploy:changed -- --yes        # allow an unexpected full deploy (otherwise it aborts)
 *   npm run deploy:changed -- --chunk 20   # batch size, 1 to 53. Default 53. 20 is the old,
 *                                          # proven size: use it after any quota trouble.
 *   npm run deploy:changed -- --delay 15   # extra seconds to wait between batches. Default 0.
 *   npm run deploy:changed -- --gate       # lint, build and tests only, and stamp the result.
 *                                          # Deploys nothing. The next deploy of the same files
 *                                          # does not run them again.
 *   npm run deploy:changed -- --resume --chunk 20
 *                                          # finish what a stopped run left behind, from the
 *                                          # same build. Refuses when the code changed since.
 *                                          # Without --chunk a resume uses batches of 20.
 *   EXIT1_FIREBASE_BIN=<fake> ... -- --fake-firebase
 *                                          # tests of this script only: the calls go to a fake
 *                                          # program. Nothing is deployed and the run says so
 *                                          # in its last line. The variable without the flag is
 *                                          # ignored with a warning. A fake run keeps its own
 *                                          # stamp and resume files, which a real run never reads.
 *   npm run deploy:changed -- --graph source   # count every import in the source text
 *   npm run deploy:changed -- --skip-tests     # emergencies only: deploy without running the tests
 *   npm run deploy:changed -- --per-batch-predeploy   # lint and build again in every batch
 *                                                     # (the tests still run once, up front)
 *   npm run deploy:changed -- --dry-run --pretend-changed functions/src/types.ts
 *                                          # what would a change to this file deploy?
 *
 * Old behaviour, if the new one misbehaves:
 *   --chunk 20                                             batches as before 2026-12-30
 *   --chunk 10 --delay 15 --graph source --per-batch-predeploy    the oldest, slowest way
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  CHUNK_SAFE,
  HASH_ENV,
  SKIP_TESTS_ENV,
  TESTS_RAN_ENV,
  buildLibGraph,
  buildSourceGraph,
  exportSignature,
  hashLib,
  indexCode,
  interruptReport,
  isFullDeployTrigger,
  libFreshness,
  listChangedPaths,
  loadTypescript,
  missingSource,
  parseArgs,
  parseIndexExports,
  resolveSourceImport,
  runBatches,
  runGit,
  selectTargets,
  toBatches,
} from './deploy-lib.mjs';
import {
  GATE_FILE,
  GATE_FILE_FAKE,
  RESUME_FILE,
  RESUME_FILE_FAKE,
  checkGate,
  clearResume,
  cliVersionVerdict,
  exitCodeFor,
  firebaseCommand,
  gateHash,
  gateInputHash,
  holdLockForProcess,
  lockPathFor,
  nextResume,
  parseCliVersion,
  projectIdFrom,
  readResume,
  resumeCommands,
  resumeInputs,
  resumeVerdict,
  saveResume,
  timingLines,
  writeGateStamp,
} from './deploy-safety.mjs';

const ARGV = process.argv.slice(2);
const STARTED = Date.now();
const elapsedSec = () => Math.round((Date.now() - STARTED) / 1000);

const fail = (msg, code = 1) => {
  console.error(`✖ ${msg}`);
  process.exit(code);
};

// ---- args ----------------------------------------------------------------
let OPT;
try {
  OPT = parseArgs(ARGV);
} catch (err) {
  fail(`${err.message} Nothing was deployed.`);
}

// Which program the deploy calls go to. The tests of this script use a fake,
// and only --fake-firebase together with EXIT1_FIREBASE_BIN gets one.
const CLI = firebaseCommand({ fakeFlag: OPT.fakeFirebase, envBin: process.env.EXIT1_FIREBASE_BIN });
if (CLI.error) fail(`${CLI.error} Nothing was deployed.`);
if (CLI.warning) console.warn(`\n${CLI.warning}\n`);
const FIREBASE = CLI.command;
const FAKE = CLI.fake;
const fakeLine = () => `!!! FAKE RUN (--fake-firebase): NOTHING WAS DEPLOYED. Every call went to "${FIREBASE}", not to firebase. !!!`;
if (FAKE) console.warn(`\n${fakeLine()}\n`);

// ---- Ctrl+C --------------------------------------------------------------
// The console sends Ctrl+C to the child process as well, so the running step
// ends on its own. This script waits for it and then says where things stand.
const interrupt = new AbortController();
let child = null; // the running npm or firebase process
let lock = null; // the deploy lock, once taken
let deploying = false;
let batches = [];
const progress = { finished: 0, running: null };

process.on('SIGINT', () => {
  const second = interrupt.signal.aborted;
  interrupt.abort();
  if (!deploying) {
    if (child && !second) {
      console.error('\nCtrl+C: waiting for the running step to end. Press Ctrl+C again to leave at once.');
      return;
    }
    console.error('\n✖ Interrupted. Nothing was deployed.');
    process.exit(130);
  }
  if (!second) {
    console.error('\nCtrl+C: no further batch will start. Waiting for the running one to end. Press Ctrl+C again to leave at once.');
    return;
  }
  console.error(interruptReport(batches, progress.finished, progress.running));
  // Leaving ends the lock, and the lock is not released over a live call: the
  // exit handler of the lock stops the firebase call first.
  process.exit(130);
});

const CAPTURE_MAX = 8 * 1024 * 1024;

/**
 * Run a shell command in functions/. Resolves to its exit code. The output
 * goes straight to the terminal. With `capture` it is also kept, and the
 * promise resolves to { code, output }: a firebase call is read afterwards
 * for what it deployed and for quota answers.
 */
function run(command, env = process.env, { capture = false } = {}) {
  return new Promise((resolve) => {
    const proc = spawn(command, { cwd: FUNCTIONS_DIR, stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit', shell: true, env });
    child = proc;
    // A firebase call writes to Google. Its pid goes into the lock, so a run
    // that dies leaves a lock that holds for as long as the call lives.
    if (capture && proc.pid) lock?.setChild(proc.pid);
    let output = '';
    const keep = (stream, target) =>
      stream?.on('data', (chunk) => {
        target.write(chunk);
        if (output.length < CAPTURE_MAX) output += chunk.toString('utf8');
      });
    keep(proc.stdout, process.stdout);
    keep(proc.stderr, process.stderr);
    const done = (code) => {
      if (child === proc) child = null;
      resolve(capture ? { code, output } : code);
    };
    // The moment the call is gone its pid is taken out of the lock: a pid that
    // stays could later belong to another program.
    if (capture) proc.once('exit', () => lock?.setChild(null));
    proc.on('error', (err) => {
      console.error(`  could not start "${command}": ${err.message}`);
      if (capture) lock?.setChild(null);
      done(1);
    });
    // 'close' comes after the output streams have ended, so nothing is lost.
    // A helper process that outlives the command can hold a stream open, so
    // 3 s after 'exit' the answer is given anyway.
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      done(code ?? (signal ? 130 : 1));
    };
    proc.on('close', finish);
    proc.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 3000).unref());
  });
}

// ---- paths ---------------------------------------------------------------
let REPO_ROOT;
try {
  REPO_ROOT = path.resolve(runGit(process.cwd(), ['rev-parse', '--show-toplevel']).trim());
} catch (err) {
  fail(`${err.message}\n  Run this inside the repo. Nothing was deployed.`);
}
const FUNCTIONS_DIR = path.join(REPO_ROOT, 'functions');
const SRC_DIR = path.join(FUNCTIONS_DIR, 'src');
const LIB_DIR = path.join(FUNCTIONS_DIR, 'lib');
const INDEX_TS = path.join(SRC_DIR, 'index.ts');

// A fake run keeps its own stamp and resume list. A real run never reads them.
const GATE_PATH = path.join(FUNCTIONS_DIR, FAKE ? GATE_FILE_FAKE : GATE_FILE);
const RESUME_PATH = path.join(FUNCTIONS_DIR, FAKE ? RESUME_FILE_FAKE : RESUME_FILE);

const norm = (p) => p.split(path.sep).join('/');
const rel = (f) => norm(path.relative(REPO_ROOT, f));

// ---- the lock, the CLI version and the gate -------------------------------
/**
 * One deploy per Firebase project at a time, whatever checkout it starts from.
 * Released when this process ends, after any running firebase call is stopped.
 */
function takeLock() {
  let projectId = null;
  try {
    projectId = projectIdFrom(readFileSync(path.join(REPO_ROOT, '.firebaserc'), 'utf8'));
  } catch {
    // no .firebaserc
  }
  if (!projectId) fail('Cannot read the default project id from .firebaserc, so there is no telling which deploy lock to take. Nothing was deployed.');
  // The lock is for the default project, also when `firebase use` points elsewhere. This repo has one project.
  const file = lockPathFor(projectId);
  let got;
  try {
    got = holdLockForProcess({ file, command: `deploy-changed ${ARGV.join(' ')}`.trim(), cwd: FUNCTIONS_DIR });
  } catch (err) {
    fail(`Cannot write the deploy lock ${file} (${err.code ?? err.message}). Without it two deploys could run at once. Nothing was deployed.`);
  }
  if (!got.ok) fail(got.message);
  lock = got;
}

function checkCli() {
  const out = spawnSync(`${FIREBASE} --version`, { cwd: FUNCTIONS_DIR, shell: true, encoding: 'utf8' });
  const verdict = cliVersionVerdict(parseCliVersion(out.stdout));
  if (!verdict.ok) fail(`${verdict.message}\n  Nothing was deployed.`);
  console.log(`CLI:         ${verdict.message}`);
}

async function step(label, command) {
  const t0 = Date.now();
  console.log(`\n▶ ${label}: ${command}`);
  const code = await run(command);
  if (interrupt.signal.aborted) fail(`Interrupted during ${label.toLowerCase()}. Nothing was deployed.`, 130);
  if (code !== 0) fail(`${label} failed (exit ${code}). Nothing was deployed.`, code);
  const sec = Math.round((Date.now() - t0) / 1000);
  console.log(`  ${label} took ${sec}s`);
  return sec;
}

const gateTiming = { mode: 'ran', lintSec: 0, buildSec: 0, testsSec: 0, passedAt: null };

/**
 * Lint, clean build, tests, then the stamp. Once per run. With a stamp that
 * matches the files on disk it does nothing, unless `force` is set. The stamp
 * is written only when all three came back clean and no file moved meanwhile.
 */
async function runGate({ force = false } = {}) {
  if (!force) {
    const verdict = checkGate(FUNCTIONS_DIR, GATE_PATH);
    // A matching stamp is not enough: lib must also be at least as new as src.
    const fresh = verdict.ok && existsSync(path.join(LIB_DIR, 'index.js')) ? libFreshness(FUNCTIONS_DIR) : null;
    if (fresh?.fresh) {
      console.log(`\nGate: lint, build and tests passed for exactly these files at ${verdict.passedAt}. Not running them again.`);
      Object.assign(gateTiming, { mode: 'reused', passedAt: verdict.passedAt });
      return;
    }
    const why = !verdict.ok
      ? verdict.message
      : fresh
        ? `lib is older than ${fresh.stale.length} source file(s) (${fresh.stale.slice(0, 3).map((f) => path.basename(f)).join(', ')}), so it may not be built from them.`
        : 'lib is missing.';
    console.log(`\nGate: ${why} Running lint, build and tests now.`);
  }
  const changedDuringGate =
    'Files changed during the gate: source, scripts, package files or lib moved between the start of lint and the end of the tests. ' +
    'So lib may not match src, and the result is for other files. No stamp written, nothing was deployed. ' +
    'Run it again when nothing else edits or builds in this tree.';
  // What goes in. Taken before anything runs, compared when everything has run.
  const inputs = gateInputHash(FUNCTIONS_DIR);
  // Lint first: a lint error should not cost us the existing lib.
  gateTiming.lintSec = await step('Lint', 'npm run lint');
  // A clean build, so no stale .js from a deleted source file is uploaded.
  rmSync(LIB_DIR, { recursive: true, force: true });
  gateTiming.buildSec = await step('Build', 'npm run build');
  if (!existsSync(path.join(LIB_DIR, 'index.js'))) fail('Build left no lib/index.js. Nothing was deployed.');
  if (OPT.skipTests) {
    if (gateInputHash(FUNCTIONS_DIR) !== inputs) fail(changedDuringGate);
    console.warn('\n!!! --skip-tests: DEPLOYING WITHOUT RUNNING THE TEST SUITE. Emergencies only. No gate stamp is written. !!!\n');
    gateTiming.mode = 'no-tests';
    return;
  }
  const tested = gateHash(FUNCTIONS_DIR);
  gateTiming.testsSec = await step('Tests', 'npm run test:built');
  if (gateInputHash(FUNCTIONS_DIR) !== inputs || gateHash(FUNCTIONS_DIR) !== tested) fail(changedDuringGate);
  writeGateStamp(GATE_PATH, { hash: tested, seconds: gateTiming.lintSec + gateTiming.buildSec + gateTiming.testsSec });
  gateTiming.passedAt = new Date().toISOString();
  console.log('  Gate passed. Stamp written.');
}

// --gate: the gate alone. It takes the lock too, because it deletes and
// rebuilds lib, and a deploy in flight uploads from lib.
if (OPT.gate) {
  takeLock();
  await runGate({ force: true });
  console.log(timingLines({ totalSec: elapsedSec(), gate: gateTiming, batches: [], planned: 0 }));
  console.log('\n✓ Gate passed. Nothing was deployed. A deploy of these same files will not run the tests again.');
  if (FAKE) console.warn(`\n${fakeLine()}`);
  process.exit(0);
}

// A git error must never read as "no changes". runGit throws, and this stops the run.
function git(args, opts) {
  try {
    return runGit(REPO_ROOT, args, opts);
  } catch (err) {
    return fail(`${err.message}\n  Cannot tell what changed without git. Nothing was deployed.`);
  }
}

// ---- 1. index.ts: function name -> source file ---------------------------
const resolveFromIndex = (spec) => resolveSourceImport(INDEX_TS, spec);
const indexSrc = readFileSync(INDEX_TS, 'utf8');
let fnToFile;
try {
  fnToFile = parseIndexExports(indexSrc, resolveFromIndex);
} catch (err) {
  fail(`${err.message}\n  Nothing was deployed.`);
}
if (fnToFile.size === 0) fail('Could not parse any functions from src/index.ts. Aborting.');
const ALL_FNS = [...fnToFile.keys()].sort();

// --resume: the targets come from the file a stopped run left, not from git.
let RESUME = null;
if (OPT.resume) {
  const file = readResume(RESUME_PATH);
  const verdict = resumeVerdict(file, { allFns: ALL_FNS, libHash: null });
  if (!verdict.ok) fail(`${verdict.message} Nothing was deployed.`);
  RESUME = { ...file, targets: verdict.targets };
}

// ---- 2. changed files ----------------------------------------------------
function changedFiles() {
  if (OPT.pretendChanged.length) {
    return OPT.pretendChanged.map((p) => {
      const abs = path.resolve(REPO_ROOT, p);
      if (!existsSync(abs)) fail(`--pretend-changed: no such file ${p} (give the path from the repo root).`);
      return abs;
    });
  }
  try {
    return listChangedPaths(REPO_ROOT, { base: OPT.base, committedOnly: OPT.committedOnly }).map((p) => path.resolve(REPO_ROOT, p));
  } catch (err) {
    return fail(`${err.message}\n  Nothing was deployed.`);
  }
}

// ---- 3. the parts of the plan that do not depend on a graph --------------
let inFunctions = [];
let changedSrc = [];
let fixedFullReason; // set when every function must go, whatever the graph says

if (!OPT.all && !RESUME) {
  const changed = changedFiles();
  inFunctions = changed.filter((f) => f.startsWith(FUNCTIONS_DIR + path.sep) || isFullDeployTrigger(rel(f)));

  if (inFunctions.length === 0) {
    console.log('✓ No changes under functions/. Nothing to deploy.');
    process.exit(0);
  }

  const forcedFull = inFunctions.find((f) => isFullDeployTrigger(rel(f)));
  changedSrc = inFunctions.filter((f) => f.startsWith(SRC_DIR + path.sep));
  const gone = missingSource(changedSrc);

  // An edit to index.ts only forces a full deploy when it moved the export
  // surface or touched code. It used to force one unconditionally, which billed
  // a full deploy for fixing a comment, and a deploy nobody wants to run is a
  // deploy that gets skipped. Comparing the parsed "name -> source file"
  // signature keeps the safety net for anything that renames, adds, moves or
  // drops an export. index.ts also carries runtime code (the lazy() helper) that
  // every function runs on cold start, so any edit outside comments and
  // whitespace redeploys everything too. If the previous revision cannot be
  // read, assume the worst and deploy everything.
  //
  // "Previous" is --base when that is given, else HEAD. With --base the edit
  // may already be committed, and HEAD would then compare equal.
  let surfaceMoved = false;
  let indexCodeChanged = false;
  if (inFunctions.includes(INDEX_TS)) {
    const baseRef = OPT.base ?? 'HEAD';
    const inBase = git(['ls-tree', '-z', '--name-only', baseRef, '--', 'functions/src/index.ts']);
    const before = inBase ? git(['show', `${baseRef}:functions/src/index.ts`]) : '';
    let beforeSignature = null;
    try {
      if (before) beforeSignature = exportSignature(parseIndexExports(before, resolveFromIndex), rel);
    } catch {
      beforeSignature = null;
    }
    surfaceMoved = beforeSignature === null || beforeSignature !== exportSignature(fnToFile, rel);
    indexCodeChanged = !before || indexCode(before) !== indexCode(indexSrc);
  }

  if (forcedFull) fixedFullReason = `${rel(forcedFull)} changed (affects all functions)`;
  else if (gone) fixedFullReason = `${rel(gone)} is gone from disk (deleted or renamed), so what used it cannot be traced`;
  else if (surfaceMoved) fixedFullReason = 'src/index.ts changed the export surface';
  else if (indexCodeChanged) fixedFullReason = 'src/index.ts code changed (every function runs it)';
}

// Safety: never fall into a full deploy without being asked. If the plan
// resolves to every function without an explicit --all, stop and make the human
// opt in.
function refuseSurpriseFullDeploy(reason) {
  // A resume was already agreed to when the stopped run was started.
  if (OPT.all || OPT.yes || OPT.dryRun || RESUME) return;
  console.error(`✖ This resolved to a FULL deploy of all ${ALL_FNS.length} functions (${reason}).`);
  console.error('  That is the slow path you are trying to avoid.');
  console.error('  If you really mean it, re-run with --all (batched) or add --yes. Or commit that change and deploy only what you touched.');
  process.exit(1);
}

// ---- 4. graphs -----------------------------------------------------------
let ts;
try {
  ts = loadTypescript();
} catch {
  fail('Cannot load typescript from functions/node_modules. Run npm install in functions/ first.');
}

const computedReason = (where) => `a require() or import() with a computed target cannot be traced (${where})`;

/** Plan for one graph: { targets, reason }. */
function planWith(graph) {
  if (RESUME) {
    return { targets: RESUME.targets, reason: `--resume: what the run stopped at ${RESUME.stoppedAt} left behind (${RESUME.reason})` };
  }
  if (OPT.all) return { targets: ALL_FNS, reason: '--all flag' };
  if (fixedFullReason) return { targets: ALL_FNS, reason: fixedFullReason };
  const sel = selectTargets({ fnToFile, graph, indexFile: INDEX_TS, changed: changedSrc });
  if (sel.missing) return { targets: sel.targets, reason: `${rel(sel.missing)} is gone from disk` };
  if (sel.computed) return { targets: sel.targets, reason: computedReason(sel.computed) };
  if (sel.coldStartHit) {
    return { targets: sel.targets, reason: `${rel(sel.coldStartHit)} is loaded by every function on cold start` };
  }
  return { targets: sel.targets, reason: 'changed files + their importers' };
}

const sourceGraph = buildSourceGraph(SRC_DIR, ts);
if (!OPT.all && !RESUME && !fixedFullReason && sourceGraph.nonLiteral.length) {
  fixedFullReason = computedReason(sourceGraph.nonLiteral.map((w) => `src/${w}`).join('; '));
}
const sourcePlan = planWith(sourceGraph);

const nothingToDeploy = () => {
  console.log('✓ Changed files affect no deployed functions. Nothing to deploy.');
  console.log('  (changed under functions/: ' + inFunctions.map(rel).join(', ') + ')');
  process.exit(0);
};
// The source graph counts every import, so nothing here means nothing at all.
if (sourcePlan.targets.length === 0) nothingToDeploy();

/**
 * Pick the graph and the plan. Called after the build, and once before it
 * (`preBuild`) to stop an unwanted full deploy before lint, build and tests.
 */
function choosePlan({ preBuild = false } = {}) {
  const out = { plan: sourcePlan, graphNote: 'source (--graph source)', skippedTypeOnly: [] };
  if (RESUME) return { ...out, graphNote: 'not needed (--resume)' };
  if (OPT.all) return { ...out, graphNote: 'not needed (--all)' };
  if (OPT.graph !== 'lib') return out;
  if (OPT.dryRun) {
    // A dry run never builds and never touches lib. Other sessions build in this tree.
    const { fresh, stale } = libFreshness(FUNCTIONS_DIR);
    if (!fresh) {
      const names = stale.slice(0, 5).map((f) => path.basename(f)).join(', ');
      out.graphNote = `source. lib is older than ${stale.length} source file(s) (${names}${stale.length > 5 ? ', ...' : ''}) and a dry run does not build. A real run builds first and may deploy fewer functions.`;
      return out;
    }
  }
  const libGraph = buildLibGraph(FUNCTIONS_DIR, ts, sourceGraph);
  if (libGraph.orphans.length && !preBuild) {
    const names = libGraph.orphans.map((f) => rel(f)).join(', ');
    if (!OPT.dryRun) fail(`lib has .js files with no source file after a clean build: ${names}. Nothing was deployed.`);
    console.log(`Note: lib has .js files with no source file (${names}). A real run deletes lib before it builds.`);
  }
  if (libGraph.reasons.length) {
    out.graphNote = `source. The lib graph cannot be trusted here: ${libGraph.reasons.join('; ')}`;
    return out;
  }
  const libPlan = planWith(libGraph);
  const inLib = new Set(libPlan.targets);
  return {
    plan: libPlan,
    graphNote: 'lib (built JavaScript: imports used only for types do not count)',
    skippedTypeOnly: sourcePlan.targets.filter((fn) => !inLib.has(fn)),
  };
}

// Refuse a surprise full deploy now, before lint, lib delete, build and tests,
// wherever the answer is already known. The check after the build stays.
if (fixedFullReason) refuseSurpriseFullDeploy(fixedFullReason);
if (!OPT.dryRun && !OPT.all && !OPT.yes && !RESUME) {
  const isFull = (plan) => plan.targets.length === ALL_FNS.length;
  if (OPT.graph === 'source') {
    if (isFull(sourcePlan)) refuseSurpriseFullDeploy(sourcePlan.reason);
  } else if (libFreshness(FUNCTIONS_DIR).fresh) {
    // lib on disk was built from this source, so the plan after the build will be the same.
    const early = choosePlan({ preBuild: true }).plan;
    if (isFull(early)) refuseSurpriseFullDeploy(early.reason);
  }
}

// ---- 5. version, lock and gate (real runs only) --------------------------
if (!OPT.dryRun) {
  checkCli();
  takeLock();
  await runGate();
  if (RESUME) {
    // The functions the stopped run did update run that build. The rest must get the same one.
    const verdict = resumeVerdict(RESUME, { allFns: ALL_FNS, libHash: hashLib(FUNCTIONS_DIR) });
    if (!verdict.ok) fail(`${verdict.message}\n  Nothing was deployed.`);
  } else if (readResume(RESUME_PATH)) {
    console.log(`\nNote: a stopped run left ${readResume(RESUME_PATH).remaining.length} function(s) behind (${rel(RESUME_PATH)}). This run takes off that list only what it deploys itself.`);
  }
}

// ---- 6. pick the graph and the final plan --------------------------------
const { plan, graphNote, skippedTypeOnly } = choosePlan();
const { targets, reason } = plan;
// After a stop the write window may still be full: a resume goes in batches of 20 unless told otherwise.
const CHUNK = RESUME && !OPT.chunkGiven ? CHUNK_SAFE : OPT.chunk;
batches = toBatches(targets, CHUNK);

// An ignored .env file never shows up in git, so an edit to it cannot be seen.
function unseenEnvFiles() {
  if (OPT.all) return [];
  const seen = new Set(inFunctions.map(rel));
  return readdirSync(FUNCTIONS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.startsWith('.env') && !e.name.endsWith('.local'))
    .map((e) => `functions/${e.name}`)
    .filter((p) => !seen.has(p) && git(['check-ignore', '-q', '--', p], { allowExit: [1] }) !== null);
}

console.log('');
console.log(`Deploy plan  (${targets.length}/${ALL_FNS.length} functions, ${batches.length} batch(es) of <=${CHUNK})`);
console.log(`Reason:      ${reason}`);
console.log(`Graph:       ${graphNote}`);
if (targets.length) console.log(`Functions:   ${targets.join(', ')}`);
if (skippedTypeOnly.length) {
  console.log(`Skipped as type-only: ${skippedTypeOnly.length} functions: ${skippedTypeOnly.join(', ')}`);
}
const unseenEnv = unseenEnvFiles();
if (unseenEnv.length && targets.length < ALL_FNS.length) {
  console.log(`Note:        git ignores ${unseenEnv.join(', ')}, so an edit there cannot be seen. After changing it, run with --all.`);
}
console.log('');

if (targets.length === 0) nothingToDeploy();

if (OPT.dryRun) {
  const gateNow = checkGate(FUNCTIONS_DIR, GATE_PATH);
  if (gateNow.ok && !libFreshness(FUNCTIONS_DIR).fresh) gateNow.ok = false; // a real run would not reuse it either
  console.log(`Gate:        ${gateNow.ok ? `passed for these files at ${gateNow.passedAt}, a real run will not repeat it` : 'a real run runs lint, build and tests first'}`);
  batches.forEach((b, i) => console.log(`  batch ${i + 1} (${b.length}): ${b.join(', ')}`));
  console.log('\n(dry run: nothing deployed, nothing built)');
  process.exit(0);
}

if (targets.length === ALL_FNS.length) refuseSurpriseFullDeploy(reason);

// ---- 7. deploy in batches ------------------------------------------------
// Before deploying anything the CLI loads every function in the codebase to work out the
// backend spec, and it allows 10s for that. This codebase is well past what fits in the
// budget, so the deploy dies with "User code failed to load. Cannot determine backend
// specification. Timeout after 10000", which reads like a code fault and isn't one.
// Respect an explicit override; otherwise give discovery room to finish.
const deployEnv = {
  ...process.env,
  FUNCTIONS_DISCOVERY_TIMEOUT: process.env.FUNCTIONS_DISCOVERY_TIMEOUT ?? '180',
};
delete deployEnv[HASH_ENV];
delete deployEnv[TESTS_RAN_ENV];

// The hash tells the predeploy hook that lint, build and tests already ran for
// exactly these files. From firebase-tools 15.27.0 the CLI skips that hook on a
// filtered deploy, so the same check also runs here, before every batch.
// With --per-batch-predeploy the hook lints and builds in every batch, as it
// did before. The tests still ran once, above, and the hook is told so. After
// --skip-tests nobody ran them, and the hook says that instead.
const builtHash = hashLib(FUNCTIONS_DIR);
if (!OPT.perBatchPredeploy) deployEnv[HASH_ENV] = builtHash;
else if (OPT.skipTests) deployEnv[SKIP_TESTS_ENV] = '1';
else deployEnv[TESTS_RAN_ENV] = '1';

// Before every batch: is the lock still ours, and were exactly these files tested?
const untested = gateTiming.mode === 'no-tests';
function beforeBatch() {
  if (!lock.touch()) {
    return 'This run no longer holds the deploy lock. Another run took it over.';
  }
  if (untested) {
    // --skip-tests left no stamp. The files must at least be the ones this run built.
    return OPT.perBatchPredeploy || hashLib(FUNCTIONS_DIR) === builtHash ? null : 'lib, package.json or .env changed since this run built them.';
  }
  const verdict = checkGate(FUNCTIONS_DIR, GATE_PATH);
  return verdict.ok ? null : `${verdict.message} Untested code is not deployed.`;
}

const originalArgs = RESUME ? String(RESUME.command ?? '').split(' ').filter(Boolean) : ARGV;

deploying = true;
const result = await runBatches({
  batches,
  deploy: (batch) => run(`${FIREBASE} deploy --only ${batch.map((fn) => `functions:${fn}`).join(',')}`, deployEnv, { capture: true }),
  beforeBatch,
  // With --per-batch-predeploy every batch rebuilds lib, so there is no one build to hold on to.
  verify: () => OPT.perBatchPredeploy || hashLib(FUNCTIONS_DIR) === builtHash,
  delaySec: OPT.delaySec,
  signal: interrupt.signal,
  commands: resumeCommands(originalArgs),
  onProgress: (p) => Object.assign(progress, p),
});

// The resume list. A function leaves it only when this run really deployed
// it. After a split nobody knows what runs where, so nothing is taken off.
const split = result.status === 'split';
const { deployed: deployedNow, own } = resumeInputs({ status: result.status, targets, remaining: result.remaining });
const oldResume = readResume(RESUME_PATH);
const next = nextResume({ old: oldResume, deployed: deployedNow, own, builtHash, command: originalArgs.join(' '), reason: result.status });
if (next.body) saveResume(RESUME_PATH, next.body);
else clearResume(RESUME_PATH);

if (result.status === 'done') {
  console.log(`\n${FAKE ? 'Fake run finished' : '✓ Done'}: ${targets.length} functions in ${batches.length} batch(es), ${elapsedSec()}s in all (batches alone ${result.seconds}s).`);
  if (!FAKE) console.log('  Verify nothing was silently skipped:  firebase functions:list');
} else if (split) {
  console.error(`\n  Stopped after ${elapsedSec()}s with a split fleet, see above. Run the whole deploy again.`);
} else {
  const left = result.remaining.length;
  console.error(`\n  Stopped after ${elapsedSec()}s: ${targets.length - left} of ${targets.length} functions are live on the new code, ${result.finished} of ${batches.length} batch(es) finished.`);
}
if (untested) console.warn('\n!!! This run used --skip-tests: what it deployed was NOT tested. !!!');
console.log(timingLines({
  totalSec: elapsedSec(),
  gate: gateTiming,
  batches: result.batchSeconds.map((sec, i) => ({
    count: batches[i].length,
    sec,
    waitSec: result.batchWaitSeconds[i] ?? 0,
    status: result.status !== 'done' && i === result.stoppedAt ? result.status : 'ok',
  })),
  planned: batches.length,
}));

// Last, so it cannot be missed: what is still not deployed, and the command for it.
if (next.body) {
  const names = next.body.remaining;
  console.error(`\n✖ NOT EVERYTHING IS LIVE: ${names.length} function(s) are still not deployed (${rel(RESUME_PATH)}):`);
  console.error(`    ${names.join(', ')}`);
  if (own.length === 0 && next.carried.length) {
    console.error(`  This run finished what it was asked to do. They are left from the run that stopped at ${oldResume.stoppedAt}, and this run did not deploy them.`);
  }
  if (own.length || next.sameBuild) {
    console.error(`  To finish them: ${resumeCommands(originalArgs).resumeCommand}`);
  } else {
    console.error('  They were meant for another build than the one on disk, so --resume refuses. Deploy them with the whole run again:');
    console.error(`    ${resumeCommands(String(oldResume.command ?? '').split(' ').filter(Boolean)).rerunCommand}`);
  }
}
const exitCode = exitCodeFor({ status: result.status, leftovers: next.body ? next.body.remaining.length : 0 });
if (exitCode !== 0) console.error(`\nExit code ${exitCode}. The exit codes are listed at the top of scripts/deploy-changed.mjs.`);
if (FAKE) console.warn(`\n${fakeLine()}`);
process.exit(exitCode);
