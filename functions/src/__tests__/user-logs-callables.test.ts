// The log note and manual log callables against a recording Firestore: every
// read and write on users/{uid}/logNotes and users/{uid}/manualLogs, in order,
// and the reply of each callable field by field.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeClerk, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const notes = require("../log-notes") as typeof import("../log-notes");
const manual = require("../manual-logs") as typeof import("../manual-logs");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;

const USER = "u1";
const NOTES = `users/${USER}/logNotes`;
const MANUAL = `users/${USER}/manualLogs`;

/** Documents by full path, for document reads. */
let stored: Record<string, Doc> = {};
/** What a query on a collection path answers, in this order. */
let queryDocs: Record<string, Array<{ id: string; data: Doc }>> = {};
/** Every call on the two log subcollections, in order. */
let calls: unknown[][] = [];

const isLogPath = (path: string) => path.startsWith(`users/${USER}/`);
const note = (path: string, entry: unknown[]) => { if (isLogPath(path)) calls.push(entry); };

const docRef = (path: string, id: string): Record<string, unknown> => ({
  id,
  path: `${path}/${id}`,
  collection: (name: string) => collectionRef(`${path}/${id}/${name}`),
  get: async () => {
    note(path, ["doc.get", `${path}/${id}`]);
    const data = stored[`${path}/${id}`];
    return { id, exists: data !== undefined, data: () => data };
  },
  set: async (...args: unknown[]) => { note(path, ["doc.set", `${path}/${id}`, ...args]); },
  update: async (...args: unknown[]) => { note(path, ["doc.update", `${path}/${id}`, ...args]); },
  delete: async (...args: unknown[]) => { note(path, ["doc.delete", `${path}/${id}`, ...args]); },
});

function collectionRef(path: string): Record<string, unknown> {
  const step = (name: string) => (...args: unknown[]) => {
    note(path, [name, path, ...args]);
    return query;
  };
  const query: Record<string, unknown> = {
    where: step("where"),
    orderBy: step("orderBy"),
    limit: step("limit"),
    get: async () => {
      note(path, ["get", path]);
      const docs = (queryDocs[path] ?? []).map((doc) => ({ id: doc.id, data: () => doc.data }));
      return { docs, size: docs.length, empty: docs.length === 0 };
    },
  };
  // No id asked means a fresh one, as the real client makes.
  return { ...query, doc: (id?: string) => docRef(path, id ?? "fresh-id") };
}

Object.assign(firestore, { collection: (name: string) => collectionRef(name) });

const setTier = (tier: string) => {
  stored[`users/${USER}`] = { tier, subscribedPlanKey: tier, tierSource: "clerk", tierUpdatedAt: Date.now() };
};

