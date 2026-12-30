/**
 * deploy-changed.mjs from start to end, with a fake in place of firebase.
 *
 * Nothing here deploys. Every run carries --fake-firebase and
 * EXIT1_FIREBASE_BIN, in a temp repo that has no firebase.json, so even the
 * real firebase could not deploy from it. The home folder is a temp folder
 * too, so the lock of a real project is never touched. Temp files live in
 * DEPLOY_LIB_TEST_TMP, else in the system temp folder.
 *
 * The tests run side by side: each has its own repo, home folder and project id.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as safety from '../deploy-safety.mjs';

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_PARENT = process.env.DEPLOY_LIB_TEST_TMP || os.tmpdir();
mkdirSync(TMP_PARENT, { recursive: true });
const TMP = mkdtempSync(path.join(TMP_PARENT, 'deploy-e2e-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

const MIN = 60 * 1000;
const cases = [];
/** Collected here, started together at the end of the file. */
const e2eTest = (name, fn) => cases.push([name, fn]);

// A temp repo with five functions, npm scripts that do nothing but leave a
// trace, and a fake CLI behind --fake-firebase.
const FAKE_FIREBASE = `
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1'));
const scenario = existsSync(path.join(here, 'scenario.json')) ? JSON.parse(readFileSync(path.join(here, 'scenario.json'), 'utf8')) : {};
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(scenario.version ?? '15.12.0');
  process.exit(0);
}
const fns = args[args.indexOf('--only') + 1].split(',').map((t) => t.replace('functions:', ''));
const callsFile = path.join(here, 'calls.txt');
const first = !existsSync(callsFile) || readFileSync(callsFile, 'utf8').trim() === '';
appendFileSync(callsFile, fns.join('+') + '\\n');
if (scenario.editDuringCall) appendFileSync(path.join(here, '..', scenario.editDuringCall), '\\n// edited while a batch was going out\\n');
if (scenario.lockFile) {
  // What does the lock say while this call runs?
  appendFileSync(path.join(here, 'lock-seen.txt'), JSON.stringify(JSON.parse(readFileSync(scenario.lockFile, 'utf8')).childPid) + '\\n');
  if (scenario.stealLock && first) {
    writeFileSync(scenario.lockFile, JSON.stringify({ token: 'thief', pid: scenario.thiefPid, host: scenario.host, startedAtMs: Date.now(), touchedAtMs: Date.now(), command: 'another run', cwd: 'C:/thief' }));
  }
}
if (scenario.lockAfterMs && first) {
  // What does the lock say once this call has returned, while the script waits for the next batch?
  const code = 'setTimeout(() => { const fs = require("node:fs"); fs.appendFileSync(' + JSON.stringify(path.join(here, 'lock-between.txt')) + ', JSON.stringify(JSON.parse(fs.readFileSync(' + JSON.stringify(scenario.lockFile) + ', "utf8")).childPid) + String.fromCharCode(10)); }, ' + scenario.lockAfterMs + ')';
  spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore' }).unref();
}
if (scenario.hang) {
  // A call that is still talking to Google. It says which process it is, and stays.
  writeFileSync(path.join(here, 'fake-pid.txt'), String(process.pid));
  await new Promise((resolve) => setTimeout(resolve, 120000));
}
if (scenario.editLibAfterMs && first) {
  // After this call has returned, while the script waits for the next batch.
  const target = path.join(here, '..', 'lib', 'two.js');
  const code = 'setTimeout(() => require("node:fs").appendFileSync(' + JSON.stringify(target) + ', "// rebuilt by someone else"), ' + scenario.editLibAfterMs + ')';
  spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore' }).unref();
}
const failing = fns.filter((fn) => (scenario.quotaFail ?? []).includes(fn));
for (const fn of fns) {
  if ((scenario.quotaRetried ?? []).includes(fn)) {
    // The CLI ran into the quota, waited, tried again and got through.
    console.log('!  functions: Got "Quota Exceeded" error while trying to update projects/p/locations/us-central1/functions/' + fn + '. Waiting to retry...');
    console.log('+  functions[' + fn + '(us-central1)] Successful update operation.');
  } else if (failing.includes(fn)) {
    console.log('!  functions: Got "Quota Exceeded" error while trying to update projects/p/locations/us-central1/functions/' + fn + '. Waiting to retry...');
    console.log('!  functions:  failed to update function projects/p/locations/us-central1/functions/' + fn);
  } else {
    console.log('+  functions[' + fn + '(us-central1)] Successful update operation.');
  }
}
if (failing.length) {
  console.log('\\nFunctions deploy had errors with the following functions:' + failing.map((fn) => '\\n\\t' + fn + '(us-central1)').join(''));
  console.log('\\nExceeded maximum retries while deploying functions.');
  process.exit(2);
}
console.log('\\n+  Deploy complete!');
`;

