// The users repository against the in-memory Firestore the callable tests use.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeFirestore } from "./fake-firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../users-repo") as typeof import("../users-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

beforeEach(() => db.reset());

const userReads = () => db.reads.filter((name) => name === "users").length;

/**
 * The shared fake ignores orderBy arguments, has no startAfter and does not
 * read dotted field paths, so the queries that need those run against this
 * recorder instead: it notes every call in order and answers with `docs`.
 */
async function recordingQuery<T>(
  docs: Array<{ id: string; data: Record<string, unknown> }>,
  run: () => Promise<T>,
): Promise<{ result: T; calls: unknown[][] }> {
  const calls: unknown[][] = [];
  const step = (name: string) => (...args: unknown[]) => {
    calls.push([name, ...args]);
    return query;
  };
  const query: Record<string, unknown> = {
    where: step("where"),
    orderBy: step("orderBy"),
    limit: step("limit"),
    startAfter: step("startAfter"),
    select: step("select"),
    get: async () => {
      calls.push(["get"]);
      return { docs: docs.map((doc) => ({ id: doc.id, data: () => doc.data })) };
    },
  };
  const client = firestore as unknown as { collection: (name: string) => unknown };
  const real = client.collection;
  client.collection = (name: string) => {
    calls.push(["collection", name]);
    return query;
  };
  try {
    return { result: await run(), calls };
  } finally {
    client.collection = real;
  }
}

// ── Reads ───────────────────────────────────────────────────────────────────

test("a user comes back as stored, in one read", async () => {
  db.put("users", "u1", { tier: "pro", lifecycle: { welcomeAt: 5 } });
  assert.deepEqual(await repo.getUserById("u1"), { tier: "pro", lifecycle: { welcomeAt: 5 } });
  assert.equal(userReads(), 1);
});

test("a missing user is null, not an error and not an empty document", async () => {
  assert.equal(await repo.getUserById("gone"), null);
  assert.equal(userReads(), 1);
});

test("several users keep the order asked, with null for the missing ones", async () => {
  db.put("users", "a", { tier: "pro" });
  db.put("users", "b", { tier: "free" });
  const found = await repo.getUsersByIds(["b", "gone", "a", "b"]);
  assert.deepEqual(found, [{ tier: "free" }, null, { tier: "pro" }, { tier: "free" }]);
  assert.equal(userReads(), 4);
});

test("the trial list holds who started at the bound or later, with ids and only the fields named", async () => {
  db.put("users", "old", { reverseTrialStartedAt: 99, tier: "free" });
  db.put("users", "edge", { reverseTrialStartedAt: 100, tier: "nano", email: "a@example.com" });
  db.put("users", "new", { reverseTrialStartedAt: 250, tier: "pro" });
  db.put("users", "never", { tier: "pro" });
  const found = await repo.listUsersWithTrialStartedSince(100, ["tier", "reverseTrialStartedAt"]);
  assert.deepEqual(found, [
    { id: "edge", data: { reverseTrialStartedAt: 100, tier: "nano" } },
    { id: "new", data: { reverseTrialStartedAt: 250, tier: "pro" } },
  ]);
  assert.deepEqual(db.selects, [{ collection: "users", fields: ["tier", "reverseTrialStartedAt"] }]);
  assert.equal(userReads(), 1);
});

test("the reference points at the user document and reads nothing", () => {
  const ref = repo.userRef("u1") as unknown as { id: string; collectionName: string };
  assert.equal(ref.id, "u1");
  assert.equal(ref.collectionName, "users");
  assert.equal(userReads(), 0);
});

test("masked users keep the order asked, hold only the fields named, and are null when missing", async () => {
  db.put("users", "a", { tier: "pro", planHold: { until: 9 }, email: "a@example.com" });
  db.put("users", "b", { tier: "free" });
  db.put("users", "bare", { email: "c@example.com" });
  const found = await repo.getUserFieldsByIds(["b", "gone", "a", "bare"], ["tier", "planHold"]);
  assert.deepEqual(found, [{ tier: "free" }, null, { tier: "pro", planHold: { until: 9 } }, {}]);
  assert.equal(userReads(), 4);
});

test("masked users go out as one getAll with the field mask last", async () => {
  const client = firestore as unknown as { getAll: (...args: unknown[]) => Promise<unknown[]> };
  const real = client.getAll;
  const seen: unknown[][] = [];
  client.getAll = async (...args: unknown[]) => {
    seen.push(args);
    return [];
  };
  try {
    await repo.getUserFieldsByIds(["a", "b"], ["tier", "planHold"]);
  } finally {
    client.getAll = real;
  }
  assert.equal(seen.length, 1);
  const [first, second, options] = seen[0] as [{ id: string }, { id: string }, unknown];
  assert.deepEqual([first.id, second.id], ["a", "b"]);
  assert.deepEqual(options, { fieldMask: ["tier", "planHold"] });
});

