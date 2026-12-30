#!/usr/bin/env node
/**
 * deploy-changed.mjs: selective, quota-safe Firebase Functions deploy.
 *
 * Why this exists: this codebase deploys about 160 Gen2 functions. A plain
 * `firebase deploy --only functions` issues one WRITE call per function and
 * blows past Gen2's hard quota of 60 deploy/delete calls per 60s per region
 * (not increasable). This script deploys only the functions your changes
 * affect, in batches of 20.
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
 *   1. lint, delete lib/, build. Once, not once per batch.
 *   2. run the test suite. A failure stops the deploy.
 *   3. hash lib/ and hand the hash to every batch. The predeploy hook
 *      (predeploy.mjs) skips lint and build when the hash still matches.
 *   4. deploy batch after batch, checking the hash after each one.
 *   5. print one summary line: functions, batches, seconds.
 * Ctrl+C stops it: it waits for the running step, then lists the batches that
 * finished and the functions that were not deployed. A second Ctrl+C leaves at
 * once.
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
 *   npm run deploy:changed -- --chunk 30   # batch size, 1 to 30. Default 20.
 *   npm run deploy:changed -- --delay 15   # seconds to wait between batches. Default 0.
 *   npm run deploy:changed -- --graph source   # count every import in the source text
 *   npm run deploy:changed -- --skip-tests     # emergencies only: deploy without running the tests
 *   npm run deploy:changed -- --per-batch-predeploy   # lint and build again in every batch
 *                                                     # (the tests still run once, up front)
 *   npm run deploy:changed -- --dry-run --pretend-changed functions/src/types.ts
 *                                          # what would a change to this file deploy?
 *
 * Old behaviour, if the new one misbehaves:
 *   --chunk 10 --delay 15 --graph source --per-batch-predeploy
 */

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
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

const LONG_BATCH_SEC = 300;
const STARTED = Date.now();
const elapsedSec = () => Math.round((Date.now() - STARTED) / 1000);

const fail = (msg, code = 1) => {
  console.error(`✖ ${msg}`);
  process.exit(code);
};

// ---- args ----------------------------------------------------------------
let OPT;
try {
  OPT = parseArgs(process.argv.slice(2));
} catch (err) {
  fail(`${err.message} Nothing was deployed.`);
}

// ---- Ctrl+C --------------------------------------------------------------
// The console sends Ctrl+C to the child process as well, so the running step
// ends on its own. This script waits for it and then says where things stand.
const interrupt = new AbortController();
let child = null; // the running npm or firebase process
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
  if (child) console.error('  The firebase process may still be running.');
  process.exit(130);
});

/** Run a shell command in functions/, output straight to the terminal. Resolves to its exit code. */
function run(command, env = process.env) {
  return new Promise((resolve) => {
    const proc = spawn(command, { cwd: FUNCTIONS_DIR, stdio: 'inherit', shell: true, env });
    child = proc;
    const done = (code) => {
      if (child === proc) child = null;
      resolve(code);
    };
    proc.on('error', (err) => {
      console.error(`  could not start "${command}": ${err.message}`);
      done(1);
    });
    proc.on('exit', (code, signal) => done(code ?? (signal ? 130 : 1)));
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

const norm = (p) => p.split(path.sep).join('/');
const rel = (f) => norm(path.relative(REPO_ROOT, f));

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

if (!OPT.all) {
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
  if (OPT.all || OPT.yes || OPT.dryRun) return;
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
if (!OPT.all && !fixedFullReason && sourceGraph.nonLiteral.length) {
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
if (!OPT.dryRun && !OPT.all && !OPT.yes) {
  const isFull = (plan) => plan.targets.length === ALL_FNS.length;
  if (OPT.graph === 'source') {
    if (isFull(sourcePlan)) refuseSurpriseFullDeploy(sourcePlan.reason);
  } else if (libFreshness(FUNCTIONS_DIR).fresh) {
    // lib on disk was built from this source, so the plan after the build will be the same.
    const early = choosePlan({ preBuild: true }).plan;
    if (isFull(early)) refuseSurpriseFullDeploy(early.reason);
  }
}

// ---- 5. build once (real runs only) --------------------------------------
async function step(label, command) {
  const t0 = Date.now();
  console.log(`\n▶ ${label}: ${command}`);
  const code = await run(command);
  if (interrupt.signal.aborted) fail(`Interrupted during ${label.toLowerCase()}. Nothing was deployed.`, 130);
  if (code !== 0) fail(`${label} failed (exit ${code}). Nothing was deployed.`, code);
  console.log(`  ${label} took ${Math.round((Date.now() - t0) / 1000)}s`);
}

if (!OPT.dryRun) {
  // Lint first: a lint error should not cost us the existing lib.
  await step('Lint', 'npm run lint');
  // A clean build, so no stale .js from a deleted source file is uploaded.
  rmSync(LIB_DIR, { recursive: true, force: true });
  await step('Build', 'npm run build');
  if (!existsSync(path.join(LIB_DIR, 'index.js'))) fail('Build left no lib/index.js. Nothing was deployed.');
  if (OPT.skipTests) {
    console.warn('\n!!! --skip-tests: DEPLOYING WITHOUT RUNNING THE TEST SUITE. Emergencies only. !!!\n');
  } else {
    await step('Tests', 'npm run test:built');
  }
}

// ---- 6. pick the graph and the final plan --------------------------------
const { plan, graphNote, skippedTypeOnly } = choosePlan();
const { targets, reason } = plan;
batches = toBatches(targets, OPT.chunk);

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
console.log(`Deploy plan  (${targets.length}/${ALL_FNS.length} functions, ${batches.length} batch(es) of <=${OPT.chunk})`);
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
  batches.forEach((b, i) => console.log(`  batch ${i + 1}: ${b.join(', ')}`));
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
// exactly these files. With --per-batch-predeploy the hook lints and builds in
// every batch, as it did before. The tests still ran once, above, and the hook
// is told so. After --skip-tests nobody ran them, and the hook says that instead.
const builtHash = hashLib(FUNCTIONS_DIR);
if (!OPT.perBatchPredeploy) deployEnv[HASH_ENV] = builtHash;
else if (OPT.skipTests) deployEnv[SKIP_TESTS_ENV] = '1';
else deployEnv[TESTS_RAN_ENV] = '1';

deploying = true;
const result = await runBatches({
  batches,
  deploy: (batch) => run(`firebase deploy --only ${batch.map((fn) => `functions:${fn}`).join(',')}`, deployEnv),
  // With --per-batch-predeploy every batch rebuilds lib, so there is no one build to hold on to.
  verify: () => OPT.perBatchPredeploy || hashLib(FUNCTIONS_DIR) === builtHash,
  delaySec: OPT.delaySec,
  signal: interrupt.signal,
  longBatchSec: LONG_BATCH_SEC,
  onProgress: (p) => Object.assign(progress, p),
});

if (result.status === 'done') {
  console.log(`\n✓ Done: ${targets.length} functions in ${batches.length} batch(es), ${elapsedSec()}s in all (batches alone ${result.seconds}s).`);
  console.log('  Verify nothing was silently skipped:  firebase functions:list');
} else {
  const deployed = batches.slice(0, result.finished).flat().length;
  console.error(`\n  Stopped after ${elapsedSec()}s: ${deployed} of ${targets.length} functions deployed, ${result.finished} of ${batches.length} batch(es) finished.`);
}
process.exit(result.exitCode);
