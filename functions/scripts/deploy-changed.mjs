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
 * How it picks functions: it reads src/index.ts to learn which functions exist
 * and which source file each comes from, then walks the import graph in reverse
 * so a change to a shared module redeploys every function that imports it,
 * directly or through others. The graph is read from the built lib/, so an
 * import that is only used for types does not count. `--graph source` reads the
 * source text instead, which counts every import.
 *
 * What a real run does, in order:
 *   1. lint, delete lib/, build. Once, not once per batch.
 *   2. run the test suite. A failure stops the deploy.
 *   3. hash lib/ and hand the hash to every batch. The predeploy hook
 *      (predeploy.mjs) skips lint and build when the hash still matches.
 *   4. deploy batch after batch, checking the hash after each one.
 *
 * Usage (run from functions/):
 *   npm run deploy:changed                 # deploy fns affected by uncommitted changes
 *   npm run deploy:changed -- --base master   # ...by all commits on this branch since master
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
 *   npm run deploy:changed -- --dry-run --pretend-changed functions/src/types.ts
 *                                          # what would a change to this file deploy?
 *
 * Old behaviour, if the new one misbehaves:
 *   --chunk 10 --delay 15 --graph source --per-batch-predeploy
 */

import { execSync, execFileSync } from 'node:child_process';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  HASH_ENV,
  SKIP_TESTS_ENV,
  buildLibGraph,
  buildSourceGraph,
  exportSignature,
  hashLib,
  indexCode,
  libFreshness,
  loadTypescript,
  parseArgs,
  parseIndexExports,
  resolveSourceImport,
  selectTargets,
  toBatches,
} from './deploy-lib.mjs';

const LONG_BATCH_SEC = 300;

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

// ---- paths ---------------------------------------------------------------
const REPO_ROOT = path.resolve(execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim());
const FUNCTIONS_DIR = path.join(REPO_ROOT, 'functions');
const SRC_DIR = path.join(FUNCTIONS_DIR, 'src');
const LIB_DIR = path.join(FUNCTIONS_DIR, 'lib');
const INDEX_TS = path.join(SRC_DIR, 'index.ts');

const norm = (p) => p.split(path.sep).join('/');
const rel = (f) => norm(path.relative(REPO_ROOT, f));

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

// ---- 1. index.ts: function name -> source file ---------------------------
const resolveFromIndex = (spec) => resolveSourceImport(INDEX_TS, spec);
const indexSrc = readFileSync(INDEX_TS, 'utf8');
let fnToFile;
try {
  fnToFile = parseIndexExports(indexSrc, resolveFromIndex);
} catch (err) {
  fail(err.message);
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
  // A base that does not resolve would diff to nothing and report "nothing to deploy".
  if (OPT.base && !git(['rev-parse', '--verify', '--quiet', `${OPT.base}^{commit}`])) {
    fail(`--base ${OPT.base} is not a commit git knows.`);
  }
  const set = new Set();
  const add = (out) => out.split('\n').map((s) => s.trim()).filter(Boolean).forEach((p) => set.add(p));
  if (!OPT.committedOnly) {
    add(git(['diff', '--name-only', 'HEAD'])); // staged + unstaged vs HEAD
    add(git(['ls-files', '--others', '--exclude-standard'])); // untracked
  }
  if (OPT.base) add(git(['diff', '--name-only', `${OPT.base}...HEAD`])); // branch commits since base
  return [...set].map((p) => path.resolve(REPO_ROOT, p));
}

// Files whose change forces a full (still batched) deploy.
const FULL_DEPLOY_TRIGGERS = [
  'functions/package.json',
  'functions/package-lock.json',
  'functions/tsconfig.json',
  'firebase.json',
].map((p) => path.join(REPO_ROOT, p));

// ---- 3. the parts of the plan that do not depend on a graph --------------
let inFunctions = [];
let fixedFullReason; // set when every function must go, whatever the graph says

