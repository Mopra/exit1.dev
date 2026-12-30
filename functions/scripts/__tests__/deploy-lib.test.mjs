/**
 * Tests for the deploy tooling (deploy-lib.mjs, predeploy.mjs).
 *
 * Nothing here deploys, and nothing writes to functions/src or functions/lib.
 * Fixtures are built in a temp folder (DEPLOY_LIB_TEST_TMP, else the system
 * temp folder). The real tree is only read.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CHUNK_DEFAULT,
  astImports,
  buildLibGraph,
  buildSourceGraph,
  edgeList,
  hashLib,
  libFreshness,
  loadTypescript,
  parseArgs,
  parseIndexExports,
  regexSpecs,
  resolveSourceImport,
  selectTargets,
  toBatches,
} from '../deploy-lib.mjs';
import * as lib from '../deploy-lib.mjs';
import { fullPredeploy, verifyPrebuilt } from '../predeploy.mjs';

const ts = loadTypescript();
const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_FUNCTIONS = path.resolve(SCRIPTS_DIR, '..');

const TMP_PARENT = process.env.DEPLOY_LIB_TEST_TMP || os.tmpdir();
mkdirSync(TMP_PARENT, { recursive: true });
const TMP = mkdtempSync(path.join(TMP_PARENT, 'deploy-lib-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

// ---- fixture helpers -----------------------------------------------------

const LAZY_HELPER = `
declare const require: any;
function lazy<M>(load: () => M, names: readonly (keyof M & string)[]): void { void load; void names; }
`;

/** Write a small functions folder and build it with the real compiler settings. */
function makeFixture(name, files, { build = true, tsconfig = {} } = {}) {
  const dir = path.join(TMP, name);
  const srcDir = path.join(dir, 'src');
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(srcDir, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  writeFileSync(path.join(dir, 'package.json'), '{ "name": "fixture" }\n');
  writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'lib', ...tsconfig } }));
  if (build) {
    const program = ts.createProgram(
      Object.keys(files).filter((f) => f.endsWith('.ts')).map((f) => path.join(srcDir, f)),
      {
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        outDir: path.join(dir, 'lib'),
        rootDir: srcDir,
        skipLibCheck: true,
        noLib: true, // type errors do not stop the emit, and this keeps the fixtures fast
        types: [],
      },
    );
    program.emit();
  }
  const index = path.join(srcDir, 'index.ts');
  const source = buildSourceGraph(srcDir, ts);
  const lib = build ? buildLibGraph(dir, ts, source) : null;
  const fnToFile = existsSync(index)
    ? parseIndexExports(readFileSync(index, 'utf8'), (spec) => resolveSourceImport(index, spec))
    : new Map();
  const pick = (graph, ...changed) =>
    selectTargets({ fnToFile, graph, indexFile: index, changed: changed.map((f) => path.join(srcDir, f)) }).targets;
  const has = (map, from, to) => !!map.get(path.join(srcDir, from))?.has(path.join(srcDir, to));
  return { dir, srcDir, index, source, lib, fnToFile, pick, has };
}

const EDGE_FILES = {
  'index.ts': `
import './init';
${LAZY_HELPER}
export { fnInit } from './init';
lazy((): typeof import('./typeuser') => require('./typeuser'), ['fnType']);
lazy((): typeof import('./enumuser') => require('./enumuser'), ['fnEnum']);
lazy((): typeof import('./side') => require('./side'), ['fnSide']);
lazy((): typeof import('./barreluser') => require('./barreluser'), ['fnBarrel']);
lazy((): typeof import('./dyn') => require('./dyn'), ['fnDyn']);
lazy((): typeof import('./lazyreq') => require('./lazyreq'), ['fnLazy']);
lazy((): typeof import('./alone') => require('./alone'), [
  'fnAlone', // a comment in the list
  'fnAlone2',
]);
`,
  'init.ts': `import { boot } from './boot';\nboot();\nexport const fnInit = 1;\n`,
  'boot.ts': `export function boot(): void {}\n`,
  'shapes.ts': `export interface Shape { n: number }\nexport enum Color { Red = 'red' }\nexport const K = 1;\n`,
  'typeuser.ts': `import { Shape } from './shapes';\nexport const fnType = (s: Shape) => s.n;\n`,
  'enumuser.ts': `import { Color } from './shapes';\nexport const fnEnum = () => Color.Red;\n`,
  'effects.ts': `export const loaded = true;\n`,
  'side.ts': `import './effects';\nexport const fnSide = 1;\n`,
  'barrel.ts': `export { K } from './shapes';\n`,
  'barreluser.ts': `import { K } from './barrel';\nexport const fnBarrel = () => K;\n`,
  'dyn.ts': `export const fnDyn = async () => (await import('./effects.js')).loaded;\n`,
  'lazyreq.ts': `declare const require: any;\nexport const fnLazy = () => require('./effects').loaded;\n`,
  'alone.ts': `export const fnAlone = 1;\nexport const fnAlone2 = 2;\n`,
};

// ---- graph edges on fixtures ---------------------------------------------

test('fixture index parses: re-export, lazy exports, comments in the name list', () => {
  const fx = makeFixture('edges-index', EDGE_FILES, { build: false });
  assert.deepEqual(
    [...fx.fnToFile.keys()].sort(),
    ['fnAlone', 'fnAlone2', 'fnBarrel', 'fnDyn', 'fnEnum', 'fnInit', 'fnLazy', 'fnSide', 'fnType'],
  );
  assert.equal(fx.fnToFile.get('fnAlone2'), path.join(fx.srcDir, 'alone.ts'));
});

test('lib graph: an import used only as a type gives no edge', () => {
  const fx = makeFixture('edges', EDGE_FILES);
  assert.deepEqual(fx.lib.reasons, []);
  assert.deepEqual(fx.lib.orphans, []);
  assert.equal(fx.has(fx.source.edges, 'typeuser.ts', 'shapes.ts'), true, 'source graph sees the type import');
  assert.equal(fx.has(fx.lib.edges, 'typeuser.ts', 'shapes.ts'), false, 'lib graph does not');
  assert.ok(fx.pick(fx.source, 'shapes.ts').includes('fnType'));
  assert.ok(!fx.pick(fx.lib, 'shapes.ts').includes('fnType'));
});

test('lib graph: enum import, side-effect import, re-export, import() and lazy require each give an edge', () => {
  const fx = makeFixture('edges2', EDGE_FILES);
  assert.equal(fx.has(fx.lib.edges, 'enumuser.ts', 'shapes.ts'), true, 'enum');
  assert.equal(fx.has(fx.lib.edges, 'side.ts', 'effects.ts'), true, 'side effect');
  assert.equal(fx.has(fx.lib.edges, 'barrel.ts', 'shapes.ts'), true, 're-export');
  assert.equal(fx.has(fx.lib.edges, 'dyn.ts', 'effects.ts'), true, 'import()');
  assert.equal(fx.has(fx.lib.edges, 'lazyreq.ts', 'effects.ts'), true, 'lazy require');
  assert.deepEqual(fx.pick(fx.lib, 'shapes.ts'), ['fnBarrel', 'fnEnum']);
  assert.deepEqual(fx.pick(fx.lib, 'effects.ts'), ['fnDyn', 'fnLazy', 'fnSide']);
  assert.deepEqual(fx.pick(fx.lib, 'alone.ts'), ['fnAlone', 'fnAlone2']);
  // Eager means "loads when the file loads". A require inside a function does not.
  assert.equal(fx.has(fx.lib.eagerEdges, 'side.ts', 'effects.ts'), true);
  assert.equal(fx.has(fx.lib.eagerEdges, 'dyn.ts', 'effects.ts'), false);
  assert.equal(fx.has(fx.lib.eagerEdges, 'lazyreq.ts', 'effects.ts'), false);
});

