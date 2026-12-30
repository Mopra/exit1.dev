// The user logs repository (users/{uid}/manualLogs and users/{uid}/logNotes)
// against the in-memory Firestore the callable tests use.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeFirestore } from "./fake-firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../user-logs-repo") as typeof import("../user-logs-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

beforeEach(() => db.reset());

// The fake names a subcollection by its whole path.
const MANUAL = "users/u1/manualLogs";
const NOTES = "users/u1/logNotes";

/**
 * The shared fake ignores orderBy arguments and does not tell set from update
 * in what it records, so the exact shape of each call is checked against this
 * recorder instead: it notes every call in order, each with the path it was
 * made on, and answers queries with `docs` and document reads with `stored`.
 */
async function recording<T>(
  run: () => Promise<T>,
  answers: { docs?: Array<{ id: string; data: Record<string, unknown> }>; stored?: Record<string, unknown> | null } = {},
): Promise<{ result: T; calls: unknown[][] }> {
  const calls: unknown[][] = [];
  const docRef = (path: string, id: string) => ({
    id,
    path: `${path}/${id}`,
    collection: (name: string) => collectionRef(`${path}/${id}/${name}`),
    get: async () => {
      calls.push(["doc.get", `${path}/${id}`]);
      const stored = answers.stored ?? null;
      return { id, exists: stored !== null, data: () => stored ?? undefined };
    },
    set: async (...args: unknown[]) => { calls.push(["doc.set", `${path}/${id}`, ...args]); },
    update: async (...args: unknown[]) => { calls.push(["doc.update", `${path}/${id}`, ...args]); },
    delete: async (...args: unknown[]) => { calls.push(["doc.delete", `${path}/${id}`, ...args]); },
  });
  const collectionRef = (path: string) => {
    const step = (name: string) => (...args: unknown[]) => {
      calls.push([name, path, ...args]);
      return query;
    };
    const query: Record<string, unknown> = {
      where: step("where"),
      orderBy: step("orderBy"),
      limit: step("limit"),
      get: async () => {
        calls.push(["get", path]);
        return {
          docs: (answers.docs ?? []).map((doc) => ({ id: doc.id, ref: docRef(path, doc.id), data: () => doc.data })),
        };
      },
    };
    return {
      ...query,
      // No id asked means a fresh one, as the real client makes.
      doc: (id?: string) => docRef(path, id ?? "fresh-id"),
    };
  };
  const client = firestore as unknown as { collection: (name: string) => unknown };
  const real = client.collection;
  client.collection = (name: string) => collectionRef(name);
  try {
    return { result: await run(), calls };
  } finally {
    client.collection = real;
  }
}

// ── Manual logs: the query ──────────────────────────────────────────────────

test("manual logs without bounds: the check filter, then the order, then the limit", async () => {
  const docs = [{ id: "m1", data: { id: "stored", websiteId: "c1", timestamp: 5 } }];
  const { result, calls } = await recording(() => repo.listManualLogs("u1", "c1", { limit: 500 }), { docs });
  assert.deepEqual(calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 500],
    ["get", MANUAL],
  ]);
  // A stored id field stays in the data and does not replace the document id.
  assert.deepEqual(result, [{ id: "m1", data: { id: "stored", websiteId: "c1", timestamp: 5 } }]);
});

test("manual logs with both bounds: lower bound before upper bound, both inclusive", async () => {
  const { calls } = await recording(() => repo.listManualLogs("u1", "c1", { start: 100, end: 200, limit: 50 }));
  assert.deepEqual(calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", ">=", 100],
    ["where", MANUAL, "timestamp", "<=", 200],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 50],
    ["get", MANUAL],
  ]);
});

test("manual logs with one bound only ask for that bound", async () => {
  const onlyStart = await recording(() => repo.listManualLogs("u1", "c1", { start: 100, limit: 50 }));
  assert.deepEqual(onlyStart.calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", ">=", 100],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 50],
    ["get", MANUAL],
  ]);
  const onlyEnd = await recording(() => repo.listManualLogs("u1", "c1", { end: 200, limit: 50 }));
  assert.deepEqual(onlyEnd.calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", "<=", 200],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 50],
    ["get", MANUAL],
  ]);
});

test("a bound of zero is still a bound, and an undefined one is none", async () => {
  const zero = await recording(() => repo.listManualLogs("u1", "c1", { start: 0, end: undefined, limit: 5 }));
  assert.deepEqual(zero.calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", ">=", 0],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 5],
    ["get", MANUAL],
  ]);
});