test("the field list holds every user, with ids and only the fields named, in one query", async () => {
  db.put("users", "a", { tier: "pro", email: "a@example.com", agentSignup: { status: "unclaimed" } });
  db.put("users", "b", { email: "b@example.com" });
  const found = await repo.listUserFields(["tier", "agentSignup"]);
  assert.deepEqual(found, [
    { id: "a", data: { tier: "pro", agentSignup: { status: "unclaimed" } } },
    { id: "b", data: {} },
  ]);
  assert.deepEqual(db.selects, [{ collection: "users", fields: ["tier", "agentSignup"] }]);
  assert.equal(userReads(), 1);
});

test("the field list is a bare select on the collection, no filter and no limit", async () => {
  const { calls } = await recordingQuery([], () => repo.listUserFields(["tier", "lifecycle"]));
  assert.deepEqual(calls, [["collection", "users"], ["select", "tier", "lifecycle"], ["get"]]);
});

test("the first page orders by document id and has no cursor", async () => {
  const docs = [{ id: "a", data: { id: "stored", tier: "pro" } }, { id: "b", data: {} }];
  const { result, calls } = await recordingQuery(docs, () => repo.listUsersPage({ limit: 2 }));
  assert.deepEqual(calls, [["collection", "users"], ["orderBy", "__name__"], ["limit", 2], ["get"]]);
  // A stored id field stays in the data and does not replace the document id.
  assert.deepEqual(result, [{ id: "a", data: { id: "stored", tier: "pro" } }, { id: "b", data: {} }]);
});

test("a later page starts after the id itself, placed after the limit", async () => {
  const { calls } = await recordingQuery([], () => repo.listUsersPage({ limit: 50, afterId: "user_9" }));
  assert.deepEqual(calls, [
    ["collection", "users"], ["orderBy", "__name__"], ["limit", 50], ["startAfter", "user_9"], ["get"],
  ]);
});

test("an empty or null cursor means the first page", async () => {
  for (const afterId of ["", null, undefined]) {
    const { calls } = await recordingQuery([], () => repo.listUsersPage({ limit: 5, afterId }));
    assert.deepEqual(calls, [["collection", "users"], ["orderBy", "__name__"], ["limit", 5], ["get"]]);
  }
});

test("the agent signup list filters on the nested status path and nothing else", async () => {
  const docs = [{ id: "u1", data: { agentSignup: { status: "unclaimed", createdAt: 3 } } }];
  const { result, calls } = await recordingQuery(docs, () => repo.listUsersWithAgentSignupStatus("unclaimed"));
  assert.deepEqual(calls, [["collection", "users"], ["where", "agentSignup.status", "==", "unclaimed"], ["get"]]);
  assert.deepEqual(result, [{ id: "u1", data: { agentSignup: { status: "unclaimed", createdAt: 3 } } }]);
});

test("the trial end list asks for both bounds inclusive, lower bound first", async () => {
  const { calls } = await recordingQuery([], () => repo.listUsersWithTrialEndingBetween(100, 200));
  assert.deepEqual(calls, [
    ["collection", "users"],
    ["where", "reverseTrialEndsAt", ">=", 100],
    ["where", "reverseTrialEndsAt", "<=", 200],
    ["get"],
  ]);
});