test('source graph: a side-effect import gives an edge', () => {
  const fx = makeFixture('edges3', EDGE_FILES, { build: false });
  assert.equal(fx.has(fx.source.edges, 'side.ts', 'effects.ts'), true);
  assert.deepEqual(regexSpecs(`import './a';\nimport "./b.js";`).sort(), ['./a', './b.js']);
});

test('a file loaded on every cold start selects all functions, in both graphs', () => {
  const fx = makeFixture('cold', EDGE_FILES);
  const all = [...fx.fnToFile.keys()].sort();
  for (const graph of [fx.lib, fx.source]) {
    assert.deepEqual(fx.pick(graph, 'init.ts'), all);
    assert.deepEqual(fx.pick(graph, 'boot.ts'), all);
    assert.ok(fx.pick(graph, 'effects.ts').length < all.length);
  }
});

test('cold start also follows a lazy import inside the eager chain', () => {
  const fx = makeFixture('cold-lazy', {
    'index.ts': `import './init';\n${LAZY_HELPER}\nlazy((): typeof import('./alone') => require('./alone'), ['fnAlone']);\n`,
    'init.ts': `export async function later() { return (await import('./deep.js')).deep; }\nvoid later();\n`,
    'deep.ts': `export const deep = 1;\n`,
    'alone.ts': `export const fnAlone = 1;\n`,
  });
  assert.deepEqual(fx.pick(fx.lib, 'deep.ts'), ['fnAlone']);
});

test('re-export flip: tsc drops a type re-export, the graph keeps the edge', () => {
  const fx = makeFixture('reexport', {
    'index.ts': `${LAZY_HELPER}
lazy((): typeof import('./user1') => require('./user1'), ['fnUser1']);
lazy((): typeof import('./user2') => require('./user2'), ['fnUser2']);
lazy((): typeof import('./user3') => require('./user3'), ['fnUser3']);
lazy((): typeof import('./other') => require('./other'), ['fnOther']);
`,
    'b.ts': `export interface Thing { n: number }\n`,
    'a1.ts': `export { Thing } from './b';\nexport const help1 = 1;\n`,
    'a2.ts': `import { Thing } from './b';\nexport { Thing };\nexport const help2 = 2;\n`,
    'a3.ts': `import type { Thing } from './b';\nexport type { Thing };\nexport const help3 = 3;\n`,
    'user1.ts': `import { help1 } from './a1';\nexport const fnUser1 = () => help1;\n`,
    'user2.ts': `import { help2 } from './a2';\nexport const fnUser2 = () => help2;\n`,
    'user3.ts': `import { help3 } from './a3';\nexport const fnUser3 = () => help3;\n`,
    'other.ts': `export const fnOther = 1;\n`,
  });
  // The fixture does exercise the case: the emitted files hold no require of ./b.
  for (const a of ['a1.ts', 'a2.ts', 'a3.ts']) {
    assert.equal(fx.has(fx.lib.regexEdges, a, 'b.ts'), false, `${a}: regex sees no edge in lib`);
    assert.equal(fx.has(fx.lib.astEdges, a, 'b.ts'), false, `${a}: parser sees no edge in lib`);
  }
  assert.equal(fx.has(fx.lib.edges, 'a1.ts', 'b.ts'), true, 'export { } from');
  assert.equal(fx.has(fx.lib.edges, 'a2.ts', 'b.ts'), true, 'import then export { }');
  // `export type` can never emit a require, so it is not kept.
  assert.equal(fx.has(fx.lib.edges, 'a3.ts', 'b.ts'), false, 'export type');
  assert.deepEqual(fx.pick(fx.lib, 'b.ts'), ['fnUser1', 'fnUser2']);
  assert.deepEqual(fx.pick(fx.source, 'b.ts'), ['fnUser1', 'fnUser2', 'fnUser3']);
});

test('moving foo.ts to foo/index.ts selects its importers', () => {
  const fx = makeFixture('move', {
    'index.ts': `${LAZY_HELPER}
lazy((): typeof import('./user') => require('./user'), ['fnUser']);
lazy((): typeof import('./other') => require('./other'), ['fnOther']);
`,
    'foo/index.ts': `export const foo = 1;\n`,
    'user.ts': `import { foo } from './foo';\nexport const fnUser = () => foo;\n`,
    'other.ts': `export const fnOther = 1;\n`,
  });
  for (const graph of [fx.lib, fx.source]) {
    assert.deepEqual(fx.pick(graph, 'foo/index.ts'), ['fnUser']);
    // git reports the old path as deleted and the new one as added. A path that
    // is gone has no node in the graph, so it selects every function.
    assert.deepEqual(fx.pick(graph, 'foo.ts', 'foo/index.ts'), ['fnOther', 'fnUser']);
  }
});

test('a changed source path that is gone from disk selects every function', () => {
  const fx = makeFixture('gone', {
    'index.ts': `${LAZY_HELPER}
lazy((): typeof import('./user') => require('./user'), ['fnUser']);
lazy((): typeof import('./other') => require('./other'), ['fnOther']);
`,
    'user.ts': `export const fnUser = 1;\n`,
    'other.ts': `export const fnOther = 1;\n`,
  });
  for (const graph of [fx.lib, fx.source]) {
    assert.deepEqual(fx.pick(graph, 'deleted.ts'), ['fnOther', 'fnUser']);
    assert.deepEqual(fx.pick(graph, 'sub/renamed-away.ts', 'user.ts'), ['fnOther', 'fnUser']);
    // A deleted test file is not source the graphs read.
    assert.deepEqual(fx.pick(graph, '__tests__/old.test.ts'), []);
  }
  const sel = selectTargets({ fnToFile: fx.fnToFile, graph: fx.lib, indexFile: fx.index, changed: [path.join(fx.srcDir, 'deleted.ts')] });
  assert.equal(sel.all, true);
  assert.equal(sel.missing, path.join(fx.srcDir, 'deleted.ts'));
});

