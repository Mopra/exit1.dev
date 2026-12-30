/**
 * deploy-lib.mjs: the logic behind deploy-changed.mjs and predeploy.mjs.
 *
 * Nothing here deploys, builds or deletes. Every function works on the paths it
 * is given, so the tests in __tests__/ can run it against fixtures in a temp
 * folder and against the real tree without touching either.
 *
 * Rule for all of it: when in doubt, deploy more, never less.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseDeployOutput, remainingAfterStop, slowCallNote, stopReport, waitBeforeBatchMs } from './deploy-safety.mjs';

// Batch size. Google allows 60 function writes per 60 s per region and one
// function is one write (159 UpdateFunction entries in the audit log for 159
// functions). 53 leaves 7 for the next call's first writes: a call writes the
// 1 to 5 functions that own a build well before its main burst.
// THE WAY BACK: set CHUNK_DEFAULT to CHUNK_SAFE, or pass --chunk 20 for one run.
export const CHUNK_SAFE = 20; // what every deploy used until 2026-12-30
export const CHUNK_DEFAULT = 53;
export const CHUNK_MAX = 53;
export const HASH_ENV = 'EXIT1_PREBUILT_LIB_HASH';
export const SKIP_TESTS_ENV = 'EXIT1_SKIP_TESTS';
// Set by deploy-changed.mjs for --per-batch-predeploy: the tests ran once, up front.
export const TESTS_RAN_ENV = 'EXIT1_TESTS_ALREADY_RAN';

/** TypeScript from functions/node_modules. The build needs it anyway. */
export function loadTypescript() {
  return createRequire(import.meta.url)('typescript');
}

// ---- arguments -----------------------------------------------------------

const BOOLEAN_FLAGS = {
  '--all': 'all',
  '--yes': 'yes',
  '--dry-run': 'dryRun',
  '--committed-only': 'committedOnly',
  '--per-batch-predeploy': 'perBatchPredeploy',
  '--skip-tests': 'skipTests',
  '--gate': 'gate',
  '--resume': 'resume',
  '--fake-firebase': 'fakeFirebase',
};
const VALUE_FLAGS = {
  '--base': 'base',
  '--chunk': 'chunk',
  '--delay': 'delaySec',
  '--graph': 'graph',
  '--pretend-changed': 'pretendChanged',
};

/** Parse the command line. Throws an Error with a plain message on any bad input. */
export function parseArgs(argv) {
  const opt = {
    base: undefined,
    all: false,
    yes: false,
    dryRun: false,
    committedOnly: false,
    perBatchPredeploy: false,
    skipTests: false,
    gate: false,
    resume: false,
    fakeFirebase: false,
    chunk: CHUNK_DEFAULT,
    chunkGiven: false,
    delaySec: 0,
    graph: 'lib',
    pretendChanged: [],
  };
  const wholeNumber = (flag, raw) => {
    if (!/^\d+$/.test(raw)) throw new Error(`${flag} needs a whole number, got "${raw}".`);
    return Number(raw);
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let value;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (arg in BOOLEAN_FLAGS) {
      if (value !== undefined) throw new Error(`${arg} takes no value.`);
      opt[BOOLEAN_FLAGS[arg]] = true;
      continue;
    }
    if (!(arg in VALUE_FLAGS)) {
      // A typo such as "--dryrun" must not turn into a real deploy.
      throw new Error(`Unknown argument "${argv[i]}".`);
    }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
    }
    if (value === '') throw new Error(`${arg} needs a value.`);
    const key = VALUE_FLAGS[arg];
    if (key === 'chunk') {
      const n = wholeNumber(arg, value);
      if (n < 1 || n > CHUNK_MAX) {
        throw new Error(`--chunk must be 1 to ${CHUNK_MAX}, got ${n}. Google allows 60 function writes per 60 s.`);
      }
      opt.chunk = n;
      opt.chunkGiven = true;
    } else if (key === 'delaySec') {
      opt.delaySec = wholeNumber(arg, value);
    } else if (key === 'graph') {
      if (value !== 'lib' && value !== 'source') throw new Error(`--graph must be "lib" or "source", got "${value}".`);
      opt.graph = value;
    } else if (key === 'pretendChanged') {
      opt.pretendChanged.push(...value.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      opt[key] = value;
    }
  }
  if (opt.committedOnly && !opt.base) {
    throw new Error('--committed-only requires --base <sha>: there is nothing to diff against otherwise.');
  }
  if (opt.pretendChanged.length && !opt.dryRun) {
    throw new Error('--pretend-changed only works with --dry-run.');
  }
  if (opt.gate) {
    // The gate exists to run the tests. It cannot be asked to leave them out.
    const clash = ['dryRun', 'skipTests', 'all', 'resume', 'perBatchPredeploy'].find((k) => opt[k]) ?? (opt.base ? 'base' : null);
    if (clash) throw new Error('--gate runs lint, build and tests and deploys nothing. It takes no other mode flag.');
  }
  if (opt.resume && (opt.all || opt.base || opt.pretendChanged.length)) {
    throw new Error('--resume deploys what a stopped run left behind. It cannot be mixed with --all, --base or --pretend-changed.');
  }
  return opt;
}

