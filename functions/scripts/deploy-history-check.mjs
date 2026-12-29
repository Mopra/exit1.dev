#!/usr/bin/env node
/**
 * deploy-history-check.mjs: does the lib graph hold up on past commits?
 *
 * A manual check, not part of `npm test`: it builds each commit, about 25 s
 * apiece. Run it after changing the graph logic in deploy-lib.mjs.
 *
 * For each recent commit that touched functions/src it:
 *   1. exports that commit's functions/ folder to a temp folder (git archive,
 *      no worktree, the repo is not touched)
 *   2. builds it there with the repo's own node_modules, through a junction
 *   3. checks, for every source file, that the functions the lib graph selects
 *      are a subset of those the source graph selects
 *   4. checks that every edge the lib graph dropped is really absent from the
 *      emitted file: no string in it points at the dropped module
 *
 * Usage (from functions/):
 *   npm run test:deploy-history                 # last 5 commits
 *   npm run test:deploy-history -- --commits 12
 *   npm run test:deploy-history -- --tmp D:/some/folder
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildLibGraph,
  buildSourceGraph,
  loadTypescript,
  parseIndexExports,
  resolveSourceImport,
  selectTargets,
  stripComments,
} from './deploy-lib.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const COMMITS = Number(flag('--commits', '5'));
if (!Number.isInteger(COMMITS) || COMMITS < 1) {
  console.error('--commits needs a whole number above 0.');
  process.exit(1);
}

const REPO_ROOT = path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim());
const REAL_FUNCTIONS = path.join(REPO_ROOT, 'functions');
const REAL_MODULES = path.join(REAL_FUNCTIONS, 'node_modules');
const TSC = path.join(REAL_MODULES, 'typescript', 'bin', 'tsc');
const ts = loadTypescript();

const tmpParent = path.resolve(flag('--tmp', os.tmpdir()));
mkdirSync(tmpParent, { recursive: true });
const TMP = mkdtempSync(path.join(tmpParent, 'deploy-history-'));

const shas = execFileSync('git', ['log', '--format=%H %s', '-n', String(COMMITS), '--', 'functions/src'], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
}).trim().split('\n').filter(Boolean);

let junctionLeft = false;

/** Remove the junction itself, never what it points at, then the temp folder. */
function cleanUp(dir) {
  const link = path.join(dir, 'functions', 'node_modules');
  let isLink = false;
  try {
    isLink = lstatSync(link).isSymbolicLink();
  } catch {
    // no junction was made
  }
  if (isLink) rmdirSync(link);
  let stillThere = true;
  try {
    lstatSync(link);
  } catch {
    stillThere = false;
  }
  if (stillThere) {
    junctionLeft = true;
    throw new Error(`Could not remove the junction ${link}. Remove it by hand, then the folder.`);
  }
  rmSync(dir, { recursive: true, force: true });
}