test("manual logs hold only this check inside the bounds, capped, in one query and no write", async () => {
  db.put(MANUAL, "early", { websiteId: "c1", timestamp: 99 });
  db.put(MANUAL, "low", { websiteId: "c1", timestamp: 100, message: "a" });
  db.put(MANUAL, "other", { websiteId: "c2", timestamp: 150 });
  db.put(MANUAL, "high", { websiteId: "c1", timestamp: 200, message: "b" });
  db.put(MANUAL, "late", { websiteId: "c1", timestamp: 201 });
  db.put("users/u2/manualLogs", "foreign", { websiteId: "c1", timestamp: 150 });
  const found = await repo.listManualLogs("u1", "c1", { start: 100, end: 200, limit: 500 });
  assert.deepEqual(found, [
    { id: "low", data: { websiteId: "c1", timestamp: 100, message: "a" } },
    { id: "high", data: { websiteId: "c1", timestamp: 200, message: "b" } },
  ]);
  assert.deepEqual(db.reads, [MANUAL]);
  assert.equal((await repo.listManualLogs("u1", "c1", { limit: 1 })).length, 1);
  assert.equal(db.ids(MANUAL).length, 5);
});

// ── Manual logs: creation ───────────────────────────────────────────────────

test("a new manual log is one set() on a fresh reference, payload untouched, and the id comes back", async () => {
  const payload = { userId: "u1", websiteId: "c1", message: "hello", status: "online", timestamp: 7 };
  const { result, calls } = await recording(() => repo.addManualLogDoc("u1", payload));
  assert.equal(result, "fresh-id");
  // set() with the payload alone: no merge option, and no id added to it.
  assert.deepEqual(calls, [["doc.set", `${MANUAL}/fresh-id`, payload]]);
  assert.equal(calls[0][2], payload);
});

test("a new manual log is stored as given under the id handed back, with no read", async () => {
  const id = await repo.addManualLogDoc("u1", { userId: "u1", websiteId: "c1", type: "maintenance_start" });
  assert.deepEqual(db.ids(MANUAL), [id]);
  assert.deepEqual(db.peek(MANUAL, id), { userId: "u1", websiteId: "c1", type: "maintenance_start" });
  assert.deepEqual(db.reads, []);
  const second = await repo.addManualLogDoc("u1", { userId: "u1", websiteId: "c1" });
  assert.notEqual(second, id);
});

// ── Log notes ───────────────────────────────────────────────────────────────

test("the notes of a log row are one equality filter on logKey and nothing else", async () => {
  const docs = [{ id: "n1", data: { id: "stored", logKey: "c1:l1", message: "x", createdAt: 3 } }];
  const { result, calls } = await recording(() => repo.listLogNotes("u1", "c1:l1"), { docs });
  assert.deepEqual(calls, [["where", NOTES, "logKey", "==", "c1:l1"], ["get", NOTES]]);
  assert.deepEqual(result, [{ id: "n1", data: { id: "stored", logKey: "c1:l1", message: "x", createdAt: 3 } }]);
});

test("the notes list holds only that log row of that user, in one query", async () => {
  db.put(NOTES, "a", { logKey: "c1:l1", message: "one" });
  db.put(NOTES, "b", { logKey: "c1:l2", message: "two" });
  db.put(NOTES, "c", { logKey: "c1:l1", message: "three" });
  db.put("users/u2/logNotes", "d", { logKey: "c1:l1", message: "foreign" });
  assert.deepEqual(await repo.listLogNotes("u1", "c1:l1"), [
    { id: "a", data: { logKey: "c1:l1", message: "one" } },
    { id: "c", data: { logKey: "c1:l1", message: "three" } },
  ]);
  assert.deepEqual(db.reads, [NOTES]);
});

test("one note comes back as stored, in one read of its own document", async () => {
  const stored = { userId: "u1", logKey: "c1:l1", message: "x" };
  const { result, calls } = await recording(() => repo.getLogNote("u1", "n1"), { stored });
  assert.deepEqual(calls, [["doc.get", `${NOTES}/n1`]]);
  assert.deepEqual(result, stored);
});