test('a require inside a function of index counts as loaded on cold start, unless it sits in lazy()', () => {
  const fx = makeFixture('index-hidden', {
    'index.ts': `${LAZY_HELPER}
function warm() { return require('./hidden'); }
warm();
const later = () => import('./hidden2.js');
void later;
lazy((): typeof import('./user') => require('./user'), ['fnUser']);
lazy((): typeof import('./other') => require('./other'), ['fnOther']);
`,
    'hidden.ts': `import { deep } from './deep';\nexport const hidden = deep;\n`,
    'hidden2.ts': `export const hidden2 = 1;\n`,
    'deep.ts': `export const deep = 1;\n`,
    'user.ts': `export const fnUser = 1;\n`,
    'other.ts': `export const fnOther = 1;\n`,
  });
  for (const graph of [fx.lib, fx.source]) {
    assert.equal(fx.has(graph.eagerEdges, 'index.ts', 'hidden.ts'), true, 'require in a function of index');
    assert.equal(fx.has(graph.eagerEdges, 'index.ts', 'hidden2.ts'), true, 'import() in an arrow of index');
    assert.equal(fx.has(graph.eagerEdges, 'index.ts', 'user.ts'), false, 'lazy() stays lazy');
    assert.deepEqual(fx.pick(graph, 'hidden.ts'), ['fnOther', 'fnUser']);
    assert.deepEqual(fx.pick(graph, 'hidden2.ts'), ['fnOther', 'fnUser']);
    assert.deepEqual(fx.pick(graph, 'deep.ts'), ['fnOther', 'fnUser']);
    assert.deepEqual(fx.pick(graph, 'user.ts'), ['fnUser']);
  }
});

test('a computed require or import, in lib or in source, selects every function in both graphs', () => {
  const index = `${LAZY_HELPER}
lazy((): typeof import('./user') => require('./user'), ['fnUser']);
lazy((): typeof import('./other') => require('./other'), ['fnOther']);
`;
  const rest = { 'index.ts': index, 'user.ts': `export const fnUser = 1;\n`, 'other.ts': `export const fnOther = 1;\n` };
  const computed = makeFixture('guard-computed', {
    ...rest,
    'a.ts': `declare const require: any;\nexport const load = (name: string) => require('./' + name);\n`,
  });
  const dynamic = makeFixture('guard-dynamic', {
    ...rest,
    'a.ts': `export const load = (name: string) => import(name);\n`,
  });
  for (const fx of [computed, dynamic]) {
    // The source graph is just as blind to a computed target, so it is no fallback.
    assert.match(fx.source.nonLiteral.join('|'), /^a\.ts line \d$/);
    assert.match(fx.lib.nonLiteral.join('|'), /lib\/a\.js line \d+/);
    for (const graph of [fx.lib, fx.source]) {
      assert.deepEqual(fx.pick(graph, 'user.ts'), ['fnOther', 'fnUser']);
    }
    const sel = selectTargets({ fnToFile: fx.fnToFile, graph: fx.source, indexFile: fx.index, changed: [path.join(fx.srcDir, 'user.ts')] });
    assert.match(sel.computed, /a\.ts line \d/);
  }
  // Seen in lib alone (the source graph of another tree is passed in): still every function.
  const clean = makeFixture('guard-lib-only', rest);
  const libOnly = buildLibGraph(computed.dir, ts, { ...clean.source, nonLiteral: [], reexportEdges: new Map(), constEnums: [] });
  assert.equal(libOnly.nonLiteral.length, 1);
  assert.deepEqual(clean.source.nonLiteral, []);
  assert.deepEqual(clean.pick(clean.lib, 'user.ts'), ['fnUser']);
});

test('guards: a const enum and emitDecoratorMetadata each distrust the lib graph', () => {

  const constEnum = makeFixture('guard-const-enum', {
    'a.ts': `export const enum Level { Low = 1 }\n`,
    'b.ts': `import { Level } from './a';\nexport const b = Level.Low;\n`,
  });
  assert.match(constEnum.lib.reasons.join('|'), /const enum/);
  assert.equal(constEnum.has(constEnum.lib.regexEdges, 'b.ts', 'a.ts'), false, 'the inlined value leaves no import');

  const decorators = makeFixture('guard-decorators', { 'a.ts': `export const a = 1;\n` }, {
    tsconfig: { emitDecoratorMetadata: true },
  });
  assert.match(decorators.lib.reasons.join('|'), /emitDecoratorMetadata/);

  const clean = makeFixture('guard-clean', { 'a.ts': `export const a = 1;\n` });
  assert.deepEqual(clean.lib.reasons, []);
});

test('a lib file with no source file is reported as an orphan', () => {
  const fx = makeFixture('orphan', { 'a.ts': `export const a = 1;\n` });
  writeFileSync(path.join(fx.dir, 'lib', 'gone.js'), `require('./a');\n`);
  const lib = buildLibGraph(fx.dir, ts, fx.source);
  assert.deepEqual(lib.orphans.map((f) => path.basename(f)), ['gone.js']);
});

test('libFreshness: stale when a source file is newer than its lib file, or has none', () => {
  const fx = makeFixture('fresh', { 'a.ts': `export const a = 1;\n`, 'b.ts': `export const b = 1;\n` });
  const old = new Date(Date.now() - 60_000);
  for (const f of ['a.ts', 'b.ts']) utimesSync(path.join(fx.srcDir, f), old, old);
  assert.equal(libFreshness(fx.dir).fresh, true);
  const future = new Date(Date.now() + 60_000);
  utimesSync(path.join(fx.srcDir, 'a.ts'), future, future);
  assert.deepEqual(libFreshness(fx.dir).stale.map((f) => path.basename(f)), ['a.ts']);
  utimesSync(path.join(fx.srcDir, 'a.ts'), old, old);
  rmSync(path.join(fx.dir, 'lib', 'b.js'));
  assert.deepEqual(libFreshness(fx.dir).stale.map((f) => path.basename(f)), ['b.ts']);
});

test('astImports: literal, computed, eager and lazy', () => {
  const js = `
const a = require("./a");
const b = __importStar(require("./b"));
(function () { require("./iife"); })();
function later() { return require("./lazy"); }
const dyn = () => Promise.resolve().then(() => require("./dyn"));
const bad = (n) => require(n);
`;
  const out = astImports(ts, js, 'x.js');
  const eager = out.edges.filter((e) => e.eager).map((e) => e.spec).sort();
  const lazy = out.edges.filter((e) => !e.eager).map((e) => e.spec).sort();
  assert.deepEqual(eager, ['./a', './b', './iife']);
  assert.deepEqual(lazy, ['./dyn', './lazy']);
  assert.equal(out.nonLiteral.length, 1);
});

// ---- args and batches ----------------------------------------------------

test('parseArgs: defaults', () => {
  const opt = parseArgs([]);
  assert.equal(opt.chunk, CHUNK_DEFAULT);
  assert.equal(opt.chunk, 53);
  assert.equal(lib.CHUNK_MAX, 53, 'one function is one write, the limit is 60, the margin is 7');
  assert.equal(lib.CHUNK_SAFE, 20, 'the way back');
  assert.equal(opt.gate, false);
  assert.equal(opt.resume, false);
  assert.equal(opt.delaySec, 0);
  assert.equal(opt.graph, 'lib');
  assert.equal(opt.dryRun, false);
  assert.equal(opt.skipTests, false);
  assert.equal(opt.perBatchPredeploy, false);
});