function checkCommit(sha) {
  const dir = path.join(TMP, sha.slice(0, 10));
  mkdirSync(dir, { recursive: true });
  const tar = path.join(TMP, `${sha.slice(0, 10)}.tar`);
  execFileSync('git', ['archive', '-o', tar, sha, 'functions/src', 'functions/tsconfig.json', 'functions/package.json'], { cwd: REPO_ROOT });
  // Relative names and a cwd: GNU tar reads "C:" in a path as a remote host.
  execFileSync('tar', ['-xf', path.basename(tar), '-C', path.basename(dir)], { cwd: TMP });
  rmSync(tar);

  const functionsDir = path.join(dir, 'functions');
  symlinkSync(REAL_MODULES, path.join(functionsDir, 'node_modules'), 'junction');
  try {
    // Type errors are fine here (today's node_modules against old code). tsc still emits.
    const built = spawnSync(process.execPath, [TSC, '-p', functionsDir], { cwd: functionsDir, encoding: 'utf8' });
    const typeErrors = (built.stdout.match(/error TS/g) ?? []).length;

    const srcDir = path.join(functionsDir, 'src');
    const libDir = path.join(functionsDir, 'lib');
    const index = path.join(srcDir, 'index.ts');
    if (!existsSync(path.join(libDir, 'index.js'))) return { problems: ['the build emitted nothing'], typeErrors };

    const source = buildSourceGraph(srcDir, ts);
    const lib = buildLibGraph(functionsDir, ts, source);
    const fnToFile = parseIndexExports(readFileSync(index, 'utf8'), (spec) => resolveSourceImport(index, spec));
    const problems = [];
    const rel = (f) => path.relative(srcDir, f).split(path.sep).join('/');
    if (lib.orphans.length) problems.push(`orphans in a clean build: ${lib.orphans.map((f) => path.basename(f)).join(', ')}`);

    let fewer = 0;
    for (const file of source.files) {
      const pick = (graph) => selectTargets({ fnToFile, graph, indexFile: index, changed: [file] }).targets;
      const fromSource = new Set(pick(source));
      const fromLib = pick(lib);
      const extra = fromLib.filter((fn) => !fromSource.has(fn));
      if (extra.length) problems.push(`${rel(file)}: lib selects ${extra.length} functions that source does not (${extra.slice(0, 3).join(', ')})`);
      if (fromLib.length < fromSource.size) fewer++;
    }

    // Every dropped edge must be gone from the emitted file. This does not use
    // the import readers: it looks at every quoted relative path in the file.
    let dropped = 0;
    for (const [from, targets] of source.edges) {
      for (const to of targets) {
        if (lib.edges.get(from)?.has(to)) continue;
        dropped++;
        const libFile = path.join(libDir, path.relative(srcDir, from).replace(/\.tsx?$/, '.js'));
        if (!existsSync(libFile)) {
          problems.push(`${rel(from)}: no emitted file`);
          continue;
        }
        const wanted = path.join(libDir, path.relative(srcDir, to)).replace(/(\\|\/)index\.tsx?$/, '').replace(/\.tsx?$/, '');
        const code = stripComments(readFileSync(libFile, 'utf8'));
        for (const m of code.matchAll(/['"`](\.{1,2}\/[^'"`\n]*)['"`]/g)) {
          const pointsAt = path.resolve(path.dirname(libFile), m[1]).replace(/\.(js|cjs|mjs)$/, '').replace(/(\\|\/)index$/, '');
          if (pointsAt === wanted) problems.push(`${rel(from)} -> ${rel(to)}: dropped from the graph, but the emitted file still names it`);
        }
      }
    }
    return { problems, typeErrors, files: source.files.length, fns: fnToFile.size, fewer, dropped, reasons: lib.reasons };
  } finally {
    cleanUp(dir);
  }
}

let failed = 0;
try {
  for (const line of shas) {
    const [sha, ...subject] = line.split(' ');
    const t0 = Date.now();
    let result;
    try {
      result = checkCommit(sha);
    } catch (err) {
      result = { problems: [`could not check: ${err.message}`] };
    }
    const took = Math.round((Date.now() - t0) / 1000);
    const ok = result.problems.length === 0;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${sha.slice(0, 7)} ${subject.join(' ').slice(0, 60)}`);
    console.log(`     ${took}s, ${result.files ?? '?'} files, ${result.fns ?? '?'} functions, ${result.dropped ?? '?'} edges dropped as type-only, fewer functions for ${result.fewer ?? '?'} files, ${result.typeErrors ?? '?'} type errors`);
    if (result.reasons?.length) console.log(`     the lib graph would not be used on this commit: ${result.reasons.join('; ')}`);
    for (const p of result.problems) console.log(`     ${p}`);
  }
} finally {
  // Never delete through a junction that is still in place.
  if (junctionLeft) console.error(`Left ${TMP} in place: it still holds a junction to node_modules.`);
  else rmSync(TMP, { recursive: true, force: true });
}
if (!existsSync(path.join(REAL_MODULES, 'typescript', 'package.json'))) {
  console.error('functions/node_modules looks damaged after cleanup. Run npm install in functions/.');
  process.exit(2);
}
console.log(failed ? `\n${failed} of ${shas.length} commits failed.` : `\nAll ${shas.length} commits hold.`);
process.exit(failed ? 1 : 0);