// ---- git -----------------------------------------------------------------

export const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Run git and return its stdout, untrimmed. Any failure throws: an empty
 * answer from a failed git would read as "no changes" and deploy nothing.
 * An exit code listed in `allowExit` returns null instead (for commands that
 * answer a yes or no question through their exit code).
 */
export function runGit(cwd, args, { allowExit = [], maxBuffer = GIT_MAX_BUFFER } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer });
  } catch (err) {
    if (typeof err.status === 'number' && allowExit.includes(err.status)) return null;
    const why = typeof err.status === 'number' ? `exit ${err.status}` : err.code || 'no exit code';
    const detail = String(err.stderr || '').trim().split('\n')[0];
    throw new Error(`git ${args.join(' ')} failed (${why})${detail ? `: ${detail}` : ''}`);
  }
}

/** Paths from git output written with -z. No quoting, so any file name survives. */
export const splitNul = (out) => out.split('\0').filter(Boolean);

/**
 * Paths (from the repo root, forward slashes) that differ from what is deployed.
 *   base           also count the commits from `base` to HEAD
 *   committedOnly  leave the uncommitted tree out
 * Renames are listed as a delete plus an add, so the old path is seen too.
 * Throws when git fails, when `base` is not a commit, and when `base` is not an
 * ancestor of HEAD: changes on the other side of the fork would be missed.
 */
export function listChangedPaths(repoRoot, { base, committedOnly = false } = {}) {
  const set = new Set();
  const add = (args) => splitNul(runGit(repoRoot, args)).forEach((p) => set.add(p));
  if (base) {
    if (runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { allowExit: [1] }) === null) {
      throw new Error(`--base ${base} is not a commit git knows.`);
    }
    if (runGit(repoRoot, ['merge-base', '--is-ancestor', base, 'HEAD'], { allowExit: [1] }) === null) {
      throw new Error(
        `--base ${base} is not an ancestor of HEAD, so commits on its side of the fork would be missed. ` +
          `Give a commit HEAD is built on (try: git merge-base ${base} HEAD), or run with --all.`,
      );
    }
    add(['diff', '--name-only', '--no-renames', '-z', base, 'HEAD']);
  }
  if (!committedOnly) {
    add(['diff', '--name-only', '--no-renames', '-z', 'HEAD']); // staged and unstaged
    add(['ls-files', '--others', '--exclude-standard', '-z']); // untracked
  }
  return [...set];
}

// Files whose change sends every function out again. Paths from the repo root.
const FULL_DEPLOY_FILES = ['functions/package.json', 'functions/package-lock.json', 'functions/tsconfig.json', 'firebase.json'];

/** Does a change to this path (from the repo root, forward slashes) mean a full deploy? */
export function isFullDeployTrigger(relPath) {
  // .env files are uploaded and become the environment of every function.
  return FULL_DEPLOY_FILES.includes(relPath) || /^functions\/\.env[^/]*$/.test(relPath);
}

// ---- small helpers -------------------------------------------------------

export const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** Comments turned into spaces. Every character keeps its place, so offsets still map to lines. */
const blankComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));

/** All files under `dir` (absolute paths), skipping directories named in `skipDirs`. */
export function walkFiles(dir, skipDirs = ['__tests__', 'node_modules']) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirs.includes(entry.name)) out.push(...walkFiles(full, skipDirs));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const isSourceFile = (p) => /\.tsx?$/.test(p) && !p.endsWith('.d.ts');

/** Resolve a relative import in a source file to an existing source file, or null. */
export function resolveSourceImport(fromFile, spec) {
  const raw = path.resolve(path.dirname(fromFile), spec);
  const base = raw.replace(/\.(js|mjs|cjs|ts|tsx)$/, '');
  for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (isFile(cand)) return cand;
  }
  // A data file such as ./x.json is a node of its own.
  if (raw !== base || path.extname(raw)) return isFile(raw) ? raw : null;
  return null;
}