test('parseArgs: --delay 0 gives 0, and other values parse', () => {
  assert.equal(parseArgs(['--delay', '0']).delaySec, 0);
  assert.equal(parseArgs(['--delay', '15']).delaySec, 15);
  assert.equal(parseArgs(['--delay=7']).delaySec, 7);
  assert.equal(parseArgs(['--chunk', '30']).chunk, 30);
  assert.equal(parseArgs(['--chunk', '20']).chunk, 20, 'the way back to the old batch size');
  assert.equal(parseArgs(['--chunk', '53']).chunk, 53);
  assert.equal(parseArgs(['--resume', '--chunk', '20']).resume, true);
  assert.equal(parseArgs(['--gate']).gate, true);
  assert.equal(parseArgs(['--chunk', '1']).chunk, 1);
  const old = parseArgs(['--chunk', '10', '--delay', '15', '--graph', 'source', '--per-batch-predeploy']);
  assert.deepEqual([old.chunk, old.delaySec, old.graph, old.perBatchPredeploy], [10, 15, 'source', true]);
  const opt = parseArgs(['--base', 'abc123', '--committed-only', '--all', '--yes', '--dry-run', '--skip-tests']);
  assert.deepEqual(
    [opt.base, opt.committedOnly, opt.all, opt.yes, opt.dryRun, opt.skipTests],
    ['abc123', true, true, true, true, true],
  );
});

test('parseArgs: bad input is rejected, never guessed', () => {
  for (const bad of [
    ['--chunk', '0'],
    ['--chunk', 'abc'],
    ['--chunk', '54'],
    ['--chunk', '60'],
    // The gate cannot be told to leave the tests out, and it never deploys.
    ['--gate', '--skip-tests'],
    ['--gate', '--dry-run'],
    ['--gate', '--all'],
    ['--resume', '--all'],
    ['--resume', '--base', 'abc'],
    ['--chunk', '2.5'],
    ['--chunk', '-3'],
    ['--chunk'],
    ['--delay', 'abc'],
    ['--delay', '-1'],
    ['--delay'],
    ['--graph', 'fast'],
    ['--dryrun'],
    ['-n'],
    ['stray'],
    ['--dry-run=yes'],
    ['--base', '--all'],
    ['--committed-only'],
    ['--pretend-changed', 'functions/src/x.ts'],
  ]) {
    assert.throws(() => parseArgs(bad), Error, `should reject ${bad.join(' ')}`);
  }
  assert.deepEqual(
    parseArgs(['--dry-run', '--pretend-changed', 'a.ts,b.ts', '--pretend-changed', 'c.ts']).pretendChanged,
    ['a.ts', 'b.ts', 'c.ts'],
  );
});

test('toBatches: every target lands in exactly one batch', () => {
  const targets = Array.from({ length: 159 }, (_, i) => `fn${i}`);
  for (const [chunk, count] of [[53, 3], [20, 8], [30, 6], [10, 16], [1, 159], [159, 1]]) {
    const batches = toBatches(targets, chunk);
    assert.equal(batches.length, count, `chunk ${chunk}`);
    assert.ok(batches.every((b) => b.length >= 1 && b.length <= chunk));
    assert.deepEqual(batches.flat(), targets);
  }
  assert.deepEqual(toBatches([], 20), []);
  assert.throws(() => toBatches(targets, 0));
});

test('parseIndexExports: aliases, and a lazy() call that does not parse aborts', () => {
  const resolve = (spec) => (spec === './missing' ? null : spec);
  const ok = parseIndexExports(
    `export { a, b as c } from './x';\nlazy((): typeof import('./y') => require('./y'), ['d', "e"]);\n// lazy(broken)\n`,
    resolve,
  );
  assert.deepEqual([...ok.entries()].sort(), [['a', './x'], ['c', './x'], ['d', './y'], ['e', './y']]);
  assert.throws(() => parseIndexExports(`lazy(() => require('./y'), ['d']);`, resolve), /Unparseable lazy/);
  assert.throws(
    () => parseIndexExports(`lazy((): typeof import('./y') => require('./z'), ['d']);`, resolve),
    /Unparseable lazy/,
  );
  assert.throws(
    () => parseIndexExports(`lazy((): typeof import('./missing') => require('./missing'), ['d']);`, resolve),
    /missing module/,
  );
});

test('parseIndexExports: an export it does not understand aborts and names the line', () => {
  const resolve = (spec) => (spec === './missing' ? null : spec);
  const lazyLine = `lazy((): typeof import('./y') => require('./y'), ['d']);`;
  for (const [bad, line, text] of [
    [`${lazyLine}\nexport * from './x';\n`, 2, /export \* from '\.\/x'/],
    [`${lazyLine}\n\nexport * as ns from './x';\n`, 3, /export \* as ns/],
    [`/* a\n   block */\n${lazyLine}\nexport const direct = 1;\n`, 4, /export const direct/],
    [`export function f() {}\n${lazyLine}\n`, 1, /export function f/],
    [`import { a } from './x';\n${lazyLine}\nexport { a };\n`, 3, /export \{ a \}/],
    [`${lazyLine}\nexport default 1;\n`, 2, /export default/],
    [`${lazyLine}\nexport { a } from './missing';\n`, 2, /cannot be resolved \(\.\/missing\)/],
    [`${lazyLine}\nexport { a } from 'some-package';\n`, 2, /some-package|understand/],
  ]) {
    const resolveRelative = (spec) => (spec.startsWith('.') ? resolve(spec) : null);
    assert.throws(
      () => parseIndexExports(bad, resolveRelative),
      (err) => new RegExp(`line ${line}\\b`).test(err.message) && text.test(err.message),
      `should abort on line ${line}: ${bad}`,
    );
  }
  // Comments and type exports are not functions.
  const ok = parseIndexExports(
    `// export * from './x';\n/* export const no = 1; */\nexport type { T } from './x';\nexport { type U, a } from './x';\n${lazyLine}\n`,
    resolve,
  );
  assert.deepEqual([...ok.keys()].sort(), ['a', 'd']);
});

// ---- git -----------------------------------------------------------------

test('runGit: a failure throws instead of reading as empty output', () => {
  assert.match(lib.runGit(TMP, ['--version']), /^git version/);
  assert.throws(() => lib.runGit(TMP, ['no-such-subcommand']), /git no-such-subcommand failed \(exit \d+\)/);
  // Output over the buffer (thousands of untracked files) must not turn into "".
  assert.throws(() => lib.runGit(TMP, ['--version'], { maxBuffer: 4 }), /git --version failed \(ENOBUFS\)/);
  assert.ok(lib.GIT_MAX_BUFFER >= 64 * 1024 * 1024);
  // An exit code that is an answer, not a failure.
  assert.equal(lib.runGit(TMP, ['no-such-subcommand'], { allowExit: [1] }), null);
  assert.deepEqual(lib.splitNul('a b.ts\0functions/src/bl\u00e5b\u00e6r.ts\0'), ['a b.ts', 'functions/src/bl\u00e5b\u00e6r.ts']);
});

