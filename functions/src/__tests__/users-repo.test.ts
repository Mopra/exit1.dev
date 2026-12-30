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