test("a missing note is null, not an error, and nothing is written", async () => {
  assert.equal(await repo.getLogNote("u1", "gone"), null);
  assert.deepEqual(db.reads, [NOTES]);
  assert.deepEqual(db.ids(NOTES), []);
  db.put(NOTES, "n1", { userId: "u1", logKey: "c1:l1" });
  assert.deepEqual(await repo.getLogNote("u1", "n1"), { userId: "u1", logKey: "c1:l1" });
});

test("a new note is one set() on a fresh reference, payload untouched, and the id comes back", async () => {
  const payload = { userId: "u1", createdBy: "actor", websiteId: "c1", logId: "l1", logKey: "c1:l1", message: "x" };
  const { result, calls } = await recording(() => repo.addLogNoteDoc("u1", payload));
  assert.equal(result, "fresh-id");
  assert.deepEqual(calls, [["doc.set", `${NOTES}/fresh-id`, payload]]);
  assert.equal(calls[0][2], payload);
});

test("a new note is stored as given under the id handed back, with no read", async () => {
  const id = await repo.addLogNoteDoc("u1", { userId: "u1", logKey: "c1:l1", message: "x" });
  assert.deepEqual(db.ids(NOTES), [id]);
  assert.deepEqual(db.peek(NOTES, id), { userId: "u1", logKey: "c1:l1", message: "x" });
  assert.deepEqual(db.reads, []);
});

test("changing a note is update() on its document with the fields untouched, never set()", async () => {
  const fields = { message: "new", updatedAt: 9 };
  const { calls } = await recording(() => repo.updateLogNoteFields("u1", "n1", fields));
  assert.deepEqual(calls, [["doc.update", `${NOTES}/n1`, fields]]);
});

test("changing a note leaves the fields it does not name, and reads nothing", async () => {
  db.put(NOTES, "n1", { userId: "u1", logKey: "c1:l1", message: "old", createdAt: 1, updatedAt: 1 });
  await repo.updateLogNoteFields("u1", "n1", { message: "new", updatedAt: 9 });
  assert.deepEqual(db.peek(NOTES, "n1"), { userId: "u1", logKey: "c1:l1", message: "new", createdAt: 1, updatedAt: 9 });
  assert.deepEqual(db.reads, []);
});

test("deleting a note is delete() on its document, with no argument and no read", async () => {
  const { calls } = await recording(() => repo.deleteLogNoteDoc("u1", "n1"));
  assert.deepEqual(calls, [["doc.delete", `${NOTES}/n1`]]);
});

test("deleting a note removes that note only", async () => {
  db.put(NOTES, "n1", { message: "a" });
  db.put(NOTES, "n2", { message: "b" });
  await repo.deleteLogNoteDoc("u1", "n1");
  assert.deepEqual(db.ids(NOTES), ["n2"]);
  assert.deepEqual(db.reads, []);
  await repo.deleteLogNoteDoc("u1", "gone");
  assert.deepEqual(db.ids(NOTES), ["n2"]);
});

// ── Both, for account deletion ──────────────────────────────────────────────

test("the refs for deletion are two bare gets, one per subcollection, no filter and no limit", async () => {
  const { calls } = await recording(() => repo.listUserLogRefs("u1"));
  assert.deepEqual(calls, [["get", MANUAL], ["get", NOTES]]);
});

test("the refs for deletion point at every document of both subcollections, manual logs first", async () => {
  db.put(MANUAL, "m1", { websiteId: "c1" });
  db.put(MANUAL, "m2", { websiteId: "c2" });
  db.put(NOTES, "n1", { logKey: "c1:l1" });
  db.put("users/u2/manualLogs", "foreign", { websiteId: "c1" });
  const refs = (await repo.listUserLogRefs("u1")) as unknown as Array<{ id: string; collectionName: string }>;
  assert.deepEqual(
    refs.map((ref) => [ref.collectionName, ref.id]),
    [[MANUAL, "m1"], [MANUAL, "m2"], [NOTES, "n1"]],
  );
  assert.deepEqual(db.reads, [MANUAL, NOTES]);
  // A list, not a delete: everything is still there.
  assert.deepEqual(db.ids(MANUAL), ["m1", "m2"]);
  assert.deepEqual(db.ids(NOTES), ["n1"]);
});

test("a user without logs gives no refs", async () => {
  assert.deepEqual(await repo.listUserLogRefs("u1"), []);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, the handlers or the other repositories", () => {
  const compiled = readFileSync(join(__dirname, "..", "user-logs-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("import("));
});
