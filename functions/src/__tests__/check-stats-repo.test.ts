// The check stats repository against a recording stub: each test states the
// exact read or write the repository sends. The shared in-memory Firestore has
// no count() and no update() with field paths, and here the write method and
// the form of the keys are the whole point.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../check-stats-repo") as typeof import("../check-stats-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Call = unknown[];

/** A client that records what reaches it, under a name, so two clients can be told apart. */
const clientOf = (name: string) => {
  const state = { calls: [] as Call[], stored: undefined as Doc | undefined, count: 0 };
  const client = {
    collection: (collection: string) => ({
      doc: (id: string) => {
        const path = `${collection}/${id}`;
        return {
          id,
          path,
          client: name,
          get: async () => {
            state.calls.push(["doc.get", path]);
            return { id, exists: state.stored !== undefined, data: () => state.stored };
          },
          set: async (...args: unknown[]) => { state.calls.push(["doc.set", path, ...args]); return "written"; },
          update: async (...args: unknown[]) => { state.calls.push(["doc.update", path, ...args]); return "written"; },
        };
      },
      count: () => ({
        get: async () => {
          state.calls.push(["count", collection]);
          return { data: () => ({ count: state.count }) };
        },
      }),
    }),
  };
  return { state, client };
};

const main = clientOf("main");
Object.assign(firestore, main.client);

beforeEach(() => {
  main.state.calls = [];
  main.state.stored = undefined;
  main.state.count = 0;
});

// ── The reference ───────────────────────────────────────────────────────────

test("the reference is the account's document in user_check_stats and costs nothing", () => {
  const ref = repo.checkStatsRef("u1") as unknown as { path: string; client: string };
  assert.equal(ref.path, "user_check_stats/u1");
  assert.equal(ref.client, "main");
  assert.deepEqual(main.state.calls, []);
});

test("a client handed in is the one the reference belongs to", () => {
  const other = clientOf("other");
  const ref = repo.checkStatsRef("u1", other.client as unknown as Firestore) as unknown as { path: string; client: string };
  assert.equal(ref.path, "user_check_stats/u1");
  assert.equal(ref.client, "other");
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("the stats document comes back as stored, in one read", async () => {
  main.state.stored = { checkCount: 2, urlHashes: { h1: "c1" }, "urlHashes.h2": "c2" };
  assert.deepEqual(await repo.getCheckStatsDoc("u1"), { checkCount: 2, urlHashes: { h1: "c1" }, "urlHashes.h2": "c2" });
  assert.deepEqual(main.state.calls, [["doc.get", "user_check_stats/u1"]]);
});

test("a partial document is handed over as it is: judging it is not the repository's job", async () => {
  main.state.stored = { urlHashes: { h1: "c1" } };
  assert.deepEqual(await repo.getCheckStatsDoc("u1"), { urlHashes: { h1: "c1" } });
});

test("no stats document is null, and nothing is written to make one", async () => {
  assert.equal(await repo.getCheckStatsDoc("gone"), null);
  assert.deepEqual(main.state.calls, [["doc.get", "user_check_stats/gone"]]);
});

test("the accounts are counted with one aggregation over the whole collection, no filter", async () => {
  main.state.count = 412;
  assert.equal(await repo.countAccountsWithChecks(), 412);
  assert.deepEqual(main.state.calls, [["count", "user_check_stats"]]);
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("merging is set() with merge on the account's document, the payload untouched", async () => {
  const fields = { urlHashes: { h1: FieldValue.delete() } };
  assert.equal(await repo.mergeCheckStats("u1", fields), "written" as unknown);
  assert.equal(main.state.calls.length, 1);
  const [method, path, payload, options, ...rest] = main.state.calls[0];
  assert.deepEqual([method, path], ["doc.set", "user_check_stats/u1"]);
  assert.equal(payload, fields);
  assert.deepEqual(options, { merge: true });
  assert.deepEqual(rest, []);
});

test("the index repair is one update() whose every field is a FieldPath", async () => {
  const urlHashes = { h1: "c1", h2: "c2" };
  assert.equal(await repo.replaceUrlHashIndex("u1", urlHashes, ["urlHashes.h1", "urlHashes.old"]), "written" as unknown);
  assert.equal(main.state.calls.length, 1);
  const [method, path, ...args] = main.state.calls[0];
  assert.deepEqual([method, path], ["doc.update", "user_check_stats/u1"]);
  assert.equal(args.length, 6);

  // The map goes in whole, under the field `urlHashes`.
  assert.ok(args[0] instanceof FieldPath);
  assert.ok((args[0] as FieldPath).isEqual(new FieldPath("urlHashes")));
  assert.equal(args[1], urlHashes);

  // Each legacy field is ONE segment with the dot in it, never a path into the map.
  for (const [at, key] of [[2, "urlHashes.h1"], [4, "urlHashes.old"]] as const) {
    const fieldPath = args[at];
    assert.ok(fieldPath instanceof FieldPath, `argument ${at} is a FieldPath, not a string`);
    assert.ok(fieldPath.isEqual(new FieldPath(key)));
    assert.ok(!fieldPath.isEqual(new FieldPath("urlHashes", key.slice("urlHashes.".length))));
    assert.ok((args[at + 1] as FieldValue).isEqual(FieldValue.delete()));
  }
});

test("with no legacy fields the repair still replaces the map, and names nothing else", async () => {
  await repo.replaceUrlHashIndex("u1", {}, []);
  const [, , ...args] = main.state.calls[0];
  assert.equal(args.length, 2);
  assert.ok((args[0] as FieldPath).isEqual(new FieldPath("urlHashes")));
  assert.deepEqual(args[1], {});
});

test("the repair never goes through set(), which would store the dotted keys as field names again", async () => {
  await repo.replaceUrlHashIndex("u1", { h1: "c1" }, ["urlHashes.h1"]);
  assert.deepEqual(main.state.calls.map((call) => call[0]), ["doc.update"]);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, the handlers or the checks repository", () => {
  const compiled = readFileSync(join(__dirname, "..", "check-stats-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init", "firebase-admin/firestore"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("import("));
});