// ---- index.ts: function name -> source file ------------------------------

/**
 * Map every exported function name to the file it comes from.
 * `resolve(spec)` turns a relative import in index.ts into a file path, or null.
 * Throws when a lazy() export does not parse, and on any export it does not
 * understand (`export *`, `export const`, a re-export it cannot resolve):
 * a function it cannot see would be left out without a word.
 * Understood: `export { a, b as c } from './x'`, `export type { T } ...` and lazy().
 */
export function parseIndexExports(src, resolve) {
  const map = new Map();
  const blanked = blankComments(src);
  const lineAt = (offset) => blanked.slice(0, offset).split('\n').length;
  const lineText = (offset) => src.split('\n')[lineAt(offset) - 1].trim();
  let rest = blanked; // what is left once every understood export is taken out
  const consume = (m) => {
    rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
  };
  // A type export emits nothing, so it cannot be a function.
  for (const m of blanked.matchAll(/\bexport\s+type\s*\{[^}]*\}(\s*from\s*['"][^'"]+['"])?/g)) consume(m);
  const reExport = /\bexport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gs;
  for (const m of blanked.matchAll(reExport)) {
    consume(m);
    const file = resolve(m[2]);
    if (!file) {
      throw new Error(`src/index.ts line ${lineAt(m.index)}: the export points at a module that cannot be resolved (${m[2]}).`);
    }
    for (const raw of m[1].split(',')) {
      const name = raw.trim();
      if (!name || /^type\s/.test(name)) continue;
      // `orig as alias`: the deployed name is the alias.
      const deployed = name.includes(' as ') ? name.split(/\s+as\s+/)[1].trim() : name;
      if (deployed) map.set(deployed, file);
    }
  }
  // The word inside a string ('./csv-export') is not an export.
  rest = rest.replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, (m) => ' '.repeat(m.length));
  const unknown = rest.match(/\bexport\b/);
  if (unknown) {
    throw new Error(
      `src/index.ts line ${lineAt(unknown.index)}: an export this script does not understand: ${lineText(unknown.index)}\n` +
        "  It only reads export { a, b } from './x' and lazy(...). Use one of those, or teach parseIndexExports the new form.",
    );
  }
  // Lazy exports: lazy((): typeof import('./x') => require('./x'), ['a', 'b']).
  // index.ts exports almost every function this way so a cold start only loads
  // its own module.
  const reLazyCall = /\blazy\s*\(/g;
  const reLazy = /^lazy\s*\(\s*\(\)\s*:\s*typeof\s+import\s*\(\s*['"]([^'"]+)['"]\s*\)\s*=>\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)\s*,\s*\[([^\]]*)\]\s*\)/;
  const code = stripComments(src);
  for (const call of code.matchAll(reLazyCall)) {
    const rest = code.slice(call.index);
    if (/^lazy\s*\(\s*load\b/.test(rest)) continue; // the helper's own definition
    const m = rest.match(reLazy);
    if (!m || m[1] !== m[2]) {
      throw new Error(`Unparseable lazy() export in src/index.ts near: ${rest.slice(0, 80)}`);
    }
    const file = resolve(m[2]);
    if (!file) throw new Error(`lazy() export points at a missing module: ${m[2]}`);
    for (const raw of m[3].split(',')) {
      const name = raw.trim().replace(/^['"]|['"]$/g, '');
      if (name) map.set(name, file);
    }
  }
  return map;
}

/** index.ts with comments and whitespace removed, to tell code edits from prose edits. */
export const indexCode = (src) => stripComments(src).replace(/\s+/g, '');

/** Stable "name=file" signature, for comparing two revisions of index.ts. */
export const exportSignature = (map, rel = (f) => f) =>
  [...map.entries()].map(([n, f]) => `${n}=${rel(f)}`).sort().join('\n');

// ---- import edges --------------------------------------------------------

// A module can be pulled in several ways, and missing any one of them makes the
// graph under-report, which deploys stale code while reporting success. Dynamic
// import() is the easy one to forget because it carries no `from` keyword. That
// gap is why the August 2026 status page fix landed in bigquery.ts but never
// reached getStatusPage{Heartbeat,Snapshot,Uptime}.
export const IMPORT_PATTERNS = [
  /\bfrom\s*['"](\.[^'"]+)['"]/g, // static import / re-export
  /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g, // dynamic import(), also typeof import()
  /\brequire\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g, // CJS require
  /\bimport\s*['"](\.[^'"]+)['"]/g, // side-effect import: import './x'
];

/** Every relative import specifier the patterns find in `text`. Comments count too: more, never less. */
export function regexSpecs(text) {
  const out = new Set();
  for (const re of IMPORT_PATTERNS) {
    for (const m of text.matchAll(re)) out.add(m[1]);
  }
  return [...out];
}

/**
 * Read imports with the TypeScript parser. Works on source (.ts) and on emitted
 * CommonJS (.js).
 *   edges      [{ spec, eager, reexport }] for every literal import, relative or not
 *   nonLiteral lines holding a require() or import() whose target is not a string
 *   constEnums names of `const enum` declarations
 * `eager` means the module loads as soon as this file loads. A require inside a
 * function body is not eager.
 * `inLazyCall` means the import sits inside the function handed to a
 * `lazy(() => ...)` call, the one place index.ts may defer a module.
 */
export function astImports(ts, text, fileName) {
  const kind = /\.[cm]?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const edges = [];
  const nonLiteral = [];
  const constEnums = [];
  const importsByName = new Map(); // local binding -> edge
  const exportedLocals = new Set();
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const isIife = (node) => {
    if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return false;
    let cur = node;
    while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
    return !!cur.parent && ts.isCallExpression(cur.parent) && cur.parent.expression === cur;
  };

  const isLazyArg = (node) => {
    if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return false;
    let cur = node;
    while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
    const call = cur.parent;
    return !!call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'lazy' && call.arguments[0] === cur;
  };

  const visit = (node, lazy, inLazyCall) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const edge = { spec: node.moduleSpecifier.text, eager: true, inLazyCall: false, reexport: false };
      edges.push(edge);
      // `import type` and `export type` can never emit a require, whatever the
      // target turns into, so they are not re-exports that could come back.
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) importsByName.set(clause.name.text, edge);
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) importsByName.set(nb.name.text, edge);
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) if (!el.isTypeOnly) importsByName.set(el.name.text, edge);
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        edges.push({ spec: node.moduleSpecifier.text, eager: true, inLazyCall: false, reexport: !node.isTypeOnly });
      } else if (!node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          if (!el.isTypeOnly) exportedLocals.add((el.propertyName ?? el.name).text);
        }
      }
    } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
      exportedLocals.add(node.expression.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      if (expr && ts.isStringLiteralLike(expr)) {
        const edge = { spec: expr.text, eager: true, inLazyCall: false, reexport: false };
        edges.push(edge);
        importsByName.set(node.name.text, edge);
      } else {
        nonLiteral.push(lineOf(node));
      }
    } else if (ts.isEnumDeclaration(node)) {
      if (node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ConstKeyword)) constEnums.push(node.name.text);
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isImport) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) edges.push({ spec: arg.text, eager: !lazy, inLazyCall, reexport: false });
        else nonLiteral.push(lineOf(node));
      }
    }
    const childLazy = lazy || (ts.isFunctionLike(node) && !isIife(node));
    const childInLazyCall = inLazyCall || isLazyArg(node);
    ts.forEachChild(node, (child) => visit(child, childLazy, childInLazyCall));
  };
  visit(sf, false, false);

  // `import { X } from './b'` followed by `export { X }` is a re-export too.
  for (const name of exportedLocals) {
    const edge = importsByName.get(name);
    if (edge) edge.reexport = true;
  }
  return { edges, nonLiteral, constEnums };
}