beforeEach(() => {
  resetClerk();
  calls = [];
  queryDocs = {};
  stored = { "checks/c1": { userId: USER }, "checks/other": { userId: "someone-else" } };
  setTier("pro");
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid: USER, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

const rejectsWith = (promise: Promise<unknown>, code: string, message: string) =>
  assert.rejects(promise, (error: { code?: string; message?: string }) => {
    assert.equal(error.code, code);
    assert.equal(error.message, message);
    return true;
  });

// ── getLogNotes ─────────────────────────────────────────────────────────────

test("getLogNotes: one query by logKey, newest first, the document id wins over a stored id", async () => {
  queryDocs[NOTES] = [
    { id: "n1", data: { id: "stored", userId: USER, createdBy: "x", logKey: "c1:7", logId: "7", websiteId: "c1", message: "old", createdAt: 10, updatedAt: 11 } },
    { id: "n2", data: { logId: "7", websiteId: "c1", message: "new", createdAt: 30, updatedAt: 31 } },
    { id: "n3", data: { logId: "7", websiteId: "c1", message: "mid", createdAt: 20, updatedAt: 21 } },
  ];
  const reply = await call(notes.getLogNotes, { websiteId: "c1", logId: 7 });
  assert.deepEqual(calls, [
    ["where", NOTES, "logKey", "==", "c1:7"],
    ["get", NOTES],
  ]);
  assert.deepEqual(reply, {
    success: true,
    data: [
      { id: "n2", logId: "7", websiteId: "c1", message: "new", createdAt: 30, updatedAt: 31 },
      { id: "n3", logId: "7", websiteId: "c1", message: "mid", createdAt: 20, updatedAt: 21 },
      { id: "n1", logId: "7", websiteId: "c1", message: "old", createdAt: 10, updatedAt: 11 },
    ],
  });
  assert.deepEqual(reply.data.map((row: Doc) => Object.keys(row)), Array(3).fill(["id", "logId", "websiteId", "message", "createdAt", "updatedAt"]));
});

test("getLogNotes: a check of another account is refused before any note is read", async () => {
  await assert.rejects(call(notes.getLogNotes, { websiteId: "other", logId: "7" }));
  assert.deepEqual(calls, []);
});

// ── addLogNote ──────────────────────────────────────────────────────────────

test("addLogNote: one set without merge under a fresh id, the reply carries that id", async () => {
  const before = Date.now();
  const reply = await call(notes.addLogNote, { websiteId: "c1", logId: 7, message: "  hello  " });
  assert.equal(calls.length, 1);
  const [method, path, payload, ...rest] = calls[0] as [string, string, Doc, ...unknown[]];
  assert.equal(method, "doc.set");
  assert.equal(path, `${NOTES}/fresh-id`);
  assert.deepEqual(rest, []);
  const now = payload.createdAt as number;
  assert.ok(now >= before && now <= Date.now());
  assert.deepEqual(payload, {
    userId: USER,
    createdBy: USER,
    websiteId: "c1",
    logId: "7",
    logKey: "c1:7",
    message: "hello",
    createdAt: now,
    updatedAt: now,
  });
  assert.deepEqual(Object.keys(payload), ["userId", "createdBy", "websiteId", "logId", "logKey", "message", "createdAt", "updatedAt"]);
  assert.deepEqual(reply, {
    success: true,
    data: { id: "fresh-id", logId: "7", websiteId: "c1", message: "hello", createdAt: now, updatedAt: now },
  });
});

test("addLogNote: not on Pro means no write", async () => {
  setTier("nano");
  await rejectsWith(
    call(notes.addLogNote, { websiteId: "c1", logId: "7", message: "hello" }),
    "permission-denied",
    "Log comments are available on the Pro plan. Please upgrade to access this feature.",
  );
  assert.deepEqual(calls, []);
});

// ── updateLogNote ───────────────────────────────────────────────────────────

test("updateLogNote: one read, then one update of message and updatedAt", async () => {
  stored[`${NOTES}/42`] = { userId: USER, logKey: "c1:7", logId: "7", websiteId: "c1", message: "old", createdAt: 10, updatedAt: 11 };
  const before = Date.now();
  // A numeric note id is turned into a string, as before.
  const reply = await call(notes.updateLogNote, { websiteId: "c1", logId: "7", noteId: 42, message: " changed " });
  const updatedAt = reply.data.updatedAt as number;
  assert.ok(updatedAt >= before && updatedAt <= Date.now());
  assert.deepEqual(calls, [
    ["doc.get", `${NOTES}/42`],
    ["doc.update", `${NOTES}/42`, { message: "changed", updatedAt }],
  ]);
  assert.deepEqual(reply, {
    success: true,
    data: { id: "42", logId: "7", websiteId: "c1", message: "changed", createdAt: 10, updatedAt },
  });
});

test("updateLogNote: a missing note is not-found and nothing is written", async () => {
  await rejectsWith(
    call(notes.updateLogNote, { websiteId: "c1", logId: "7", noteId: "gone", message: "x" }),
    "not-found",
    "Log note not found",
  );
  assert.deepEqual(calls, [["doc.get", `${NOTES}/gone`]]);
});

test("updateLogNote: a note of another log row or another user is Access denied", async () => {
  stored[`${NOTES}/a`] = { userId: USER, logKey: "c1:8" };
  stored[`${NOTES}/b`] = { userId: "someone-else", logKey: "c1:7" };
  for (const noteId of ["a", "b"]) {
    await rejectsWith(
      call(notes.updateLogNote, { websiteId: "c1", logId: "7", noteId, message: "x" }),
      "permission-denied",
      "Access denied",
    );
  }
  assert.deepEqual(calls, [["doc.get", `${NOTES}/a`], ["doc.get", `${NOTES}/b`]]);
});

// ── deleteLogNote ───────────────────────────────────────────────────────────

test("deleteLogNote: one read, then one delete", async () => {
  stored[`${NOTES}/42`] = { userId: USER, logKey: "c1:7" };
  const reply = await call(notes.deleteLogNote, { websiteId: "c1", logId: 7, noteId: 42 });
  assert.deepEqual(calls, [
    ["doc.get", `${NOTES}/42`],
    ["doc.delete", `${NOTES}/42`],
  ]);
  assert.deepEqual(reply, { success: true });
});

test("deleteLogNote: missing is not-found, a foreign note is Access denied, neither deletes", async () => {
  await rejectsWith(call(notes.deleteLogNote, { websiteId: "c1", logId: "7", noteId: "gone" }), "not-found", "Log note not found");
  stored[`${NOTES}/a`] = { userId: USER, logKey: "c1:8" };
  stored[`${NOTES}/b`] = { userId: "someone-else", logKey: "c1:7" };
  for (const noteId of ["a", "b"]) {
    await rejectsWith(call(notes.deleteLogNote, { websiteId: "c1", logId: "7", noteId }), "permission-denied", "Access denied");
  }
  assert.deepEqual(calls, [["doc.get", `${NOTES}/gone`], ["doc.get", `${NOTES}/a`], ["doc.get", `${NOTES}/b`]]);
});

// ── getManualLogs ───────────────────────────────────────────────────────────

const LOG_KEYS = ["id", "websiteId", "message", "status", "timestamp", "createdAt", "updatedAt"];

test("getManualLogs without bounds: check filter, order, default limit; rows keep the query order", async () => {
  queryDocs[MANUAL] = [
    { id: "m2", data: { id: "stored", userId: USER, createdBy: "x", websiteId: "c1", message: "b", status: "offline", timestamp: 9, createdAt: 1, updatedAt: 2 } },
    { id: "m1", data: { websiteId: "c1", message: "a", timestamp: 5, createdAt: 3, updatedAt: 4 } },
    { id: "m0", data: { websiteId: "c1", message: "c", status: "", timestamp: 1, createdAt: 5, updatedAt: 6 } },
  ];
  const reply = await call(manual.getManualLogs, { websiteId: "c1" });
  assert.deepEqual(calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 500],
    ["get", MANUAL],
  ]);
  assert.deepEqual(reply, {
    success: true,
    data: [
      { id: "m2", websiteId: "c1", message: "b", status: "offline", timestamp: 9, createdAt: 1, updatedAt: 2 },
      { id: "m1", websiteId: "c1", message: "a", status: "unknown", timestamp: 5, createdAt: 3, updatedAt: 4 },
      { id: "m0", websiteId: "c1", message: "c", status: "unknown", timestamp: 1, createdAt: 5, updatedAt: 6 },
    ],
  });
  assert.deepEqual(reply.data.map((row: Doc) => Object.keys(row)), Array(3).fill(LOG_KEYS));
});