const TRACE_STEP = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, '$1'));
const scenario = existsSync(path.join(here, 'scenario.json')) ? JSON.parse(readFileSync(path.join(here, 'scenario.json'), 'utf8')) : {};
const stepName = process.argv[2];
appendFileSync(path.join(here, 'steps.txt'), stepName + '\\n');
if (stepName === 'build') {
  // Stands in for tsc: one .js per source file.
  const src = path.join(here, '..', 'src');
  const lib = path.join(here, '..', 'lib');
  mkdirSync(lib, { recursive: true });
  for (const f of readdirSync(src)) writeFileSync(path.join(lib, f.replace(/\\.ts$/, '.js')), '// built from ' + f + '\\n' + readFileSync(path.join(src, f), 'utf8').length + '\\n');
}
// Another session saves a source file while this step runs, after lib was written.
if (scenario.saveDuring === stepName) appendFileSync(path.join(here, '..', 'src', 'two.ts'), '\\n// saved by another session during ' + stepName + '\\n');
const mode = existsSync(path.join(here, 'tests-mode.txt')) ? readFileSync(path.join(here, 'tests-mode.txt'), 'utf8').trim() : 'pass';
if (stepName === 'tests' && mode === 'fail') {
  console.error('1 test failed');
  process.exit(1);
}
`;

const TWO = (d, e) => `export const fnD = ${d};\nexport const fnE = ${e};\n`;
let fixtureCount = 0;

/** A temp repo, a temp home folder, and helpers to run deploy-changed.mjs in it. */
function e2e(name) {
  const repo = path.join(TMP, name);
  const home = path.join(TMP, `${name}-home`);
  const dir = path.join(repo, 'functions');
  const tools = path.join(dir, 'tools');
  const projectId = `fixture-${process.pid}-${++fixtureCount}`;
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(tools, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    path.join(dir, 'src', 'index.ts'),
    `declare const require: any;