// ---- graphs --------------------------------------------------------------

/**
 * A graph is { edges, eagerEdges, nonLiteral }. The two maps take a file to the
 * set of files it imports. Files are absolute source paths in both the source
 * graph and the lib graph, so the two can be compared. `nonLiteral` lists every
 * require() or import() whose target is computed: no graph can follow those, so
 * one entry means all functions.
 *
 * index is special. Its top-level code runs on every cold start, and a require
 * inside one of its functions may be called from there. So every import in
 * index counts as eager unless it sits inside a `lazy(() => ...)` call.
 */
const isEagerEdge = (edge, file, indexFile) => edge.eager || (file === indexFile && !edge.inLazyCall);
const addEdge = (map, from, to) => {
  if (!map.has(from)) map.set(from, new Set());
  map.get(from).add(to);
};

/** Non-test source files under src. */
export function listSourceFiles(srcDir) {
  return walkFiles(srcDir).filter(isSourceFile);
}

/**
 * The import graph as the source text shows it. It counts type-only imports,
 * so it is always a superset of what runs.
 */
export function buildSourceGraph(srcDir, ts) {
  const files = listSourceFiles(srcDir);
  const indexFile = path.join(srcDir, 'index.ts');
  const edges = new Map();
  const eagerEdges = new Map();
  const reexportEdges = new Map();
  const constEnums = [];
  const nonLiteral = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const spec of regexSpecs(text)) {
      const target = resolveSourceImport(file, spec);
      if (target) addEdge(edges, file, target);
    }
    const ast = astImports(ts, text, file);
    for (const e of ast.edges) {
      if (!e.spec.startsWith('.')) continue;
      const target = resolveSourceImport(file, e.spec);
      if (!target) continue;
      addEdge(edges, file, target);
      if (isEagerEdge(e, file, indexFile)) addEdge(eagerEdges, file, target);
      if (e.reexport) addEdge(reexportEdges, file, target);
    }
    for (const name of ast.constEnums) constEnums.push(`${path.basename(file)}: ${name}`);
    if (ast.nonLiteral.length) {
      nonLiteral.push(`${path.relative(srcDir, file).split(path.sep).join('/')} line ${ast.nonLiteral.join(', ')}`);
    }
  }
  return { files, edges, eagerEdges, reexportEdges, constEnums, nonLiteral };
}