test('isFullDeployTrigger: package files, tsconfig, firebase.json and functions/.env*', () => {
  for (const p of [
    'functions/package.json',
    'functions/package-lock.json',
    'functions/tsconfig.json',
    'firebase.json',
    'functions/.env',
    'functions/.env.exit1-dev',
    'functions/.env.local',
  ]) {
    assert.equal(lib.isFullDeployTrigger(p), true, p);
  }
  for (const p of ['package.json', '.env', 'functions/src/.env', 'functions/src/env.ts', 'functions/scripts/x.mjs', 'functions/.envrc/x']) {
    assert.equal(lib.isFullDeployTrigger(p), false, p);
  }
});

// ---- running the batches (no firebase anywhere near this) -----------------

function batchRun(overrides) {
  const out = [];
  const say = (line) => out.push(String(line));
  const calls = [];
  const sleeps = [];
  const opts = {
    batches: [['a', 'b'], ['c', 'd'], ['e']],
    deploy: async (batch) => {
      calls.push(batch.join('+'));
      return 0;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: say,
    warn: say,
    error: say,
    ...overrides,
  };
  return { out, calls, sleeps, promise: lib.runBatches(opts) };
}

test('runBatches: every batch in order, with the delay between them', async () => {
  const run = batchRun({ delaySec: 15 });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['done', 3, 0]);
  assert.deepEqual(run.calls, ['a+b', 'c+d', 'e']);
  assert.deepEqual(run.sleeps, [15000, 15000]);
  assert.equal(res.batchSeconds.length, 3);
  assert.equal(typeof res.seconds, 'number');
});

test('runBatches: a failed batch stops the run and lists what is left', async () => {
  const run = batchRun({ deploy: async (batch) => (batch[0] === 'c' ? 2 : 0) });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['failed', 1, 2]);
  const text = run.out.join('\n');
  assert.match(text, /Batch 2 failed \(exit 2\)/);
  assert.match(text, /Updated in this run, the new code is live:\n {4}batch 1 \(2\): a, b/);
  assert.match(text, /No result line, treat as not deployed:\n {4}batch 2 \(2\): c, d/);
  assert.match(text, /Not started:\n {4}batch 3 \(1\): e/);
  assert.deepEqual(res.remaining, ['c', 'd', 'e']);
});

test('runBatches: Ctrl+C during a batch reports finished, cut short and not deployed', async () => {
  const seen = [];
  const stop = new AbortController();
  const run = batchRun({
    signal: stop.signal,
    deploy: async (batch) => {
      seen.push(batch.join('+'));
      if (batch[0] !== 'c') return 0;
      stop.abort(); // the console also stops the child, which then exits non-zero
      return 130;
    },
  });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['interrupted', 1, 130]);
  assert.deepEqual(seen, ['a+b', 'c+d'], 'no batch starts after Ctrl+C');
  const text = run.out.join('\n');
  assert.match(text, /Interrupted \(Ctrl\+C\)/);
  assert.match(text, /Finished:\n {4}batch 1: a, b/);
  assert.match(text, /Cut short, may be partly deployed:\n {4}batch 2: c, d/);
  assert.match(text, /Not deployed:\n {4}batch 3: e/);
  assert.doesNotMatch(text, /failed/);
});

test('runBatches: Ctrl+C while a batch still comes back clean counts that batch as finished', async () => {
  const seen = [];
  const stop = new AbortController();
  const run = batchRun({
    signal: stop.signal,
    delaySec: 5,
    deploy: async (batch) => {
      seen.push(batch.join('+'));
      if (batch[0] === 'c') stop.abort();
      return 0;
    },
  });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['interrupted', 2, 130]);
  assert.deepEqual(seen, ['a+b', 'c+d']);
  assert.deepEqual(run.sleeps, [5000], 'no wait after Ctrl+C');
  const text = run.out.join('\n');
  assert.match(text, /Finished:\n {4}batch 1: a, b\n {4}batch 2: c, d/);
  assert.match(text, /Not deployed:\n {4}batch 3: e/);
  assert.doesNotMatch(text, /Cut short/);
});

test('runBatches: Ctrl+C in the last batch that comes back clean is a finished run', async () => {
  const stop = new AbortController();
  const run = batchRun({
    signal: stop.signal,
    deploy: async (batch) => {
      if (batch[0] === 'e') stop.abort();
      return 0;
    },
  });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['done', 3, 0]);
});

test('runBatches: lib changing under the run stops it as a split fleet', async () => {
  const run = batchRun({ verify: (i) => i !== 1 });
  const res = await run.promise;
  assert.deepEqual([res.status, res.finished, res.exitCode], ['split', 2, 1]);
  assert.deepEqual(run.calls, ['a+b', 'c+d']);
  assert.match(run.out.join('\n'), /THE FLEET IS SPLIT[\s\S]*Not deployed:\n {4}batch 3: e/);
});

test('interruptReport: before the first batch nothing was deployed', () => {
  const text = lib.interruptReport([['a'], ['b']], 0, null);
  assert.match(text, /Nothing was deployed\./);
  assert.match(text, /Not deployed:\n {4}batch 1: a\n {4}batch 2: b/);
});

// ---- build hash and the predeploy hook -----------------------------------

function makeHashDir(name) {
  const dir = path.join(TMP, name);
  mkdirSync(path.join(dir, 'lib', 'sub'), { recursive: true });
  writeFileSync(path.join(dir, 'lib', 'a.js'), 'a');
  writeFileSync(path.join(dir, 'lib', 'a.js.map'), 'map');
  writeFileSync(path.join(dir, 'lib', 'sub', 'b.js'), 'b');
  writeFileSync(path.join(dir, 'package.json'), '{}');
  writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  writeFileSync(path.join(dir, '.env'), 'A=1');
  return dir;
}

test('hashLib: stable, and it moves with contents, names, package files and .env', () => {
  const dir = makeHashDir('hash');
  const base = hashLib(dir);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(hashLib(dir), base, 'same files, same hash');
  assert.equal(hashLib(makeHashDir('hash-twin')), base, 'the folder it sits in does not count');

  const expectMoved = (label, change, undo) => {
    change();
    assert.notEqual(hashLib(dir), base, label);
    undo();
    assert.equal(hashLib(dir), base, `${label} (undone)`);
  };
  const file = (...p) => path.join(dir, ...p);
  expectMoved('lib content', () => writeFileSync(file('lib', 'a.js'), 'A'), () => writeFileSync(file('lib', 'a.js'), 'a'));
  expectMoved('nested lib content', () => writeFileSync(file('lib', 'sub', 'b.js'), 'B'), () => writeFileSync(file('lib', 'sub', 'b.js'), 'b'));
  expectMoved('new lib file', () => writeFileSync(file('lib', 'c.js'), ''), () => rmSync(file('lib', 'c.js')));
  expectMoved('lib file gone', () => rmSync(file('lib', 'sub', 'b.js')), () => writeFileSync(file('lib', 'sub', 'b.js'), 'b'));
  expectMoved('package.json', () => writeFileSync(file('package.json'), '{ }'), () => writeFileSync(file('package.json'), '{}'));
  expectMoved('package-lock.json', () => writeFileSync(file('package-lock.json'), '{ }'), () => writeFileSync(file('package-lock.json'), '{}'));
  expectMoved('.env', () => writeFileSync(file('.env'), 'A=2'), () => writeFileSync(file('.env'), 'A=1'));
  expectMoved('new .env file', () => writeFileSync(file('.env.exit1-dev'), 'B=1'), () => rmSync(file('.env.exit1-dev')));

  // Same bytes under another name is a different build.
  writeFileSync(file('lib', 'a.js'), 'b');
  writeFileSync(file('lib', 'sub', 'b.js'), 'a');
  assert.notEqual(hashLib(dir), base, 'contents swapped between two files');
  writeFileSync(file('lib', 'a.js'), 'a');
  writeFileSync(file('lib', 'sub', 'b.js'), 'b');

  writeFileSync(file('lib', 'a.js.map'), 'other map');
  assert.equal(hashLib(dir), base, 'source maps do not count');

  // lib/__tests__ is not uploaded, and the tests have run before the hash is taken.
  mkdirSync(file('lib', '__tests__'));
  writeFileSync(file('lib', '__tests__', 'x.test.js'), 'test');
  assert.equal(hashLib(dir), base, 'compiled tests do not count');
  // .env.local stays in: more, never less.
  writeFileSync(file('.env.local'), 'L=1');
  assert.notEqual(hashLib(dir), base, '.env.local counts');
  rmSync(file('.env.local'));
});

