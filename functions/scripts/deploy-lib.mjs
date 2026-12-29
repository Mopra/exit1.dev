/**
 * deploy-lib.mjs: the logic behind deploy-changed.mjs and predeploy.mjs.
 *
 * Nothing here deploys, builds or deletes. Every function works on the paths it
 * is given, so the tests in __tests__/ can run it against fixtures in a temp
 * folder and against the real tree without touching either.
 *
 * Rule for all of it: when in doubt, deploy more, never less.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const CHUNK_DEFAULT = 20;
export const CHUNK_MAX = 30; // Google allows 60 writes per 60 s. One function is one write.
export const HASH_ENV = 'EXIT1_PREBUILT_LIB_HASH';
export const SKIP_TESTS_ENV = 'EXIT1_SKIP_TESTS';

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
    chunk: CHUNK_DEFAULT,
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
      if (n < 1 || n > CHUNK_MAX) throw new Error(`--chunk must be 1 to ${CHUNK_MAX}, got ${n}.`);
      opt.chunk = n;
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
  return opt;
}

// ---- small helpers -------------------------------------------------------

export const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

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
 * Throws when a lazy() export does not parse: mapping a function to nothing
 * would under-deploy without a word.
 */
export function parseIndexExports(src, resolve) {
  const map = new Map();
  const reExport = /export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gs;
  for (const m of src.matchAll(reExport)) {
    const file = resolve(m[2]);
    if (!file) continue;
    for (const raw of stripComments(m[1]).split(',')) {
      const name = raw.trim();
      if (!name) continue;
      // `orig as alias`: the deployed name is the alias.
      const deployed = name.includes(' as ') ? name.split(/\s+as\s+/)[1].trim() : name;
      if (deployed) map.set(deployed, file);
    }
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

  const visit = (node, lazy) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const edge = { spec: node.moduleSpecifier.text, eager: true, reexport: false };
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
        edges.push({ spec: node.moduleSpecifier.text, eager: true, reexport: !node.isTypeOnly });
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
        const edge = { spec: expr.text, eager: true, reexport: false };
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
        if (arg && ts.isStringLiteralLike(arg)) edges.push({ spec: arg.text, eager: !lazy, reexport: false });
        else nonLiteral.push(lineOf(node));
      }
    }
    const childLazy = lazy || (ts.isFunctionLike(node) && !isIife(node));
    ts.forEachChild(node, (child) => visit(child, childLazy));
  };
  visit(sf, false);

  // `import { X } from './b'` followed by `export { X }` is a re-export too.
  for (const name of exportedLocals) {
    const edge = importsByName.get(name);
    if (edge) edge.reexport = true;
  }
  return { edges, nonLiteral, constEnums };
}

// ---- graphs --------------------------------------------------------------

/**
 * A graph is { edges, eagerEdges }. Both map a file to the set of files it
 * imports. Files are absolute source paths in both the source graph and the lib
 * graph, so the two can be compared.
 */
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
  const edges = new Map();
  const eagerEdges = new Map();
  const reexportEdges = new Map();
  const constEnums = [];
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
      if (e.eager) addEdge(eagerEdges, file, target);
      if (e.reexport) addEdge(reexportEdges, file, target);
    }
    for (const name of ast.constEnums) constEnums.push(`${path.basename(file)}: ${name}`);
  }
  return { files, edges, eagerEdges, reexportEdges, constEnums };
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
 *   reasons    why this graph must not be trusted (empty when it is fine)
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
        if (e.eager) addEdge(eagerEdges, from, target);
      }
    }
    if (ast.nonLiteral.length) {
      reasons.push(`${path.relative(functionsDir, libFile)} has a require() or import() with a computed target (line ${ast.nonLiteral.join(', ')})`);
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

  return { edges, eagerEdges, regexEdges, astEdges, orphans, reasons };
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
 * Which functions do these changed files reach?
 *   fnToFile  Map of function name -> source file
 *   graph     { edges, eagerEdges }
 * Returns { all, targets, coldStartHit }. `all` is true when a changed file is
 * loaded by every function on cold start.
 */
export function selectTargets({ fnToFile, graph, indexFile, changed }) {
  const allFns = [...fnToFile.keys()].sort();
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
 */
export function hashLib(functionsDir) {
  const files = walkFiles(path.join(functionsDir, 'lib'), ['node_modules']).filter((f) => f.endsWith('.js'));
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