/** The source file an emitted lib file was built from, or null. */
export function libToSource(libFile, libDir, srcDir) {
  const rel = path.relative(libDir, libFile).replace(/\.js$/, '');
  for (const cand of [path.join(srcDir, `${rel}.ts`), path.join(srcDir, `${rel}.tsx`)]) {
    if (isFile(cand)) return cand;
  }
  return null;
}

/**
 * The import graph as the emitted JavaScript shows it. tsc drops imports that
 * are only used as types, so a type-only change does not reach the functions.
 *
 *   orphans    lib .js files with no source file
 *   reasons    why this graph must not be trusted (empty when it is fine).
 *              The source graph is the fallback: it counts type imports too.
 *   nonLiteral computed require() or import() targets, in lib or in source.
 *              The source graph is just as blind to those, so there is no
 *              fallback: selectTargets answers with every function.
 *   regexOnly / astOnly  edge counts seen by one reader and not the other
 *
 * `source` is the result of buildSourceGraph for the same tree. Its re-export
 * edges are unioned in: tsc drops `export { T } from './b'` when T is a type,
 * and it comes back the moment T turns into a value.
 */
export function buildLibGraph(functionsDir, ts, source) {
  const libDir = path.join(functionsDir, 'lib');
  const srcDir = path.join(functionsDir, 'src');
  const edges = new Map();
  const eagerEdges = new Map();
  const regexEdges = new Map();
  const astEdges = new Map();
  const orphans = [];
  const reasons = [];
  const nonLiteral = source.nonLiteral.map((where) => `src/${where}`);
  const indexFile = path.join(srcDir, 'index.ts');
  const libFiles = walkFiles(libDir).filter((f) => f.endsWith('.js'));

  const resolveLib = (fromLib, spec) => {
    const raw = path.resolve(path.dirname(fromLib), spec);
    const base = raw.replace(/\.(js|cjs|mjs)$/, '');
    const out = [];
    for (const cand of [`${base}.js`, path.join(base, 'index.js')]) {
      if (!isFile(cand)) continue;
      const src = libToSource(cand, libDir, srcDir);
      if (src) out.push(src);
    }
    // A data file lives in src only.
    const data = path.join(srcDir, path.relative(libDir, raw));
    if (path.extname(raw) && !/\.(js|cjs|mjs)$/.test(raw) && isFile(data)) out.push(data);
    return out;
  };

  for (const libFile of libFiles) {
    const from = libToSource(libFile, libDir, srcDir);
    if (!from) {
      orphans.push(libFile);
      continue;
    }
    const text = readFileSync(libFile, 'utf8');
    for (const spec of regexSpecs(text)) {
      for (const target of resolveLib(libFile, spec)) {
        addEdge(edges, from, target);
        addEdge(regexEdges, from, target);
      }
    }
    const ast = astImports(ts, text, libFile);
    for (const e of ast.edges) {
      if (!e.spec.startsWith('.')) continue;
      for (const target of resolveLib(libFile, e.spec)) {
        addEdge(edges, from, target);
        addEdge(astEdges, from, target);
        if (isEagerEdge(e, from, indexFile)) addEdge(eagerEdges, from, target);
      }
    }
    if (ast.nonLiteral.length) {
      nonLiteral.push(`${path.relative(functionsDir, libFile).split(path.sep).join('/')} line ${ast.nonLiteral.join(', ')}`);
    }
  }

  for (const [from, targets] of source.reexportEdges) {
    for (const target of targets) {
      addEdge(edges, from, target);
      addEdge(eagerEdges, from, target);
    }
  }
  if (source.constEnums.length) {
    reasons.push(`const enum in source (${source.constEnums.join('; ')}): its values are inlined with no import left behind`);
  }
  try {
    const tsconfig = stripComments(readFileSync(path.join(functionsDir, 'tsconfig.json'), 'utf8'));
    if (/"emitDecoratorMetadata"\s*:\s*true/.test(tsconfig)) reasons.push('emitDecoratorMetadata is on in tsconfig.json');
  } catch {
    reasons.push('tsconfig.json could not be read');
  }

  return { edges, eagerEdges, regexEdges, astEdges, orphans, reasons, nonLiteral };
}