test('predeploy: a matching hash passes without waiting', async () => {
  const dir = makeHashDir('pre-match');
  let waited = 0;
  const ok = await verifyPrebuilt(dir, hashLib(dir), { wait: async () => { waited++; }, log: () => {} });
  assert.equal(ok, true);
  assert.equal(waited, 0);
});

test('predeploy: a mismatch is retried once after 3 s, then fails', async () => {
  const dir = makeHashDir('pre-mismatch');
  const expected = hashLib(dir);
  writeFileSync(path.join(dir, 'lib', 'a.js'), 'changed by someone else');
  const waits = [];
  const ok = await verifyPrebuilt(dir, expected, { wait: async (ms) => { waits.push(ms); }, log: () => {} });
  assert.equal(ok, false);
  assert.deepEqual(waits, [3000]);
});

test('predeploy: a mismatch that settles during the wait passes', async () => {
  const dir = makeHashDir('pre-settle');
  const expected = hashLib(dir);
  writeFileSync(path.join(dir, 'lib', 'a.js'), 'half written');
  const ok = await verifyPrebuilt(dir, expected, {
    wait: async () => writeFileSync(path.join(dir, 'lib', 'a.js'), 'a'),
    log: () => {},
  });
  assert.equal(ok, true);
});

test('predeploy without a hash: lint, build, then tests. A failure stops it.', () => {
  const ran = [];
  fullPredeploy('unused', { run: (c) => ran.push(c), log: () => {} });
  assert.deepEqual(ran, ['npm run lint', 'npm run build', 'npm run test:built']);

  const skipped = [];
  const lines = [];
  fullPredeploy('unused', { skipTests: true, run: (c) => skipped.push(c), log: (l) => lines.push(l) });
  assert.deepEqual(skipped, ['npm run lint', 'npm run build']);
  assert.match(lines.join('\n'), /WITHOUT RUNNING THE TEST SUITE/);

  // --per-batch-predeploy: the tests ran once up front. Calm words, no alarm.
  const perBatch = [];
  const calm = [];
  fullPredeploy('unused', { testsAlreadyRan: true, run: (c) => perBatch.push(c), log: (l) => calm.push(l) });
  assert.deepEqual(perBatch, ['npm run lint', 'npm run build']);
  assert.match(calm.join('\n'), /tests ran once at the start of this run/);
  assert.doesNotMatch(calm.join('\n'), /WITHOUT|!!!/);

  const partial = [];
  assert.throws(() =>
    fullPredeploy('unused', {
      run: (c) => {
        if (c === 'npm run build') throw new Error('tsc failed');
        partial.push(c);
      },
      log: () => {},
    }),
  );
  assert.deepEqual(partial, ['npm run lint'], 'tests never run after a failed build');
});

test('predeploy as a process: a wrong hash exits 1, the right hash exits 0', () => {
  const dir = makeHashDir('pre-process');
  // A copy of the two scripts next to the temp lib, so the hook looks at the temp folder.
  mkdirSync(path.join(dir, 'scripts'));
  for (const f of ['predeploy.mjs', 'deploy-lib.mjs', 'deploy-safety.mjs']) {
    writeFileSync(path.join(dir, 'scripts', f), readFileSync(path.join(SCRIPTS_DIR, f)));
  }
  const run = (hash) => {
    try {
      execFileSync(process.execPath, [path.join(dir, 'scripts', 'predeploy.mjs')], {
        env: { ...process.env, EXIT1_PREBUILT_LIB_HASH: hash },
        stdio: 'pipe',
      });
      return 0;
    } catch (err) {
      return err.status;
    }
  };
  assert.equal(run(hashLib(dir)), 0);
  assert.equal(run('0'.repeat(64)), 1);
});

// ---- the real tree (read only) -------------------------------------------

const REAL_SRC = path.join(REAL_FUNCTIONS, 'src');
const REAL_INDEX = path.join(REAL_SRC, 'index.ts');
const real = (() => {
  const source = buildSourceGraph(REAL_SRC, ts);
  const fnToFile = parseIndexExports(readFileSync(REAL_INDEX, 'utf8'), (spec) => resolveSourceImport(REAL_INDEX, spec));
  const hasLib = existsSync(path.join(REAL_FUNCTIONS, 'lib', 'index.js'));
  const lib = hasLib ? buildLibGraph(REAL_FUNCTIONS, ts, source) : null;
  const fresh = hasLib && libFreshness(REAL_FUNCTIONS).fresh;
  const pick = (graph, file) =>
    selectTargets({ fnToFile, graph, indexFile: REAL_INDEX, changed: [path.join(REAL_SRC, file)] }).targets;
  return { source, lib, fresh, fnToFile, pick, all: [...fnToFile.keys()].sort() };
})();
const relSrc = (f) => path.relative(REAL_SRC, f).split(path.sep).join('/');
// The lib graph is only meaningful when lib was built from the source on disk.
// `npm test` and a deploy both build first. A bare run on a stale lib skips.
const needsFreshLib = real.fresh ? false : 'lib is missing or older than source: run npm run build first';

test('real tree: index.ts parses and every function maps to a source file', () => {
  assert.ok(real.all.length > 100, `only ${real.all.length} functions parsed`);
  for (const [fn, file] of real.fnToFile) assert.ok(existsSync(file), `${fn} -> ${file}`);
});

test('real tree: known dynamic-import paths are in the source graph', () => {
  assert.ok(real.pick(real.source, 'time-weighted-uptime.ts').includes('badge'));
  for (const fn of ['getStatusPageHeartbeat', 'getStatusPageSnapshot', 'getStatusPageUptime']) {
    assert.ok(real.pick(real.source, 'bigquery.ts').includes(fn), fn);
  }
  for (const fn of ['clerkWebhook', 'deleteUser']) {
    assert.ok(real.pick(real.source, 'deploy-mode.ts').includes(fn), fn);
  }
  assert.deepEqual(real.pick(real.source, 'init.ts'), real.all);
});