test("the trial end list holds who ends inside the bounds, whole documents with ids", async () => {
  db.put("users", "early", { reverseTrialEndsAt: 99 });
  db.put("users", "low", { reverseTrialEndsAt: 100, tier: "nano" });
  db.put("users", "high", { reverseTrialEndsAt: 200, email: "a@example.com" });
  db.put("users", "late", { reverseTrialEndsAt: 201 });
  db.put("users", "never", { tier: "pro" });
  const found = await repo.listUsersWithTrialEndingBetween(100, 200);
  assert.deepEqual(found, [
    { id: "low", data: { reverseTrialEndsAt: 100, tier: "nano" } },
    { id: "high", data: { reverseTrialEndsAt: 200, email: "a@example.com" } },
  ]);
  assert.deepEqual(db.selects, []);
  assert.equal(userReads(), 1);
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("merging keeps the other fields and merges a nested map key by key", async () => {
  db.put("users", "u1", { tier: "pro", lifecycle: { welcomeAt: 5 } });
  await repo.mergeUserFields("u1", { lifecycle: { oneCheckAt: 9 }, day3SyncedAt: 7 });
  assert.deepEqual(db.peek("users", "u1"), { tier: "pro", lifecycle: { welcomeAt: 5, oneCheckAt: 9 }, day3SyncedAt: 7 });
  assert.equal(userReads(), 0);
});

test("merging creates the document when there is none", async () => {
  await repo.mergeUserFields("fresh", { day3SyncedAt: 7 });
  assert.deepEqual(db.peek("users", "fresh"), { day3SyncedAt: 7 });
});

test("with a batch nothing is merged until the caller commits", async () => {
  db.put("users", "a", { tier: "pro" });
  const batch = repo.newUserBatch();
  assert.equal(repo.mergeUserFields("a", { day3SyncedAt: 7 }, batch), undefined);
  repo.mergeUserFields("b", { day3SyncedAt: 7 }, batch);
  assert.deepEqual(db.peek("users", "a"), { tier: "pro" });
  assert.equal(db.peek("users", "b"), undefined);
  await batch.commit();
  assert.deepEqual(db.peek("users", "a"), { tier: "pro", day3SyncedAt: 7 });
  assert.deepEqual(db.peek("users", "b"), { day3SyncedAt: 7 });
});

test("updating leaves the fields it does not name and replaces a map whole", async () => {
  db.put("users", "u1", { tier: "pro", planEnforcementFrom: "pro", lifecycle: { welcomeAt: 5 } });
  await repo.updateUserFields("u1", { planEnforcementFrom: null, lifecycle: { oneCheckAt: 9 } });
  assert.deepEqual(db.peek("users", "u1"), { tier: "pro", planEnforcementFrom: null, lifecycle: { oneCheckAt: 9 } });
  assert.equal(userReads(), 0);
});

test("updating goes out as update() with the fields untouched, so dotted keys stay paths", async () => {
  const calls: unknown[][] = [];
  const client = firestore as unknown as { collection: (name: string) => unknown };
  const real = client.collection;
  client.collection = (name: string) => ({
    doc: (id: string) => ({
      update: async (fields: unknown) => { calls.push(["update", name, id, fields]); },
      set: async (...args: unknown[]) => { calls.push(["set", name, id, ...args]); },
    }),
  });
  try {
    await repo.updateUserFields("u1", { "agentSignup.pausedAt": 5 });
  } finally {
    client.collection = real;
  }
  assert.deepEqual(calls, [["update", "users", "u1", { "agentSignup.pausedAt": 5 }]]);
});

test("with a batch nothing is updated until the caller commits", async () => {
  db.put("users", "a", { tier: "pro", lifecycle: { welcomeAt: 5 } });
  const batch = repo.newUserBatch();
  assert.equal(repo.updateUserFields("a", { lifecycle: { oneCheckAt: 9 } }, batch), undefined);
  assert.deepEqual(db.peek("users", "a"), { tier: "pro", lifecycle: { welcomeAt: 5 } });
  await batch.commit();
  // update(), not a merge: the map is replaced whole.
  assert.deepEqual(db.peek("users", "a"), { tier: "pro", lifecycle: { oneCheckAt: 9 } });
  assert.equal(userReads(), 0);
});

test("a batched update is batch.update on the user reference, never batch.set", () => {
  const calls: unknown[][] = [];
  const note = (name: string) => (ref: { id: string; collectionName: string }, ...rest: unknown[]) => {
    calls.push([name, ref.collectionName, ref.id, ...rest]);
  };
  const batch = { update: note("update"), set: note("set") } as unknown as FirebaseFirestore.WriteBatch;
  repo.updateUserFields("u1", { "agentSignup.pausedAt": 5 }, batch);
  assert.deepEqual(calls, [["update", "users", "u1", { "agentSignup.pausedAt": 5 }]]);
});

test("deleting removes the user document and reads nothing", async () => {
  db.put("users", "u1", { tier: "pro" });
  db.put("users", "u2", { tier: "free" });
  await repo.deleteUserDoc("u1");
  assert.equal(db.peek("users", "u1"), undefined);
  assert.deepEqual(db.peek("users", "u2"), { tier: "free" });
  assert.equal(userReads(), 0);
});

test("deleting a user that is not there is not an error", async () => {
  await repo.deleteUserDoc("gone");
  assert.deepEqual(db.ids("users"), []);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, the handlers or the checks repository", () => {
  const compiled = readFileSync(join(__dirname, "..", "users-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("import("));
});

test("init does not load the repository", () => {
  const compiled = readFileSync(join(__dirname, "..", "init.js"), "utf8");
  assert.ok(!compiled.includes("users-repo"));
});