/**
 * Is lib at least as new as source? True when every non-test source file has an
 * emitted .js file that is not older than it.
 */
export function libFreshness(functionsDir) {
  const libDir = path.join(functionsDir, 'lib');
  const srcDir = path.join(functionsDir, 'src');
  const stale = [];
  for (const file of listSourceFiles(srcDir)) {
    const libFile = path.join(libDir, path.relative(srcDir, file).replace(/\.tsx?$/, '.js'));
    let ok = false;
    try {
      ok = statSync(libFile).mtimeMs >= statSync(file).mtimeMs;
    } catch {
      ok = false;
    }
    if (!ok) stale.push(file);
  }
  return { fresh: stale.length === 0, stale };
}

/** Flatten a graph map into "from -> to" strings, for comparing two graphs. */
export function edgeList(map, rel = (f) => f) {
  const out = [];
  for (const [from, targets] of map) for (const to of targets) out.push(`${rel(from)} -> ${rel(to)}`);
  return out.sort();
}

/** Turn "file -> files it imports" into "file -> files that import it". */
export function buildReverseDeps(edges) {
  const reverse = new Map();
  for (const [from, targets] of edges) {
    for (const to of targets) addEdge(reverse, to, from);
  }
  return reverse;
}

/** All files that import `start`, directly or through others. Includes `start`. */
export function affectedBy(reverseDeps, start) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift();
    for (const importer of reverseDeps.get(cur) ?? []) {
      if (!seen.has(importer)) {
        seen.add(importer);
        queue.push(importer);
      }
    }
  }
  return seen;
}

/**
 * Files every function loads on a cold start: what index loads eagerly, and
 * everything those files can reach. Past the first hop it follows lazy imports
 * too, because top-level code may call the function that holds one.
 */
