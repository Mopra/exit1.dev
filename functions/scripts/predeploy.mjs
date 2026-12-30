#!/usr/bin/env node
/**
 * predeploy.mjs: the functions predeploy hook in firebase.json.
 *
 * Two ways it runs:
 *
 * 1. A manual `firebase deploy`. No hash is set, so it lints, builds and runs
 *    the test suite. A failure stops the deploy. EXIT1_SKIP_TESTS=1 skips the
 *    tests, for emergencies.
 *
 * 2. From deploy-changed.mjs. That script has already linted, built and tested
 *    once, and passes the hash of what it built in EXIT1_PREBUILT_LIB_HASH. The
 *    hook only checks that lib still matches, so every batch uploads the same
 *    code without paying for lint and build again. On a mismatch it waits 3 s
 *    and looks once more (a file may be mid-write), then fails the batch.
 *
 * With --per-batch-predeploy that script passes no hash, so the hook lints and
 * builds in every batch. It sets EXIT1_TESTS_ALREADY_RAN=1 instead: the tests
 * ran once at the start of the run and are not repeated per batch.
 */

import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HASH_ENV, SKIP_TESTS_ENV, TESTS_RAN_ENV, hashLib } from './deploy-lib.mjs';

const FUNCTIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Does `functionsDir` still hold the build that `expected` was taken from?
 * Looks again once after `retryMs` before giving up.
 */
export async function verifyPrebuilt(functionsDir, expected, { retryMs = 3000, wait = sleep, log = console.log } = {}) {
  if (hashLib(functionsDir) === expected) return true;
  log(`predeploy: lib does not match the build this run started with. Looking again in ${retryMs / 1000}s.`);
  await wait(retryMs);
  return hashLib(functionsDir) === expected;
}

/**
 * Lint, build and test, as a manual deploy needs. Returns the commands it ran.
 *   skipTests        nobody ran the tests. Said loudly.
 *   testsAlreadyRan  deploy-changed.mjs ran them once before the first batch.
 */
export function fullPredeploy(functionsDir, { skipTests = false, testsAlreadyRan = false, run, log = console.log } = {}) {
  const exec = run ?? ((command) => execSync(command, { cwd: functionsDir, stdio: 'inherit' }));
  const ran = [];
  for (const command of ['npm run lint', 'npm run build']) {
    exec(command);
    ran.push(command);
  }
  if (skipTests) {
    log(`\n!!! ${SKIP_TESTS_ENV} is set: DEPLOYING WITHOUT RUNNING THE TEST SUITE. Emergencies only. !!!\n`);
  } else if (testsAlreadyRan) {
    log('predeploy: the tests ran once at the start of this run. Not running them again for this batch.');
  } else {
    exec('npm run test:built');
    ran.push('npm run test:built');
  }
  return ran;
}

async function main() {
  const expected = process.env[HASH_ENV];
  if (expected) {
    if (await verifyPrebuilt(FUNCTIONS_DIR, expected)) {
      console.log('predeploy: lib matches the build from the start of this run. Lint and build skipped.');
      return;
    }
    console.error('✖ predeploy: lib, package.json or .env changed since this run built it. This batch is not deployed.');
    console.error('  Something else is building in this tree. Stop it, then re-run the whole deploy.');
    process.exit(1);
  }
  try {
    fullPredeploy(FUNCTIONS_DIR, {
      skipTests: process.env[SKIP_TESTS_ENV] === '1',
      testsAlreadyRan: process.env[TESTS_RAN_ENV] === '1',
    });
  } catch (err) {
    console.error(`✖ predeploy failed (exit ${err.status ?? '?'}). Nothing is deployed.`);
    process.exit(err.status || 1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