function lazy<M>(load: () => M, names: readonly (keyof M & string)[]): void { void load; void names; }
lazy((): typeof import('./one') => require('./one'), ['fnA', 'fnB', 'fnC']);
lazy((): typeof import('./two') => require('./two'), ['fnD', 'fnE']);
`,
  );
  writeFileSync(path.join(dir, 'src', 'one.ts'), 'export const fnA = 1;\nexport const fnB = 2;\nexport const fnC = 3;\n');
  writeFileSync(path.join(dir, 'src', 'two.ts'), TWO(4, 5));
  writeFileSync(path.join(tools, 'fake-firebase.mjs'), FAKE_FIREBASE);
  writeFileSync(path.join(tools, 'step.mjs'), TRACE_STEP);
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture', scripts: { lint: 'node tools/step.mjs lint', build: 'node tools/step.mjs build', 'test:built': 'node tools/step.mjs tests' } }),
  );
  writeFileSync(path.join(repo, '.firebaserc'), JSON.stringify({ projects: { default: projectId } }));
  writeFileSync(path.join(repo, '.gitignore'), 'functions/lib/\nfunctions/tools/*.txt\nfunctions/tools/scenario.json\n*.local\n');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');

  const fakeBin = `"${process.execPath}" "${path.join(tools, 'fake-firebase.mjs')}"`;
  const lockFile = safety.lockPathFor(projectId, home);
  const scenario = (s) => writeFileSync(path.join(tools, 'scenario.json'), JSON.stringify({ lockFile, host: os.hostname(), ...s }));
  const lines = (file) => (existsSync(path.join(tools, file)) ? readFileSync(path.join(tools, file), 'utf8').trim().split('\n').filter(Boolean) : []);
  const script = path.join(SCRIPTS_DIR, 'deploy-changed.mjs');
  const envFor = (env) => ({ ...process.env, USERPROFILE: home, HOME: home, ...env });
  const spawnRun = (args, env) =>
    new Promise((resolve) => {
      const proc = spawn(process.execPath, [script, ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: envFor(env) });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => (stdout += d));
      proc.stderr.on('data', (d) => (stderr += d));
      proc.on('close', (status) => resolve({ status, text: `${stdout}\n${stderr}`, stderr }));
    });
  scenario({});
  return {
    repo,
    dir,
    tools,
    home,
    git,
    lockFile,
    gateFile: path.join(dir, safety.GATE_FILE_FAKE),
    resumeFile: path.join(dir, safety.RESUME_FILE_FAKE),
    scenario,
    lines,
    calls: () => lines('calls.txt'),
    count: (step) => lines('steps.txt').filter((l) => l === step).length,
    gateOk: () => safety.checkGate(dir, path.join(dir, safety.GATE_FILE_FAKE)).ok,
    /** A run against the fake. Every one carries --fake-firebase. */
    deploy: (...args) => spawnRun([...args, '--fake-firebase'], { EXIT1_FIREBASE_BIN: fakeBin }),
    /** A run with the variable but without the flag. Only ever called with --dry-run. */
    dryRunWithoutFlag: (...args) => spawnRun([...args, '--dry-run'], { EXIT1_FIREBASE_BIN: fakeBin }),
    /** The same run, not waited for: the test can kill it half way. */
    deployInBackground: (...args) =>
      spawn(process.execPath, [script, ...args, '--fake-firebase'], { cwd: dir, stdio: 'ignore', env: envFor({ EXIT1_FIREBASE_BIN: fakeBin }) }),
    /** A lock left by some other run, last touched `agoMs` ago. */
    foreignLock: (pid, extra = {}, agoMs = 0) => {
      mkdirSync(path.dirname(lockFile), { recursive: true });
      const at = Date.now() - agoMs;
      writeFileSync(lockFile, JSON.stringify({ token: 'other', pid, host: os.hostname(), startedAtMs: at, touchedAtMs: at, command: 'deploy-changed --all --yes', cwd: 'C:/elsewhere/functions', ...extra }));
    },
  };
}

const lastLine = (text) => text.trim().split('\n').pop();
const FAKE_LINE = /^!!! FAKE RUN \(--fake-firebase\): NOTHING WAS DEPLOYED\./;
const fakeLines = (run) => run.stderr.split('\n').filter((l) => FAKE_LINE.test(l)).length;

e2eTest('deploy-changed with a fake firebase: gate once, stamp, lock, quota stop, resume', async () => {
  const fx = e2e('e2e');
  const { dir, tools, lockFile, gateFile, resumeFile, scenario, lines, count, deploy } = fx;

  // 1. A clean run: the gate runs once, three calls go out, the lock is gone afterwards.
  let run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /CLI: {9}firebase-tools 15\.12\.0 \(cleared\)/);
  assert.match(run.text, /Gate: There is no gate stamp[\s\S]*Running lint, build and tests now\./);
  assert.match(run.text, /Gate passed\. Stamp written\./);
  assert.match(run.text, /Fake run finished: 5 functions in 3 batch\(es\)/);
  assert.match(run.text, /Timing\n {2}total: {4}\d+s\n {2}gate: {5}\d+s \(lint \d+s, build \d+s, tests \d+s\)\n {2}batches: {2}\d+s in 3 call\(s\)\n {4}batch 1: 2 functions, \d+s \(model 86s\)\n {4}batch 2: 2 functions[^\n]*\n {4}batch 3: 1 functions/);
  assert.deepEqual(fx.calls(), ['fnA+fnB', 'fnC+fnD', 'fnE']);
  assert.deepEqual([count('lint'), count('build'), count('tests')], [1, 1, 1], 'once per run, not once per call');
  assert.equal(existsSync(lockFile), false, 'lock released after a clean run');
  assert.equal(fx.gateOk(), true);
  // While a call runs the lock names it. Between calls it names nothing.
  assert.equal(lines('lock-seen.txt').length, 3);
  for (const seen of lines('lock-seen.txt')) assert.ok(Number.isInteger(JSON.parse(seen)), `the lock held the pid of the running call, got ${seen}`);

  // A fake run can never read as a real one, and leaves nothing a real run trusts.
  assert.match(lastLine(run.text), FAKE_LINE);
  assert.equal(fakeLines(run), 2, 'said at the start and again as the very last line');
  assert.doesNotMatch(run.text, /Exit code/);
  assert.doesNotMatch(run.text, /✓ Done/);
  assert.doesNotMatch(run.text, /firebase functions:list/);
  assert.equal(existsSync(path.join(dir, safety.GATE_FILE)), false, 'no stamp a real run would read');
  assert.equal(safety.checkGate(dir).ok, false);

  // 2. The same files again: the stamp matches, nothing is run twice.
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /Gate: lint, build and tests passed for exactly these files at .* Not running them again\./);
  assert.match(run.text, /gate: {5}0s \(stamp from /);
  assert.deepEqual([count('lint'), count('build'), count('tests')], [1, 1, 1]);
  assert.equal(fx.calls().length, 6);
  assert.match((await deploy('--all', '--dry-run')).text, /Gate: {8}passed for these files at .*\n {2}batch 1 \(5\): fnA, fnB, fnC, fnD, fnE/);

  // 3. A source edit makes the stamp stale: the gate runs again.
  writeFileSync(path.join(dir, 'src', 'two.ts'), TWO(40, 50));
  assert.equal(fx.gateOk(), false);
  assert.match((await deploy('--all', '--dry-run')).text, /Gate: {8}a real run runs lint, build and tests first/);
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /Gate: The gate stamp from .* is for other files[\s\S]*Running lint, build and tests now\./);
  assert.deepEqual([count('lint'), count('build'), count('tests')], [2, 2, 2]);

  // 4. Failing tests: no stamp for these files, no call to firebase, lock released.
  writeFileSync(path.join(dir, 'src', 'two.ts'), TWO(41, 51));
  writeFileSync(path.join(tools, 'tests-mode.txt'), 'fail');
  let callsBefore = fx.calls().length;
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /Tests failed \(exit 1\)\. Nothing was deployed\./);
  assert.equal(fx.calls().length, callsBefore, 'untested code never reaches firebase');
  assert.equal(fx.gateOk(), false);
  assert.equal(existsSync(lockFile), false, 'lock released after a failed gate');
  // --gate alone fails the same way, and cannot be told to skip the tests.
  run = await deploy('--gate');
  assert.equal(run.status, 1);
  assert.equal(fx.gateOk(), false);
  assert.match((await deploy('--gate', '--skip-tests')).text, /--gate runs lint, build and tests and deploys nothing/);
  writeFileSync(path.join(tools, 'tests-mode.txt'), 'pass');
  run = await deploy('--gate');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /Gate passed\. Nothing was deployed\./);
  assert.match(lastLine(run.text), FAKE_LINE);
  assert.equal(fakeLines(run), 2);
  assert.equal(fx.gateOk(), true);
  assert.equal(fx.calls().length, callsBefore, '--gate deploys nothing');
  const testsSoFar = count('tests');

  // 5. Quota in batch 2 of 3.
  scenario({ quotaFail: ['fnD'] });
  callsBefore = fx.calls().length;
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, safety.EXIT_QUOTA, run.text);
  assert.match(run.text, /\nExit code 4\. The exit codes are listed at the top of scripts\/deploy-changed\.mjs\.\n/);
  assert.match(lastLine(run.text), FAKE_LINE);
  assert.equal(fakeLines(run), 2);
  assert.equal(count('tests'), testsSoFar, 'the gate from --gate still counts');
  assert.deepEqual(fx.calls().slice(callsBefore), ['fnA+fnB', 'fnC+fnD'], 'batch 3 was not started');
  assert.match(run.text, /Stopped at batch 2 of 3: Google's write quota was hit \(exit 2\)/);
  assert.match(run.text, /Updated in this run, the new code is live:\n {4}batch 1 \(2\): fnA, fnB\n {4}batch 2 \(1\): fnC\n/);
  assert.match(run.text, /Failed, still on the old code:\n {4}batch 2 \(1\): fnD\n/);
  assert.match(run.text, /Not started:\n {4}batch 3 \(1\): fnE\n/);
  assert.match(run.text, /npm run deploy:changed -- --all --fake-firebase --chunk 20/);
  assert.match(run.text, /3 of 5 functions are live on the new code, 1 of 3 batch\(es\) finished/);
  assert.match(run.text, /batch 2: 2 functions, \d+s \(model 86s\), quota\n {4}1 batch\(es\) not started/);
  assert.match(run.text, /NOT EVERYTHING IS LIVE: 2 function\(s\) are still not deployed[^\n]*\n {4}fnD, fnE\n {2}To finish them: npm run deploy:changed -- --resume --chunk 20/);
  assert.deepEqual(safety.readResume(resumeFile).remaining, ['fnD', 'fnE']);
  assert.equal(existsSync(path.join(dir, safety.RESUME_FILE)), false, 'no resume list a real run would read');
  assert.equal(existsSync(lockFile), false, 'lock released after a quota stop');

  // 6. --resume deploys exactly what was left, in batches of 20 unless told otherwise.
  scenario({});
  callsBefore = fx.calls().length;
  assert.match((await deploy('--resume', '--dry-run')).text, /Deploy plan {2}\(2\/5 functions, 1 batch\(es\) of <=20\)[\s\S]*Reason: {6}--resume[\s\S]*batch 1 \(2\): fnD, fnE/);
  assert.match((await deploy('--resume', '--dry-run', '--chunk', '1')).text, /2 batch\(es\) of <=1\)/);
  run = await deploy('--resume', '--chunk', '20');
  assert.equal(run.status, 0, run.text);
  assert.deepEqual(fx.calls().slice(callsBefore), ['fnD+fnE']);
  assert.equal(existsSync(resumeFile), false, 'the list is gone once it is empty');
  assert.doesNotMatch(run.text, /NOT EVERYTHING IS LIVE/);
  assert.match((await deploy('--resume')).text, /There is no stopped run to resume/);

  // 6b. A resume after the code changed is refused, and the list stays.
  scenario({ quotaFail: ['fnE'] });
  assert.equal((await deploy('--all', '--chunk', '2')).status, 4);
  scenario({});
  writeFileSync(path.join(dir, 'src', 'one.ts'), 'export const fnA = 10;\nexport const fnB = 2;\nexport const fnC = 3;\n');
  callsBefore = fx.calls().length;
  run = await deploy('--resume', '--chunk', '20');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /The code changed since the run that stopped/);
  assert.equal(fx.calls().length, callsBefore);
  assert.deepEqual(safety.readResume(resumeFile).remaining, ['fnE']);
  assert.equal(existsSync(lockFile), false);

  // 7. A full clean run deploys fnE too, so now the list is empty and goes.
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 0, run.text);
  assert.equal(existsSync(resumeFile), false);

  // 7b. Google answers with its quota, the CLI retries and gets through. Everything
  // is live, nothing is left to resume, and still the run does not exit 0:
  // whoever started it must hear that the limit was reached.
  scenario({ quotaRetried: ['fnE'] });
  callsBefore = fx.calls().length;
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 4, run.text);
  assert.deepEqual(fx.calls().slice(callsBefore), ['fnA+fnB', 'fnC+fnD', 'fnE'], 'all three calls went out');
  assert.match(run.text, /Google's write quota was hit/);
  assert.match(run.text, /5 of 5 functions are live on the new code/);
  assert.match(run.text, /--chunk 20/);
  assert.doesNotMatch(run.text, /NOT EVERYTHING IS LIVE/);
  assert.match(run.text, /Exit code 4\./);
  assert.equal(existsSync(resumeFile), false, 'that batch counts as live');
  // In batch 2 of 3 the run stops there: batch 2 is live, batch 3 waits on the list.
  scenario({ quotaRetried: ['fnC'] });
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 4, run.text);
  assert.deepEqual(safety.readResume(resumeFile).remaining, ['fnE']);
  scenario({});
  run = await deploy('--resume');
  assert.equal(run.status, 0, run.text);
  assert.equal(existsSync(resumeFile), false);

  // 8. A file changes while batch 1 goes out: batch 2 is refused, because the stamp no longer fits.
  scenario({ editDuringCall: 'src/two.ts' });
  callsBefore = fx.calls().length;
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, safety.EXIT_NOT_ALL_LIVE, run.text);
  assert.match(run.text, /NOT EVERYTHING IS LIVE: 3 function\(s\)[\s\S]*Exit code 3\./);
  assert.deepEqual(fx.calls().slice(callsBefore), ['fnA+fnB']);
  assert.match(run.text, /Stopped at batch 2 of 3: The gate stamp from .* is for other files.* Untested code is not deployed\./);
  assert.match(run.text, /Not started:\n {4}batch 2 \(2\): fnC, fnD\n {4}batch 3 \(1\): fnE/);
  assert.equal(existsSync(lockFile), false);

  // 9. A CLI version that was not cleared stops the run before anything else.
  scenario({ version: '15.27.0' });
  callsBefore = fx.calls().length;
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /firebase-tools 15\.27\.0 has not been cleared for this script/);
  assert.equal(fx.calls().length, callsBefore);
});

e2eTest('deploy-changed: a clean run takes off the resume list only what it deployed itself', async () => {
  const fx = e2e('e2e-resume');
  const { dir, resumeFile, scenario, deploy } = fx;

  // A full run stops in batch 1: fnB went out, fnA did not, the rest never started.
  scenario({ quotaFail: ['fnA'] });
  let run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 4, run.text);
  assert.deepEqual(safety.readResume(resumeFile).remaining, ['fnA', 'fnC', 'fnD', 'fnE']);
  const stoppedHash = safety.readResume(resumeFile).libHash;

  // Then an ordinary run for an edit to two.ts. It selects fnD and fnE only, and it finishes clean.
  scenario({});
  writeFileSync(path.join(dir, 'src', 'two.ts'), TWO(44, 55));
  const before = fx.calls().length;
  run = await deploy('--graph', 'source');
  assert.equal(run.status, 3, `its own work went through, but exit 0 would say everything is live: ${run.text}`);
  assert.match(run.text, /Fake run finished: 2 functions in 1 batch/);
  assert.match(run.text, /Exit code 3\./);
  assert.match(run.text, /Deploy plan {2}\(2\/5 functions/);
  assert.deepEqual(fx.calls().slice(before), ['fnD+fnE']);
  assert.match(run.text, /This run takes off that list only what it deploys itself\./);

  // fnA and fnC are still not deployed: the list keeps them, and the run ends by saying so.
  const left = safety.readResume(resumeFile);
  assert.deepEqual(left.remaining, ['fnA', 'fnC']);
  assert.equal(left.libHash, stoppedHash, 'still tied to the build of the run that stopped');
  const tail = run.text.slice(run.text.indexOf('Timing'));
  assert.match(tail, /NOT EVERYTHING IS LIVE: 2 function\(s\) are still not deployed[^\n]*\n {4}fnA, fnC\n/);
  assert.match(tail, /They are left from the run that stopped at .*, and this run did not deploy them\./);
  assert.match(tail, /another build than the one on disk, so --resume refuses[\s\S]*npm run deploy:changed -- --all --fake-firebase --chunk 20/);

  // --resume refuses (another build), and takes nothing off the list.
  run = await deploy('--resume');
  assert.equal(run.status, 1, run.text);
  assert.deepEqual(safety.readResume(resumeFile).remaining, ['fnA', 'fnC']);

  // The whole run again deploys them, and only then is the list gone.
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 0, run.text);
  assert.equal(existsSync(resumeFile), false);
  assert.doesNotMatch(run.text, /NOT EVERYTHING IS LIVE/);
});

e2eTest('deploy-changed: a file saved during the gate means no stamp and no deploy, and an old lib is not reused', async () => {
  const fx = e2e('e2e-gate');
  const { dir, scenario, count, deploy } = fx;

  for (const stepName of ['build', 'tests']) {
    // Another session saves src/two.ts while this step runs. lib was built before the save.
    scenario({ saveDuring: stepName });
    for (const args of [['--all', '--chunk', '2'], ['--gate']]) {
      const run = await deploy(...args);
      assert.equal(run.status, 1, `${stepName} ${args}: ${run.text}`);
      assert.match(run.text, /Files changed during the gate[\s\S]*No stamp written, nothing was deployed\./);
      assert.equal(fx.gateOk(), false, `no stamp after a save during ${stepName}`);
      assert.deepEqual(fx.calls(), [], 'nothing reached firebase');
      assert.equal(existsSync(fx.lockFile), false);
    }
  }
  // The same save under --skip-tests, where only lint and build run.
  scenario({ saveDuring: 'build' });
  let run = await deploy('--all', '--chunk', '2', '--skip-tests');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /Files changed during the gate/);
  assert.deepEqual(fx.calls(), []);

  // A quiet tree: the gate passes.
  scenario({});
  run = await deploy('--gate');
  assert.equal(run.status, 0, run.text);
  assert.equal(fx.gateOk(), true);
  const tests = count('tests');

  // The stamp matches, but lib/two.js is older than src/two.ts: not reused.
  const future = new Date(Date.now() + 60_000);
  utimesSync(path.join(dir, 'src', 'two.ts'), future, future);
  assert.equal(fx.gateOk(), true, 'the bytes are the same, so the hash still matches');
  run = await deploy('--all', '--chunk', '5');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /Gate: lib is older than 1 source file\(s\) \(two\.ts\), so it may not be built from them\. Running lint, build and tests now\./);
  assert.equal(count('tests'), tests + 1);
});

const waitFor = async (what, ms = 20000) => {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    if (what()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

e2eTest('deploy-changed killed hard in the middle of a firebase call: the next run refuses at once, and takes over after the quiet time', async () => {
  const fx = e2e('e2e-kill');
  const { lockFile, scenario, deploy } = fx;
  const pidFile = path.join(fx.tools, 'fake-pid.txt');

  // The gate passes, batch 1 goes out, and the call hangs as a real one does while Google works.
  scenario({ hang: true });
  const first = fx.deployInBackground('--all', '--chunk', '2');
  let callPid = null;
  try {
    assert.equal(await waitFor(() => existsSync(pidFile) && Number.isInteger(safety.readLock(lockFile)?.childPid)), true, 'the call never started');
    callPid = Number(readFileSync(pidFile, 'utf8'));
    const held = safety.readLock(lockFile);
    assert.equal(held.pid, first.pid);

    // Task Manager, taskkill /F, a wrapper that ends the process: no handler runs.
    const gone = new Promise((resolve) => first.once('exit', resolve));
    first.kill('SIGKILL');
    await gone;
    assert.equal(existsSync(lockFile), true, 'nobody removed the lock');

    if (process.platform === 'win32') {
      // This is the case pids cannot settle. deploy-changed starts firebase
      // through a shell: the pid in the lock is cmd.exe, which Windows ends
      // together with the script. The process under it lives on.
      assert.equal(await waitFor(() => !safety.isPidAlive(held.childPid), 5000), true, 'the cmd.exe wrapper is gone');
      assert.equal(safety.isPidAlive(callPid), true, 'the call itself outlived the script, and no pid in the lock names it');
    }

    // A second run, started right away. It must not deploy next to that call.
    scenario({});
    const callsBefore = fx.calls().length;
    const second = await deploy('--all', '--chunk', '2');
    assert.equal(second.status, 1, second.text);
    assert.match(second.text, /Another deploy of this Firebase project holds the lock/);
    assert.match(second.text, new RegExp(`Held by: pid ${first.pid} on `));
    if (process.platform === 'win32') {
      assert.match(second.text, /That script is gone and did not release the lock[\s\S]*Wait 3\d\d s more: a lock like this may be taken over after 6 quiet minutes/);
    }
    assert.ok(second.text.includes(`Its contents: {"token":"${held.token}"`), second.text);
    assert.equal(fx.calls().length, callsBefore, 'no call went out');
    assert.equal(safety.readLock(lockFile).token, held.token);
  } finally {
    first.kill('SIGKILL');
    const left = safety.readLock(lockFile)?.childPid;
    if (Number.isInteger(left)) safety.killTree(left);
    if (callPid) safety.killTree(callPid);
  }

  // The same lock once it has been quiet for 7 minutes. Nobody touched it since the kill: the heartbeat died with the script.
  const left = safety.readLock(lockFile);
  assert.ok(Date.now() - left.touchedAtMs < MIN);
  writeFileSync(lockFile, JSON.stringify({ ...left, touchedAtMs: left.touchedAtMs - 7 * MIN }));
  const third = await deploy('--all', '--chunk', '2');
  assert.equal(third.status, 0, third.text);
  assert.match(third.text, new RegExp(`Note: took over a stale deploy lock \\(pid ${first.pid} is not running and the lock has been quiet for 7 min\\)`));
  assert.match(third.text, /Nobody released that lock[\s\S]*firebase functions:list/);
  assert.equal(existsSync(lockFile), false);
});

e2eTest('deploy-changed: the lock stops a second run and --gate, a stolen lock stops the next batch', async () => {
  const fx = e2e('e2e-lock');
  const { dir, lockFile, scenario, lines, deploy } = fx;
  assert.ok(lockFile.startsWith(fx.home), 'the lock is in the home folder, not in the checkout');
  assert.match(path.basename(lockFile), /^lock-fixture-\d+-\d+\.json$/, 'and it is named after the Firebase project');

  // A live lock, and a tree whose stamp does not match: a run that went on past the lock would lint.
  fx.foreignLock(process.pid);
  for (const args of [['--all', '--chunk', '2'], ['--gate'], ['--all', '--skip-tests']]) {
    const run = await deploy(...args);
    assert.equal(run.status, 1, `${args}: ${run.text}`);
    assert.match(run.text, new RegExp(`Another deploy of this Firebase project holds the lock[\\s\\S]*Held by: pid ${process.pid} on `));
    assert.match(run.text, /command "deploy-changed --all --yes", in C:\/elsewhere\/functions/);
    assert.match(run.text, /if you are sure no deploy and no firebase call runs, delete that file by hand/);
    assert.match(run.text, /Its contents: \{"token":"other"/);
    assert.deepEqual(lines('steps.txt'), [], `${args}: nothing was linted, built or tested`);
    assert.deepEqual(fx.calls(), []);
    assert.equal(safety.readLock(lockFile).token, 'other', 'the refused run left the lock alone');
  }
  assert.match((await deploy('--all', '--dry-run')).text, /5\/5 functions/, 'a dry run needs no lock');

  // The script of that lock is gone, but the call it recorded still runs: refused, with the pid of the call.
  const gonePid = spawnSync(process.execPath, ['-e', '']).pid;
  fx.foreignLock(gonePid, { childPid: process.pid });
  let run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, new RegExp(`That script is gone, but the call it started \\(pid ${process.pid}\\) still runs`));
  assert.deepEqual(lines('steps.txt'), []);

  // Both pids gone, last touched 2 minutes ago: refused, with the time left.
  fx.foreignLock(gonePid, { childPid: gonePid }, 2 * MIN);
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /did not release the lock[\s\S]*Wait 2[34]\d s more: a lock like this may be taken over after 6 quiet minutes/);
  assert.deepEqual(lines('steps.txt'), []);
  assert.equal(safety.readLock(lockFile).token, 'other');

  // Quiet for 7 minutes: taken over with a note, and the run goes through.
  fx.foreignLock(gonePid, { childPid: gonePid }, 7 * MIN);
  run = await deploy('--all', '--chunk', '3');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, new RegExp(`Note: took over a stale deploy lock \\(pid ${gonePid} is not running and the lock has been quiet for 7 min\\)`));
  assert.match(run.text, /Nobody released that lock, so that run did not end cleanly\. Check what it left: firebase functions:list/);
  assert.equal(existsSync(lockFile), false);

  // While a call runs the lock names it. Once the call has returned it names nothing.
  scenario({ lockAfterMs: 1200 });
  writeFileSync(path.join(fx.tools, 'lock-seen.txt'), '');
  writeFileSync(path.join(fx.tools, 'calls.txt'), '');
  run = await deploy('--all', '--chunk', '3', '--delay', '3');
  assert.equal(run.status, 0, run.text);
  assert.equal(lines('lock-seen.txt').length, 2);
  for (const seen of lines('lock-seen.txt')) assert.ok(Number.isInteger(JSON.parse(seen)), seen);
  assert.deepEqual(lines('lock-between.txt'), ['null'], 'between two calls no pid is left in the lock');

  // Another run takes the lock over while batch 1 is out: batch 2 must not start.
  scenario({ stealLock: true, thiefPid: process.pid });
  writeFileSync(path.join(fx.tools, 'calls.txt'), '');
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 3, run.text);
  assert.deepEqual(fx.calls(), ['fnA+fnB'], 'no call after the lock was lost');
  assert.match(run.text, /Stopped at batch 2 of 3: This run no longer holds the deploy lock\. Another run took it over\./);
  assert.equal(safety.readLock(lockFile).token, 'thief', 'and it does not remove a lock that is not its own');
  rmSync(lockFile);

  // Without a project id there is no telling which lock to take.
  scenario({});
  writeFileSync(path.join(fx.repo, '.firebaserc'), '{}');
  run = await deploy('--all', '--chunk', '2');
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /Cannot read the default project id from \.firebaserc/);
  assert.equal(existsSync(path.join(dir, '.deploy-lock.local')), false);
});

e2eTest('deploy-changed --skip-tests: loud at both ends, no stamp, and lib is still watched between batches', async () => {
  const fx = e2e('e2e-skip');
  const { scenario, count, deploy } = fx;

  let run = await deploy('--all', '--chunk', '2', '--skip-tests');
  assert.equal(run.status, 0, run.text);
  assert.match(run.text, /!!! --skip-tests: DEPLOYING WITHOUT RUNNING THE TEST SUITE\. Emergencies only\. No gate stamp is written\. !!!/);
  assert.match(run.text.slice(run.text.indexOf('Fake run finished')), /!!! This run used --skip-tests: what it deployed was NOT tested\. !!!/);
  assert.match(run.text, /gate: {5}\d+s \(lint \d+s, build \d+s, tests SKIPPED\)/);
  assert.deepEqual([count('lint'), count('build'), count('tests')], [1, 1, 0]);
  assert.equal(fx.calls().length, 3);
  assert.equal(fx.gateOk(), false, 'untested code gets no stamp');
  assert.equal(existsSync(fx.gateFile), false);
  // So the next run without the flag runs the tests.
  run = await deploy('--all', '--chunk', '5');
  assert.equal(run.status, 0, run.text);
  assert.equal(count('tests'), 1);
  assert.doesNotMatch(run.text, /skip-tests/);

  // lib is rewritten after batch 1 has come back, while the run waits for batch 2.
  writeFileSync(path.join(fx.dir, 'src', 'two.ts'), TWO(7, 8)); // a new stamp is needed, so --skip-tests counts
  writeFileSync(path.join(fx.tools, 'calls.txt'), '');
  scenario({ editLibAfterMs: 2500 });
  run = await deploy('--all', '--chunk', '2', '--skip-tests', '--delay', '6');
  assert.equal(run.status, 3, run.text);
  assert.deepEqual(fx.calls(), ['fnA+fnB']);
  assert.match(run.text, /Stopped at batch 2 of 3: lib, package\.json or \.env changed since this run built them\./);
  assert.doesNotMatch(run.text, /THE FLEET IS SPLIT/, 'the change came after batch 1 was checked');
});

e2eTest('EXIT1_FIREBASE_BIN counts only together with --fake-firebase', async () => {
  assert.deepEqual(safety.firebaseCommand({ fakeFlag: false, envBin: undefined }), { command: 'firebase', fake: false, error: null, warning: null });
  const ignored = safety.firebaseCommand({ fakeFlag: false, envBin: 'node fake.mjs' });
  assert.deepEqual([ignored.command, ignored.fake], ['firebase', false], 'the variable alone changes nothing');
  assert.match(ignored.warning, /EXIT1_FIREBASE_BIN is set but IGNORED/);
  assert.deepEqual(safety.firebaseCommand({ fakeFlag: true, envBin: 'node fake.mjs' }), { command: 'node fake.mjs', fake: true, warning: null, error: null });
  assert.match(safety.firebaseCommand({ fakeFlag: true, envBin: '' }).error, /--fake-firebase needs EXIT1_FIREBASE_BIN/);

  const fx = e2e('e2e-seam');
  const plain = await fx.dryRunWithoutFlag('--all');
  assert.match(plain.text, /EXIT1_FIREBASE_BIN is set but IGNORED[\s\S]*This run uses the real firebase\./);
  assert.doesNotMatch(plain.text, /FAKE RUN/);
  const fake = await fx.deploy('--all', '--dry-run');
  assert.match(fake.text, /FAKE RUN \(--fake-firebase\)/);
  assert.doesNotMatch(fake.text, /IGNORED/);
});

describe('deploy-changed.mjs with a fake firebase', { concurrency: true }, () => {
  for (const [name, fn] of cases) test(name, fn);
});