export function coldStartFiles(graph, indexFile) {
  const seen = new Set();
  const queue = [...(graph.eagerEdges.get(indexFile) ?? [])];
  for (const f of queue) seen.add(f);
  while (queue.length) {
    const cur = queue.shift();
    for (const next of graph.edges.get(cur) ?? []) {
      if (!seen.has(next) && next !== indexFile) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/**
 * The first changed source path that is no longer on disk, or undefined. A
 * deleted or renamed file has no node in the graph, so nothing can be said
 * about who used it. Test files are left out: the graphs never read them.
 */
export function missingSource(changed) {
  return changed.find((f) => !f.split(/[\\/]/).includes('__tests__') && !existsSync(f));
}

/**
 * Which functions do these changed files reach?
 *   fnToFile  Map of function name -> source file
 *   graph     { edges, eagerEdges, nonLiteral }
 * Returns { all, targets, missing, computed, coldStartHit }. Every function is
 * selected when a changed path is gone from disk (`missing`), when the code has
 * a require() or import() with a computed target (`computed`), or when a
 * changed file is loaded by every function on cold start (`coldStartHit`).
 */
export function selectTargets({ fnToFile, graph, indexFile, changed }) {
  const allFns = [...fnToFile.keys()].sort();
  const missing = missingSource(changed);
  if (missing) return { all: true, targets: allFns, missing };
  if (graph.nonLiteral?.length) return { all: true, targets: allFns, computed: graph.nonLiteral.join('; ') };
  const cold = coldStartFiles(graph, indexFile);
  const coldStartHit = changed.find((f) => cold.has(f));
  if (coldStartHit) return { all: true, targets: allFns, coldStartHit };

  const reverse = buildReverseDeps(graph.edges);
  const affected = new Set();
  for (const f of changed) for (const a of affectedBy(reverse, f)) affected.add(a);
  const targets = allFns.filter((fn) => affected.has(fnToFile.get(fn)));
  return { all: targets.length === allFns.length, targets, coldStartHit: undefined };
}

/** Split targets into batches of at most `chunk`. Every target lands in exactly one batch. */
export function toBatches(targets, chunk) {
  if (!Number.isInteger(chunk) || chunk < 1) throw new Error(`Bad batch size: ${chunk}`);
  const batches = [];
  for (let i = 0; i < targets.length; i += chunk) batches.push(targets.slice(i, i + chunk));
  return batches;
}

// ---- build hash ----------------------------------------------------------

/**
 * One hash over everything a deploy uploads that a build or an edit can change:
 * lib/**\/*.js, package.json, package-lock.json and any .env* file. Relative
 * paths and contents both count, so a file that appears or vanishes changes it.
 * lib/__tests__ is left out: it is not uploaded, and by the time the hash is
 * taken the tests have already run.
 */
export function hashLib(functionsDir) {
  const files = walkFiles(path.join(functionsDir, 'lib'), ['node_modules', '__tests__']).filter((f) => f.endsWith('.js'));
  for (const name of ['package.json', 'package-lock.json']) {
    const p = path.join(functionsDir, name);
    if (isFile(p)) files.push(p);
  }
  for (const entry of readdirSync(functionsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith('.env')) files.push(path.join(functionsDir, entry.name));
  }
  const rel = (f) => path.relative(functionsDir, f).split(path.sep).join('/');
  const hash = createHash('sha256');
  for (const f of files.sort((a, b) => (rel(a) < rel(b) ? -1 : rel(a) > rel(b) ? 1 : 0))) {
    hash.update(rel(f));
    hash.update('\0');
    hash.update(readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}

// ---- running the batches -------------------------------------------------

const batchLines = (batches, from, to) =>
  batches.slice(from, to).map((b, i) => `    batch ${from + i + 1}: ${b.join(', ')}`).join('\n');

/**
 * What to tell the human after Ctrl+C.
 *   finished  how many batches came back clean
 *   running   index of the batch that was cut short, or null
 */
export function interruptReport(batches, finished, running = null) {
  const lines = ['', '✖ Interrupted (Ctrl+C).'];
  if (finished > 0) lines.push(`  Finished:\n${batchLines(batches, 0, finished)}`);
  else if (running === null) lines.push('  Nothing was deployed.');
  let next = finished;
  if (running !== null) {
    lines.push(`  Cut short, may be partly deployed:\n${batchLines(batches, running, running + 1)}`);
    next = running + 1;
  }
  if (next < batches.length) lines.push(`  Not deployed:\n${batchLines(batches, next, batches.length)}`);
  if (running !== null || next < batches.length) lines.push('  Re-run to deploy the rest.');
  return lines.join('\n');
}

const sleepOrAbort = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });

/**
 * Deploy batch after batch. Nothing in here knows about firebase: `deploy`
 * does the work, so the tests can run this without deploying.
 *   deploy(batch, i)   resolves to an exit code, or to { code, output } with
 *                      what the call printed
 *   beforeBatch(i)     a reason (string) not to start batch i, else null. The
 *                      caller checks the gate stamp and the lock here.
 *   verify(i)          false when lib changed under the run (the fleet is split)
 *   signal             an AbortSignal, aborted on Ctrl+C
 *   commands           { resumeCommand, rerunCommand } for the stop report
 * Batches run one after the other. Before each one it waits as long as
 * waitBeforeBatchMs says, so two write bursts never share a 60 s window.
 * A call that fails, or that prints a quota answer from Google, stops the run
 * with a list of what is live and what is not.
 * Returns { status, finished, exitCode, seconds, batchSeconds, batchWaitSeconds,
 * remaining, stoppedAt }. status is 'done', 'failed', 'quota', 'refused',
 * 'interrupted' or 'split'. `finished` counts the batches that came back
 * clean. `remaining` lists the functions that are not live.
 */
export async function runBatches({
  batches,
  deploy,
  beforeBatch = () => null,
  verify = () => true,
  delaySec = 0,
  signal,
  sleep = sleepOrAbort,
  onProgress = () => {},
  commands = { resumeCommand: 'npm run deploy:changed -- --resume --chunk 20', rerunCommand: 'npm run deploy:changed -- --chunk 20' },
  now = Date.now,
  log = console.log,
  warn = console.warn,
  error = console.error,
}) {
  const t0 = now();
  const batchSeconds = [];
  const batchWaitSeconds = [];
  const started = [];
  const nothing = { updated: [], failed: [], unknown: [], quota: false, quotaLines: [] };
  const result = (status, finished, exitCode, extra = {}) => ({
    status,
    finished,
    exitCode,
    seconds: Math.round((now() - t0) / 1000),
    batchSeconds,
    batchWaitSeconds,
    remaining: batches.slice(finished).flat(),
    stoppedAt: status === 'done' ? null : Math.min(finished, batches.length - 1),
    ...extra,
  });
  for (let i = 0; i < batches.length; i++) {
    if (signal?.aborted) {
      error(interruptReport(batches, i));
      return result('interrupted', i, 130);
    }

    // Keep the write bursts of two batches out of the same 60 s window.
    const waitMs = waitBeforeBatchMs({ started, nextCount: batches[i].length, nowMs: now() });
    if (waitMs > 0) {
      log(`  waiting ${Math.ceil(waitMs / 1000)}s so this batch and the one before cannot write in the same 60 s (limit: 60 writes)`);
      await sleep(waitMs, signal);
      if (signal?.aborted) {
        error(interruptReport(batches, i));
        return result('interrupted', i, 130);
      }
    }
    batchWaitSeconds.push(Math.ceil(waitMs / 1000));

    const refusal = beforeBatch(i);
    if (refusal) {
      batchWaitSeconds.pop();
      error(stopReport({ batches, index: i, parsed: nothing, started: false, reason: refusal, ...commands }));
      return result('refused', i, 1);
    }

    onProgress({ finished: i, running: i });
    log(`\n▶ Batch ${i + 1}/${batches.length}: ${batches[i].join(', ')}`);
    const b0 = now();
    started.push({ atMs: b0, count: batches[i].length });
    const answer = await deploy(batches[i], i);
    const code = typeof answer === 'object' && answer !== null ? answer.code : answer;
    const output = typeof answer === 'object' && answer !== null ? answer.output : undefined;
    const tookSec = Math.round((now() - b0) / 1000);
    batchSeconds.push(tookSec);
    // With no output to read, an exit code of 0 means the whole batch is live.
    const parsed = output === undefined
      ? { ...nothing, updated: code === 0 ? [...batches[i]] : [], unknown: code === 0 ? [] : [...batches[i]] }
      : parseDeployOutput(output, batches[i]);

    if (code !== 0 && signal?.aborted) {
      error(interruptReport(batches, i, i));
      return result('interrupted', i, 130, { remaining: remainingAfterStop(batches, i, parsed) });
    }
    if (code !== 0 || parsed.quota) {
      // A clean exit means every function of the batch went out, whatever the lines say.
      const seen = code === 0 ? { ...parsed, updated: [...batches[i]], failed: [], unknown: [] } : parsed;
      const reason = parsed.quota
        ? `Google's write quota was hit${code === 0 ? ' (the CLI retried and the batch went through)' : ` (exit ${code ?? '?'})`}. Not starting another batch.`
        : `Batch ${i + 1} failed (exit ${code ?? '?'}).`;
      if (parsed.quotaLines.length) error(`\n  Quota lines from the CLI:\n${parsed.quotaLines.slice(0, 5).map((l) => `    ${l}`).join('\n')}`);
      error(stopReport({ batches, index: i, parsed: seen, reason, quota: parsed.quota, ...commands }));
      const finished = code === 0 ? i + 1 : i;
      return result(parsed.quota ? 'quota' : 'failed', finished, code || 1, {
        remaining: remainingAfterStop(batches, i, seen),
        stoppedAt: i,
      });
    }
    log(`  batch ${i + 1} took ${tookSec}s`);
    const slow = slowCallNote(batches[i].length, tookSec);
    if (slow) warn(slow);

    // Did anything rewrite lib while this batch was uploading? Then this batch,
    // or the next one, ships different code than the batches before it.
    if (!verify(i)) {
      error(`\n✖ lib/, package.json or .env changed during batch ${i + 1}. Stopping.`);
      error('  THE FLEET IS SPLIT: the functions below run the build from the start of this run,');
      error(`  except batch ${i + 1}, which may have shipped either version.`);
      error(`  Returned:\n${batchLines(batches, 0, i + 1)}`);
      if (i < batches.length - 1) error(`  Not deployed:\n${batchLines(batches, i + 1, batches.length)}`);
      error('  Something else is building in this tree. Stop it, then re-run the whole deploy.');
      return result('split', i + 1, 1);
    }
    onProgress({ finished: i + 1, running: null });

    if (i < batches.length - 1 && delaySec > 0 && !signal?.aborted) {
      log(`  waiting ${delaySec}s before the next batch (--delay)`);
      await sleep(delaySec * 1000, signal);
    }
  }
  return result('done', batches.length, 0);
}
