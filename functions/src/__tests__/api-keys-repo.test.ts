// The API keys repository against a recording stub: each test states the exact
// read or write the repository sends, and what it makes of the answer.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../api-keys-repo") as typeof import("../api-keys-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Call = unknown[];

/** Every call that reached the client, in order: queries as one chain, writes as [method, path, ...args]. */
let calls: Call[] = [];
/** What the next query finds. */
let found: Array<{ id: string; data: Doc }> = [];
/** What the next document read finds; undefined is a missing document. */
let stored: Doc | undefined;

const refOf = (collection: string, id: string) => {
  const path = `${collection}/${id}`;
  return {
    id,
    path,
    get: async () => {
      calls.push(["doc.get", path]);
      return { id, exists: stored !== undefined, data: () => stored };
    },
    update: async (...args: unknown[]) => { calls.push(["doc.update", path, ...args]); return "written"; },
    delete: async (...args: unknown[]) => { calls.push(["doc.delete", path, ...args]); return "deleted"; },
  };
};

const queryOf = (chain: Call[]): Record<string, unknown> => ({
  where: (...args: unknown[]) => queryOf([...chain, ["where", ...args]]),
  limit: (...args: unknown[]) => queryOf([...chain, ["limit", ...args]]),
  get: async () => {
    calls.push([...chain, ["get"]]);
    const docs = found.map((row) => ({ id: row.id, data: () => row.data }));
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});

const newBatch = () => ({
  update: (ref: { path: string }, ...args: unknown[]) => { calls.push(["batch.update", ref.path, ...args]); },
});

Object.assign(firestore, {
  collection: (name: string) => ({
    ...queryOf([["collection", name]]),
    doc: (id: string) => refOf(name, id),
    add: async (...args: unknown[]) => { calls.push(["add", name, ...args]); return refOf(name, "new-id"); },
  }),
});

beforeEach(() => {
  calls = [];
  found = [];
  stored = undefined;
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("the reference points into apiKeys and costs nothing", () => {
  assert.equal(repo.apiKeyRef("k1").path, "apiKeys/k1");
  assert.deepEqual(calls, []);
});

test("a key comes back with its id apart from the stored document, in one read", async () => {
  stored = { userId: "u1", hash: "h", enabled: true, id: "stale" };
  assert.deepEqual(await repo.getApiKeyById("k1"), { id: "k1", data: { userId: "u1", hash: "h", enabled: true, id: "stale" } });
  assert.deepEqual(calls, [["doc.get", "apiKeys/k1"]]);
});

test("a missing key is null, not an error", async () => {
  assert.equal(await repo.getApiKeyById("gone"), null);
  assert.deepEqual(calls, [["doc.get", "apiKeys/gone"]]);
});

test("the auth lookup is one query: hash equals, limit 1", async () => {
  found = [{ id: "k1", data: { userId: "u1", hash: "abc", enabled: true } }];
  assert.deepEqual(await repo.findApiKeyByHash("abc"), { id: "k1", data: { userId: "u1", hash: "abc", enabled: true } });
  assert.deepEqual(calls, [[["collection", "apiKeys"], ["where", "hash", "==", "abc"], ["limit", 1], ["get"]]]);
});

test("an unknown hash is null after the same single query", async () => {
  assert.equal(await repo.findApiKeyByHash("nope"), null);
  assert.deepEqual(calls, [[["collection", "apiKeys"], ["where", "hash", "==", "nope"], ["limit", 1], ["get"]]]);
});

test("the account's keys are asked for by userId only, and come back as rows", async () => {
  found = [
    { id: "a", data: { userId: "u1", enabled: true, createdAt: 1 } },
    { id: "b", data: { userId: "u1", enabled: false, disabledReason: "plan_downgrade", createdAt: 2 } },
  ];
  assert.deepEqual(await repo.listApiKeysForAccount("u1"), found);
  assert.deepEqual(calls, [[["collection", "apiKeys"], ["where", "userId", "==", "u1"], ["get"]]]);
});

test("an account without keys is an empty list", async () => {
  assert.deepEqual(await repo.listApiKeysForAccount("u1"), []);
  assert.equal(calls.length, 1);
});

test("the enabled keys are filtered by Firestore: userId, then enabled equals true", async () => {
  found = [{ id: "a", data: { userId: "u1", enabled: true, createdAt: 1 } }];
  assert.deepEqual(await repo.listEnabledApiKeysForAccount("u1"), found);
  assert.deepEqual(calls, [[
    ["collection", "apiKeys"], ["where", "userId", "==", "u1"], ["where", "enabled", "==", true], ["get"],
  ]]);
});

test("a member's keys are asked for by the owner's userId and the member's createdByUid", async () => {
  found = [{ id: "a", data: { userId: "owner", createdByUid: "member", enabled: true } }];
  assert.deepEqual(await repo.listApiKeysMadeByMember("owner", "member"), found);
  assert.deepEqual(calls, [[
    ["collection", "apiKeys"], ["where", "userId", "==", "owner"], ["where", "createdByUid", "==", "member"], ["get"],
  ]]);
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("a new key is stored with add(), untouched, and only its id comes back", async () => {
  const data = { userId: "u1", name: "CI", hash: "h", prefix: "ek_live_abcd", last4: "wxyz", enabled: true, createdAt: 5 };
  assert.equal(await repo.addApiKey(data), "new-id");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["add", "apiKeys"]);
  assert.equal(calls[0][2], data);
  assert.equal(calls[0].length, 3);
});

test("updating is update() on the key's own document, with the fields as given", async () => {
  const fields = { enabled: false, disabledReason: "revoked", lastUsedAt: 9 };
  assert.equal(await repo.updateApiKeyFields("k1", fields), "written" as unknown);
  assert.deepEqual(calls, [["doc.update", "apiKeys/k1", fields]]);
  assert.equal(calls[0][2], fields);
});

test("the returned promise is the write itself, so a caller can let it fail quietly", async () => {
  const failing = new Error("no such document");
  Object.assign(firestore, {
    collection: () => ({ doc: () => ({ update: () => Promise.reject(failing) }) }),
  });
  try {
    await assert.rejects(repo.updateApiKeyFields("gone", { lastUsedAt: 1, lastUsedPath: "/v1/checks" }), failing);
  } finally {
    Object.assign(firestore, {
      collection: (name: string) => ({
        ...queryOf([["collection", name]]),
        doc: (id: string) => refOf(name, id),
        add: async (...args: unknown[]) => { calls.push(["add", name, ...args]); return refOf(name, "new-id"); },
      }),
    });
  }
});

test("with a batch the update joins the batch and nothing is written here", () => {
  const batch = newBatch() as unknown as FirebaseFirestore.WriteBatch;
  const fields = { enabled: false, disabledReason: "team_member_removed" };
  assert.equal(repo.updateApiKeyFields("k1", fields, batch), undefined);
  assert.deepEqual(calls, [["batch.update", "apiKeys/k1", fields]]);
});

test("deleting is delete() on the key's own document, with no precondition", async () => {
  assert.equal(await repo.deleteApiKeyDoc("k1"), "deleted" as unknown);
  assert.deepEqual(calls, [["doc.delete", "apiKeys/k1"]]);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, logging or the handlers", () => {
  const compiled = readFileSync(join(__dirname, "..", "api-keys-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("logger"));
  assert.ok(!compiled.includes("import("));
});