test('real tree: known dynamic-import paths are in the lib graph', { skip: needsFreshLib }, () => {
  assert.deepEqual(real.lib.reasons, [], 'the lib graph is trusted on this tree');
  assert.ok(real.pick(real.lib, 'time-weighted-uptime.ts').includes('badge'));
  for (const fn of ['getStatusPageHeartbeat', 'getStatusPageSnapshot', 'getStatusPageUptime']) {
    assert.ok(real.pick(real.lib, 'bigquery.ts').includes(fn), fn);
  }
  for (const fn of ['clerkWebhook', 'deleteUser']) {
    assert.ok(real.pick(real.lib, 'deploy-mode.ts').includes(fn), fn);
  }
});

test('real tree: a change to init.ts deploys every function', { skip: needsFreshLib }, () => {
  const picked = real.pick(real.lib, 'init.ts');
  assert.deepEqual(picked, real.all);
  // These two never import init themselves. They were skipped before.
  for (const fn of ['probeGenerate', 'probeEvidence']) {
    if (real.fnToFile.has(fn)) assert.ok(picked.includes(fn), fn);
  }
});

test('real tree: the parser finds no import in lib that the patterns miss', { skip: needsFreshLib }, (t) => {
  const byRegex = new Set(edgeList(real.lib.regexEdges, relSrc));
  const byAst = edgeList(real.lib.astEdges, relSrc);
  assert.ok(byAst.length > 300, `only ${byAst.length} edges parsed`);
  assert.deepEqual(byAst.filter((e) => !byRegex.has(e)), []);
  // The patterns also read comments, so they may see a few more. That is the safe side.
  const ast = new Set(byAst);
  const extra = [...byRegex].filter((e) => !ast.has(e));
  t.diagnostic(`edges: ${byAst.length} parsed, ${extra.length} more from the patterns alone${extra.length ? `: ${extra.join('; ')}` : ''}`);
  assert.ok(extra.length <= 10, `the patterns see ${extra.length} edges the parser does not: ${extra.join('; ')}`);
});

test('real tree: for every source file, lib targets are a subset of source targets', { skip: needsFreshLib }, (t) => {
  let fewer = 0;
  for (const file of real.source.files) {
    const name = relSrc(file);
    const fromSource = new Set(real.pick(real.source, name));
    const fromLib = real.pick(real.lib, name);
    const extra = fromLib.filter((fn) => !fromSource.has(fn));
    assert.deepEqual(extra, [], `${name}: the lib graph selects functions the source graph does not`);
    if (fromLib.length < fromSource.size) fewer++;
  }
  t.diagnostic(`${real.source.files.length} files checked, the lib graph deploys fewer functions for ${fewer} of them`);
});

test('real tree: every lib edge is also a source edge', { skip: needsFreshLib }, () => {
  const fromSource = new Set(edgeList(real.source.edges, relSrc));
  assert.deepEqual(edgeList(real.lib.edges, relSrc).filter((e) => !fromSource.has(e)), []);
});

// ---- deploy-changed.mjs end to end, dry run only, on a throwaway repo -----

test('deploy-changed --dry-run on a temp repo: plan, type-only skip, stale lib, and lib is left alone', () => {
  const fx = makeFixture('repo/functions', EDGE_FILES);
  const repo = path.join(TMP, 'repo');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], {
      cwd: repo,
      stdio: 'pipe',
    });
  writeFileSync(path.join(repo, '.gitignore'), 'functions/lib/\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');

  // Always with --dry-run. This test must never start a deploy.
  const dryRun = (...args) => {
    try {
      return execFileSync(process.execPath, [path.join(SCRIPTS_DIR, 'deploy-changed.mjs'), '--dry-run', ...args], {
        cwd: fx.dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      return `EXIT ${err.status}\n${err.stdout}\n${err.stderr}`;
    }
  };
  const libState = () => hashLib(fx.dir) + readFileSync(path.join(fx.dir, 'lib', 'index.js'), 'utf8').length;
  const before = libState();

  assert.match(dryRun(), /No changes under functions\/\. Nothing to deploy\./);
  assert.match(dryRun('--all'), /Deploy plan {2}\(9\/9 functions, 1 batch\(es\) of <=53\)/);
  assert.match(dryRun('--all', '--chunk', '4'), /9\/9 functions, 3 batch/);
  assert.match(dryRun('--all', '--chunk', '20'), /1 batch\(es\) of <=20\)/);
  assert.match(dryRun('--chunk', '54'), /EXIT 1[\s\S]*--chunk must be 1 to 53/);

  // An uncommitted edit to shapes.ts, with lib still at least as new as source.
  const shapes = path.join(fx.srcDir, 'shapes.ts');
  const old = new Date(Date.now() - 60_000);
  writeFileSync(shapes, readFileSync(shapes, 'utf8') + 'export interface Extra { m: number }\n');
  utimesSync(shapes, old, old);
  const viaLib = dryRun();
  assert.match(viaLib, /Deploy plan {2}\(2\/9 functions/);
  assert.match(viaLib, /Functions: {3}fnBarrel, fnEnum\n/);
  assert.match(viaLib, /Skipped as type-only: 1 functions: fnType/);
  assert.match(viaLib, /nothing deployed, nothing built/);
  const viaSource = dryRun('--graph', 'source');
  assert.match(viaSource, /Functions: {3}fnBarrel, fnEnum, fnType\n/);
  assert.match(dryRun('--pretend-changed', 'functions/src/boot.ts'), /9\/9 functions[\s\S]*boot\.ts is loaded by every function on cold start/);
  assert.match(dryRun('--pretend-changed', 'functions/src/nope.ts'), /EXIT 1[\s\S]*no such file/);

  // The same edit, but now source is newer than lib. A dry run does not build,
  // so it says so and falls back to the source graph.
  const now = new Date();
  utimesSync(shapes, now, new Date(Date.now() + 60_000));
  const stale = dryRun();
  assert.match(stale, /Graph: {7}source\. lib is older than 1 source file\(s\) \(shapes\.ts\)/);
  assert.match(stale, /Functions: {3}fnBarrel, fnEnum, fnType\n/);

  // A comment in index.ts is not a full deploy. A code edit is.
  utimesSync(shapes, old, old);
  git('add', '-A');
  git('commit', '-q', '-m', 'shapes');
  const indexText = readFileSync(fx.index, 'utf8');
  const touch = (text) => {
    writeFileSync(fx.index, text);
    utimesSync(fx.index, old, old);
  };
  touch(`// just a note\n${indexText}`);
  assert.match(dryRun(), /Changed files affect no deployed functions/);
  touch(`${indexText}\nvoid 0;\n`);
  assert.match(dryRun(), /9\/9 functions[\s\S]*src\/index\.ts code changed/);
  touch(indexText.replace(`['fnSide']`, `['fnSide', 'fnSide2']`));
  assert.match(dryRun(), /10\/10 functions[\s\S]*src\/index\.ts changed the export surface/);

  assert.equal(libState(), before, 'a dry run never writes to lib');
});