test("getManualLogs with both bounds and a limit: lower bound, upper bound, order, the asked limit", async () => {
  await call(manual.getManualLogs, { websiteId: "c1", startDate: 100, endDate: 200, limit: 20 });
  assert.deepEqual(calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", ">=", 100],
    ["where", MANUAL, "timestamp", "<=", 200],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 20],
    ["get", MANUAL],
  ]);
});

test("getManualLogs: a zero bound is kept, a bound that is not a number is left out, the limit is capped", async () => {
  await call(manual.getManualLogs, { websiteId: "c1", startDate: 0, endDate: "200", limit: 9999 });
  assert.deepEqual(calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", ">=", 0],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 500],
    ["get", MANUAL],
  ]);
});

test("getManualLogs: only the upper bound", async () => {
  await call(manual.getManualLogs, { websiteId: "c1", endDate: 200 });
  assert.deepEqual(calls, [
    ["where", MANUAL, "websiteId", "==", "c1"],
    ["where", MANUAL, "timestamp", "<=", 200],
    ["orderBy", MANUAL, "timestamp", "desc"],
    ["limit", MANUAL, 500],
    ["get", MANUAL],
  ]);
});

test("getManualLogs: an end before the start is refused before the query", async () => {
  await rejectsWith(
    call(manual.getManualLogs, { websiteId: "c1", startDate: 200, endDate: 100 }),
    "invalid-argument",
    "End date must be after start date",
  );
  assert.deepEqual(calls, []);
});

// ── addManualLog ────────────────────────────────────────────────────────────

test("addManualLog: one set without merge under a fresh id, the reply carries that id", async () => {
  const reply = await call(manual.addManualLog, { websiteId: "c1", message: " went down ", timestamp: 1234, status: "offline" });
  assert.equal(calls.length, 1);
  const [method, path, payload, ...rest] = calls[0] as [string, string, Doc, ...unknown[]];
  assert.equal(method, "doc.set");
  assert.equal(path, `${MANUAL}/fresh-id`);
  assert.deepEqual(rest, []);
  const now = payload.createdAt as number;
  assert.deepEqual(payload, {
    userId: USER,
    createdBy: USER,
    websiteId: "c1",
    message: "went down",
    status: "offline",
    timestamp: 1234,
    createdAt: now,
    updatedAt: now,
  });
  assert.deepEqual(Object.keys(payload), ["userId", "createdBy", "websiteId", "message", "status", "timestamp", "createdAt", "updatedAt"]);
  assert.deepEqual(reply, {
    success: true,
    data: { id: "fresh-id", websiteId: "c1", message: "went down", status: "offline", timestamp: 1234, createdAt: now, updatedAt: now },
  });
  assert.deepEqual(Object.keys(reply.data), LOG_KEYS);
});

test("addManualLog: an unknown status is stored as unknown, a check of another account writes nothing", async () => {
  const reply = await call(manual.addManualLog, { websiteId: "c1", message: "x", timestamp: 5, status: "weird" });
  assert.equal(reply.data.status, "unknown");
  calls = [];
  await assert.rejects(call(manual.addManualLog, { websiteId: "other", message: "x" }));
  assert.deepEqual(calls, []);
});
