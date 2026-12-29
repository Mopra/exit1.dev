// The checks repository against the in-memory Firestore the callable tests use.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeFirestore } from "./fake-firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../checks-repo") as typeof import("../checks-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

beforeEach(() => db.reset());

const checkReads = () => db.reads.filter((name) => name === "checks").length;

// ── The URL index payload ───────────────────────────────────────────────────

test("a URL move is one nested map: the new hash set, the old one deleted", () => {
  const { urlHashes, ...rest } = repo.urlHashMove("check-1", "newhash", "oldhash");
  assert.deepEqual(rest, {});
  assert.deepEqual(Object.keys(urlHashes), ["newhash", "oldhash"]);
  assert.equal(urlHashes.newhash, "check-1");
  assert.equal((urlHashes.oldhash as object).constructor.name, "DeleteTransform");
});

test("a URL move never uses a dotted key, which set() would store as a field name", () => {
  const payload = repo.urlHashMove("check-1", "newhash", "oldhash");
  assert.deepEqual(Object.keys(payload), ["urlHashes"]);
  assert.ok(Object.keys(payload.urlHashes).every((key) => !key.includes(".")));
});

test("a check that had no usable URL before has nothing to delete", () => {
  assert.deepEqual(repo.urlHashMove("check-1", "newhash", null), { urlHashes: { newhash: "check-1" } });
});

test("moving a URL hash merges into the index and leaves the rest of the document", async () => {
  db.put("user_check_stats", "u1", { checkCount: 2, urlHashes: { oldhash: "check-1", other: "check-2" } });
  await repo.moveCheckUrlHash("u1", "check-1", "newhash", "oldhash");
  assert.deepEqual(db.peek("user_check_stats", "u1"), {
    checkCount: 2,
    urlHashes: { other: "check-2", newhash: "check-1" },
  });
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("a check comes back with its document id, in one read", async () => {
  db.put("checks", "c1", { userId: "u1", name: "Site", id: "stale" });
  const check = await repo.getCheckById("c1");
  assert.equal(check?.id, "c1");
  assert.equal(check?.name, "Site");
  assert.equal(checkReads(), 1);
});

test("a missing check is null, not an error", async () => {
  assert.equal(await repo.getCheckById("gone"), null);
  assert.equal(checkReads(), 1);
});

test("several checks keep the order asked, with null for the missing ones", async () => {
  db.put("checks", "a", { userId: "u1" });
  db.put("checks", "b", { userId: "u2" });
  const found = await repo.getChecksByIds(["b", "gone", "a"]);
  assert.deepEqual(found.map((check) => check && [check.id, check.userId]), [["b", "u2"], null, ["a", "u1"]]);
});

test("listing returns only the account's checks, each with its id", async () => {
  db.put("checks", "a", { userId: "u1", orderIndex: 1000 });
  db.put("checks", "b", { userId: "u2", orderIndex: 1000 });
  db.put("checks", "c", { userId: "u1", orderIndex: 2000 });
  assert.deepEqual((await repo.listChecksForAccount("u1")).map((check) => check.id), ["a", "c"]);
  assert.deepEqual((await repo.listChecksForAccountInOrder("u1")).map((check) => check.id), ["a", "c"]);
  assert.equal(checkReads(), 2);
});

test("only the ordered list lets a stored id field win, as it always has", async () => {
  db.put("checks", "a", { userId: "u1", orderIndex: 1000, id: "stored" });
  assert.equal((await repo.listChecksForAccountInOrder("u1"))[0].id, "stored");
  assert.equal((await repo.listChecksForAccount("u1"))[0].id, "a");
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("a new check reference has a fresh id and writes nothing", () => {
  const first = repo.newCheckRef();
  const second = repo.newCheckRef();
  assert.notEqual(first.id, second.id);
  assert.deepEqual(db.ids("checks"), []);
});

test("updating fields leaves the fields it does not name", async () => {
  db.put("checks", "c1", { userId: "u1", name: "Site", disabled: false });
  await repo.updateCheckFields("c1", { disabled: true, disabledAt: 5 });
  assert.deepEqual(db.peek("checks", "c1"), { userId: "u1", name: "Site", disabled: true, disabledAt: 5 });
  assert.equal(checkReads(), 0);
});

test("with a batch nothing is written until the caller commits", async () => {
  db.put("checks", "a", { userId: "u1", checkRegion: "vps-eu-1" });
  db.put("checks", "b", { userId: "u1", checkRegion: "vps-eu-1" });
  const batch = repo.newCheckBatch();
  assert.equal(repo.updateCheckFields("a", { checkRegion: "vps-us-1" }, batch), undefined);
  repo.updateCheckFields("b", { checkRegion: "vps-us-1" }, batch);
  assert.equal(db.peek("checks", "a")?.checkRegion, "vps-eu-1");
  await batch.commit();
  assert.equal(db.peek("checks", "a")?.checkRegion, "vps-us-1");
  assert.equal(db.peek("checks", "b")?.checkRegion, "vps-us-1");
  assert.equal(db.peek("checks", "a")?.userId, "u1");
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors or the handlers", () => {
  const compiled = readFileSync(join(__dirname, "..", "checks-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./check-doc", "./init", "firebase-admin/firestore"]);
  assert.ok(!compiled.includes("HttpsError"));
});