if (!OPT.all) {
  const changed = changedFiles();
  inFunctions = changed.filter((f) => f.startsWith(FUNCTIONS_DIR + path.sep) || FULL_DEPLOY_TRIGGERS.includes(f));

  if (inFunctions.length === 0) {
    console.log('✓ No changes under functions/. Nothing to deploy.');
    process.exit(0);
  }

  const forcedFull = inFunctions.find((f) => FULL_DEPLOY_TRIGGERS.includes(f));

  // An edit to index.ts only forces a full deploy when it moved the export
  // surface or touched code. It used to force one unconditionally, which billed
  // a full deploy for fixing a comment, and a deploy nobody wants to run is a
  // deploy that gets skipped. Comparing the parsed "name -> source file"
  // signature keeps the safety net for anything that renames, adds, moves or
  // drops an export. index.ts also carries runtime code (the lazy() helper) that
  // every function runs on cold start, so any edit outside comments and
  // whitespace redeploys everything too. If the previous revision cannot be
  // read, assume the worst and deploy everything.
  let surfaceMoved = false;
  let indexCodeChanged = false;
  if (inFunctions.includes(INDEX_TS)) {
    const baseRef = OPT.base && OPT.committedOnly ? OPT.base : 'HEAD';
    const before = git(['show', `${baseRef}:functions/src/index.ts`]);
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

const changedSrc = inFunctions.filter((f) => f.startsWith(SRC_DIR + path.sep));

/** Plan for one graph: { targets, reason }. */
function planWith(graph) {
  if (OPT.all) return { targets: ALL_FNS, reason: '--all flag' };
  if (fixedFullReason) return { targets: ALL_FNS, reason: fixedFullReason };
  const sel = selectTargets({ fnToFile, graph, indexFile: INDEX_TS, changed: changedSrc });
  if (sel.coldStartHit) {
    return { targets: sel.targets, reason: `${rel(sel.coldStartHit)} is loaded by every function on cold start` };
  }
  return { targets: sel.targets, reason: 'changed files + their importers' };
}

const sourceGraph = buildSourceGraph(SRC_DIR, ts);
const sourcePlan = planWith(sourceGraph);

const nothingToDeploy = () => {
  console.log('✓ Changed files affect no deployed functions. Nothing to deploy.');
  console.log('  (changed under functions/: ' + inFunctions.map(rel).join(', ') + ')');
  process.exit(0);
};
// The source graph counts every import, so nothing here means nothing at all.
if (sourcePlan.targets.length === 0) nothingToDeploy();
if (fixedFullReason) refuseSurpriseFullDeploy(fixedFullReason);

// ---- 5. build once (real runs only) --------------------------------------
function timed(label, command) {
  const t0 = Date.now();
  console.log(`\n▶ ${label}: ${command}`);
  try {
    execSync(command, { cwd: FUNCTIONS_DIR, stdio: 'inherit' });
  } catch (err) {
    fail(`${label} failed (exit ${err.status ?? '?'}). Nothing was deployed.`, err.status || 1);
  }
  console.log(`  ${label} took ${Math.round((Date.now() - t0) / 1000)}s`);
}

if (!OPT.dryRun) {
  // Lint first: a lint error should not cost us the existing lib.
  timed('Lint', 'npm run lint');
  // A clean build, so no stale .js from a deleted source file is uploaded.
  rmSync(LIB_DIR, { recursive: true, force: true });
  timed('Build', 'npm run build');
  if (!existsSync(path.join(LIB_DIR, 'index.js'))) fail('Build left no lib/index.js. Nothing was deployed.');
  if (OPT.skipTests) {
    console.warn('\n!!! --skip-tests: DEPLOYING WITHOUT RUNNING THE TEST SUITE. Emergencies only. !!!\n');
  } else {
    timed('Tests', 'npm run test:built');
  }
}

// ---- 6. pick the graph and the final plan --------------------------------
let plan = sourcePlan;
let graphNote = 'source (--graph source)';
let skippedTypeOnly = [];

if (OPT.all) {
  graphNote = 'not needed (--all)';
} else if (OPT.graph === 'lib') {
  let useLib = true;
  if (OPT.dryRun) {
    // A dry run never builds and never touches lib. Other sessions build in this tree.
    const { fresh, stale } = libFreshness(FUNCTIONS_DIR);
    if (!fresh) {
      useLib = false;
      const names = stale.slice(0, 5).map((f) => path.basename(f)).join(', ');
      graphNote = `source. lib is older than ${stale.length} source file(s) (${names}${stale.length > 5 ? ', ...' : ''}) and a dry run does not build. A real run builds first and may deploy fewer functions.`;
    }
  }
  if (useLib) {
    const libGraph = buildLibGraph(FUNCTIONS_DIR, ts, sourceGraph);
    if (libGraph.orphans.length) {
      const names = libGraph.orphans.map((f) => rel(f)).join(', ');
      if (!OPT.dryRun) fail(`lib has .js files with no source file after a clean build: ${names}. Nothing was deployed.`);
      console.log(`Note: lib has .js files with no source file (${names}). A real run deletes lib before it builds.`);
    }
    if (libGraph.reasons.length) {
      graphNote = `source. The lib graph cannot be trusted here: ${libGraph.reasons.join('; ')}`;
    } else {
      const libPlan = planWith(libGraph);
      const inLib = new Set(libPlan.targets);
      skippedTypeOnly = sourcePlan.targets.filter((fn) => !inLib.has(fn));
      plan = libPlan;
      graphNote = 'lib (built JavaScript: imports used only for types do not count)';
    }
  }
}

const { targets, reason } = plan;
const batches = toBatches(targets, OPT.chunk);

console.log('');
console.log(`Deploy plan  (${targets.length}/${ALL_FNS.length} functions, ${batches.length} batch(es) of <=${OPT.chunk})`);
console.log(`Reason:      ${reason}`);
console.log(`Graph:       ${graphNote}`);
if (targets.length) console.log(`Functions:   ${targets.join(', ')}`);
if (skippedTypeOnly.length) {
  console.log(`Skipped as type-only: ${skippedTypeOnly.length} functions: ${skippedTypeOnly.join(', ')}`);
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// The hash tells the predeploy hook that lint, build and tests already ran for
// exactly these files. With --per-batch-predeploy the hook lints and builds in
// every batch, as it did before. The tests still ran once, above.
const builtHash = hashLib(FUNCTIONS_DIR);
if (OPT.perBatchPredeploy) deployEnv[SKIP_TESTS_ENV] = '1';
else deployEnv[HASH_ENV] = builtHash;

const listBatches = (from, to) => batches.slice(from, to).map((b, i) => `    batch ${from + i + 1}: ${b.join(', ')}`).join('\n');

for (let i = 0; i < batches.length; i++) {
  const only = batches[i].map((fn) => `functions:${fn}`).join(',');
  console.log(`\n▶ Batch ${i + 1}/${batches.length}: ${batches[i].join(', ')}`);
  const t0 = Date.now();
  try {
    execSync(`firebase deploy --only ${only}`, { cwd: FUNCTIONS_DIR, stdio: 'inherit', shell: true, env: deployEnv });
  } catch (err) {
    console.error(`\n✖ Batch ${i + 1} failed (exit ${err.status ?? '?'}).`);
    if (i > 0) console.error(`  Deployed before it:\n${listBatches(0, i)}`);
    console.error(`  Not deployed, or only partly:\n${listBatches(i, batches.length)}`);
    console.error('  Re-run to deploy the rest.');
    process.exit(err.status || 1);
  }
  const tookSec = Math.round((Date.now() - t0) / 1000);
  console.log(`  batch ${i + 1} took ${tookSec}s`);
  if (tookSec > LONG_BATCH_SEC) {
    console.warn(`  Warning: that is long for ${batches[i].length} functions. The CLI hides quota waits as retries. If this keeps happening, use a smaller --chunk.`);
  }

  // Did anything rewrite lib while this batch was uploading? Then this batch,
  // or the next one, ships different code than the batches before it.
  if (!OPT.perBatchPredeploy && hashLib(FUNCTIONS_DIR) !== builtHash) {
    console.error(`\n✖ lib/, package.json or .env changed during batch ${i + 1}. Stopping.`);
    console.error('  THE FLEET IS SPLIT: the functions below run the build from the start of this run,');
    console.error(`  except batch ${i + 1}, which may have shipped either version.`);
    console.error(`  Returned:\n${listBatches(0, i + 1)}`);
    if (i < batches.length - 1) console.error(`  Not deployed:\n${listBatches(i + 1, batches.length)}`);
    console.error('  Something else is building in this tree. Stop it, then re-run the whole deploy.');
    process.exit(1);
  }

  if (i < batches.length - 1 && OPT.delaySec > 0) {
    console.log(`  waiting ${OPT.delaySec}s before the next batch (Gen2 quota: 60 writes / 60s)`);
    await sleep(OPT.delaySec * 1000);
  }
}

console.log('\n✓ Done. Verify nothing was silently skipped:  firebase functions:list');