test('deploy-changed --dry-run on a temp repo: the selection gaps (more, never less)', () => {
  const BERRY = 'bl\u00e5b\u00e6r';
  const fx = makeFixture('repo2/functions', {
    'index.ts': `import './init';
${LAZY_HELPER}
function warm() { return require('./hidden'); }
warm();
lazy((): typeof import('./alone') => require('./alone'), ['fnAlone']);
lazy((): typeof import('./user') => require('./user'), ['fnUser']);
lazy((): typeof import('./third') => require('./third'), ['fnThird']);
`,
    'init.ts': `export const ready = true;\n`,
    'hidden.ts': `export const hidden = 1;\n`,
    'alone.ts': `export const fnAlone = 1;\n`,
    [`${BERRY}.ts`]: `export const berry = 1;\n`,
    'user.ts': `import { berry } from './${BERRY}';\nexport const fnUser = () => berry;\n`,
    'third.ts': `export const fnThird = 1;\n`,
    'gone.ts': `export const gone = 1;\n`,
  });
  const repo = path.join(TMP, 'repo2');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], {
      cwd: repo,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  writeFileSync(path.join(repo, '.gitignore'), 'functions/lib/\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  const shaA = git('rev-parse', 'HEAD');

  // Always with --dry-run. This test must never start a deploy.
  const dryRun = (...args) => {
    try {
      return execFileSync(process.execPath, [path.join(SCRIPTS_DIR, 'deploy-changed.mjs'), '--dry-run', ...args], {
        cwd: fx.dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      return `EXIT ${err.status}\n${err.stdout}\n${err.stderr}`;
    }
  };
  const src = (name) => path.join(fx.srcDir, name);
  const old = new Date(Date.now() - 60_000);
  /** Write a source file and keep it older than lib, so the lib graph is used. */
  const write = (name, text) => {
    writeFileSync(src(name), text);
    utimesSync(src(name), old, old);
  };
  const original = (name) => git('show', `HEAD:functions/src/${name}`) + '\n';
  const ALL = /Deploy plan {2}\(3\/3 functions/;
  assert.match(dryRun(), /No changes under functions\/\. Nothing to deploy\./);

  // 7. A require inside a function of index runs at module load.
  const hidden = dryRun('--pretend-changed', 'functions/src/hidden.ts');
  assert.match(hidden, ALL);
  assert.match(hidden, /hidden\.ts is loaded by every function on cold start/);
  assert.match(hidden, /Graph: {7}lib /);

  // 2. A path git would quote (non-ASCII) is still seen.
  write(`${BERRY}.ts`, `export const berry = 2;\n`);
  assert.match(dryRun(), /Functions: {3}fnUser\n/);
  assert.deepEqual(lib.listChangedPaths(repo), [`functions/src/${BERRY}.ts`]);
  write(`${BERRY}.ts`, original(`${BERRY}.ts`));
  assert.match(dryRun(), /No changes under functions\//);

  // 8. functions/.env* changes the environment of every function.
  writeFileSync(path.join(fx.dir, '.env.exit1-dev'), 'A=1\n');
  const env = dryRun();
  assert.match(env, ALL);
  assert.match(env, /functions\/\.env\.exit1-dev changed \(affects all functions\)/);
  rmSync(path.join(fx.dir, '.env.exit1-dev'));

  // 4. A deleted source file, and one renamed away.
  rmSync(src('gone.ts'));
  const deleted = dryRun();
  assert.match(deleted, ALL);
  assert.match(deleted, /functions\/src\/gone\.ts is gone from disk/);
  write('gone.ts', original('gone.ts'));
  renameSync(src('gone.ts'), src('gone-moved.ts'));
  git('add', '-A'); // staged, so git would report it as a rename
  assert.deepEqual(lib.listChangedPaths(repo).sort(), ['functions/src/gone-moved.ts', 'functions/src/gone.ts']);
  const renamed = dryRun();
  assert.match(renamed, ALL);
  assert.match(renamed, /functions\/src\/gone\.ts is gone from disk/);
  renameSync(src('gone-moved.ts'), src('gone.ts'));
  git('add', '-A');
  assert.match(dryRun(), /No changes under functions\//);

  // 3. A computed require anywhere: no graph can follow it.
  write('alone.ts', `export const fnAlone = 2;\n`);
  assert.match(dryRun(), /Functions: {3}fnAlone\n/);
  writeFileSync(src('loader.ts'), `declare const require: any;\nexport const load = (n: string) => require('./' + n);\n`);
  const computed = dryRun();
  assert.match(computed, ALL);
  assert.match(computed, /computed target cannot be traced \(src\/loader\.ts line 2\)/);
  rmSync(src('loader.ts'));
  write('alone.ts', original('alone.ts'));

  // 6. An export form the parser does not read stops the run and names the line.
  const indexText = readFileSync(fx.index, 'utf8');
  write('index.ts', `${indexText}export * from './alone';\n`);
  const star = dryRun();
  assert.match(star, /EXIT 1/);
  assert.match(star, new RegExp(`src/index\\.ts line ${indexText.split('\n').length}: an export this script does not understand: export \\* from './alone';`));
  assert.doesNotMatch(star, /Deploy plan/);

  // 1. A committed edit to index.ts is seen through --base.
  write('index.ts', `${indexText}void 0;\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'index code');
  assert.match(dryRun(), /No changes under functions\//);
  for (const args of [['--base', shaA], ['--base', shaA, '--committed-only']]) {
    const based = dryRun(...args);
    assert.match(based, ALL, args.join(' '));
    assert.match(based, /src\/index\.ts code changed/, args.join(' '));
  }

  // 5. A base that is not an ancestor of HEAD: its side of the fork would be missed.
  const side = git('commit-tree', `${shaA}^{tree}`, '-p', shaA, '-m', 'the deployed side of a fork');
  const fork = dryRun('--base', side);
  assert.match(fork, /EXIT 1/);
  assert.match(fork, /is not an ancestor of HEAD/);
  assert.doesNotMatch(fork, /Nothing to deploy|Deploy plan/);
  assert.match(dryRun('--base', 'no-such-ref'), /EXIT 1[\s\S]*is not a commit git knows/);

  // 2. A git that fails must stop the run, not read as "no changes".
  const badIndex = path.join(TMP, 'not-a-git-index');
  writeFileSync(badIndex, 'this is not a git index file, so every listing fails\n');
  const broken = (() => {
    try {
      return execFileSync(process.execPath, [path.join(SCRIPTS_DIR, 'deploy-changed.mjs'), '--dry-run'], {
        cwd: fx.dir,
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, GIT_INDEX_FILE: badIndex },
      });
    } catch (err) {
      return `EXIT ${err.status}\n${err.stdout}\n${err.stderr}`;
    }
  })();
  assert.match(broken, /EXIT 1/);
  assert.match(broken, /git .* failed/);
  assert.doesNotMatch(broken, /Nothing to deploy/);
});
