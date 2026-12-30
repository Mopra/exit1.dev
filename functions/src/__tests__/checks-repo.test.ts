// The checks repository against the in-memory Firestore the callable tests use.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FieldPath } from "firebase-admin/firestore";
import { FakeFirestore } from "./fake-firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../checks-repo") as typeof import("../checks-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

beforeEach(() => {
  db.install(firestore); // the query-shape tests swap the client
  db.reset();
});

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

// ── Query shapes ────────────────────────────────────────────────────────────
// The in-memory Firestore has no count(), cursor or offset, and it would not
// notice a dropped orderBy. So these record the query each function builds:
// its filters, order, limit, field mask and cursor are what the bill and the
// indexes depend on.

type Step = [method: string, ...args: unknown[]];
interface FakeDoc { id: string; data(): Record<string, unknown> }

const fakeDoc = (id: string, data: Record<string, unknown> = {}): FakeDoc => ({ id, data: () => data });

/** Swap in a client that records every query run and answers from `pages`, in turn. */
const recordQueries = (pages: FakeDoc[][] = [], count = 0) => {
  const ran: Step[][] = [];
  const show = (arg: unknown): unknown => {
    if (arg instanceof FieldPath) return "<document id>";
    if (arg && typeof arg === "object" && "data" in arg) return `<document ${(arg as FakeDoc).id}>`;
    return arg;
  };
  const chain = (steps: Step[]): Record<string, unknown> => {
    const next = (method: string) => (...args: unknown[]) => chain([...steps, [method, ...args.map(show)]]);
    return {
      where: next("where"), orderBy: next("orderBy"), limit: next("limit"), select: next("select"),
      startAfter: next("startAfter"), offset: next("offset"), count: next("count"),
      get: async () => {
        ran.push(steps);
        const docs = pages.shift() ?? [];
        return { docs, size: docs.length, empty: docs.length === 0, data: () => ({ count }) };
      },
    };
  };
  const client = { collection: (name: string) => chain([["collection", name]]) };
  Object.assign(firestore, client);
  return { ran, client };
};

const ofAccount: Step[] = [["collection", "checks"], ["where", "userId", "==", "u1"]];

test("account counts are one aggregation, with the status filter only when asked", async () => {
  const { ran } = recordQueries([], 7);
  assert.equal(await repo.countChecksForAccount("u1"), 7);
  assert.equal(await repo.countChecksForAccount("u1", "offline"), 7);
  assert.deepEqual(ran, [
    [...ofAccount, ["count"]],
    [...ofAccount, ["where", "status", "==", "offline"], ["count"]],
  ]);
});

test("the counts over every account keep their filters", async () => {
  const { ran } = recordQueries([], 3);
  assert.equal(await repo.countAllChecks(), 3);
  await repo.countDisabledChecks();
  await repo.countEnabledChecksWithStatus(["up", "online"]);
  await repo.countChecksCreatedSince(1000);
  assert.deepEqual(ran, [
    [["collection", "checks"], ["count"]],
    [["collection", "checks"], ["where", "disabled", "==", true], ["count"]],
    [["collection", "checks"], ["where", "disabled", "!=", true], ["where", "status", "in", ["up", "online"]], ["count"]],
    [["collection", "checks"], ["where", "createdAt", ">=", 1000], ["count"]],
  ]);
});

test("a field read sends its mask, and the time filter only when asked", async () => {
  const { ran } = recordQueries([[fakeDoc("a", { url: "https://a.example" })]]);
  assert.deepEqual(await repo.listCheckFieldsForAccount("u1", ["url"]), [{ id: "a", data: { url: "https://a.example" } }]);
  await repo.listCheckFieldsForAccount("u1", []);
  await repo.listCheckFieldsForAccount("u1", ["status", "folder"], { updatedAfter: 50 });
  assert.deepEqual(ran, [
    [...ofAccount, ["select", "url"]],
    [...ofAccount, ["select"]],
    [...ofAccount, ["where", "updatedAt", ">", 50], ["select", "status", "folder"]],
  ]);
});

test("a field read can run on a client the caller was handed", async () => {
  const other = recordQueries([[fakeDoc("b")]]);
  const { ran: onDefault } = recordQueries(); // installed last, so this one is the default client
  const rows = await repo.listCheckFieldsForAccount("u1", ["url"], { db: other.client as never });
  assert.deepEqual(rows.map((row) => row.id), ["b"]);
  assert.equal(other.ran.length, 1);
  assert.equal(onDefault.length, 0);
});

test("the enabled and the domain lists filter in the query", async () => {
  const { ran } = recordQueries([[fakeDoc("a", { userId: "u1", id: "stale" })]]);
  assert.deepEqual((await repo.listEnabledChecksForAccount("u1")).map((check) => check.id), ["a"]);
  await repo.listChecksWithDomainExpiryForAccount("u1");
  await repo.listChecksDueForDomainExpiry(900, 500);
  assert.deepEqual(ran, [
    [...ofAccount, ["where", "disabled", "==", false]],
    [...ofAccount, ["where", "domainExpiry.enabled", "==", true]],
    [
      ["collection", "checks"],
      ["where", "domainExpiry.enabled", "==", true],
      ["where", "domainExpiry.nextCheckAt", "<=", 900],
      ["orderBy", "domainExpiry.nextCheckAt"],
      ["limit", 500],
    ],
  ]);
});

test("the sweep of enabled checks pages on the last document and stops at a short page", async () => {
  const { ran } = recordQueries([[fakeDoc("a"), fakeDoc("b")], [fakeDoc("c")]]);
  const pages: string[][] = [];
  for await (const page of repo.pagesOfEnabledChecks(2)) pages.push(page.map((check) => check.id));
  assert.deepEqual(pages, [["a", "b"], ["c"]]);
  const enabled: Step[] = [["collection", "checks"], ["where", "disabled", "!=", true], ["limit", 2]];
  assert.deepEqual(ran, [enabled, [...enabled, ["startAfter", "<document b>"]]]);
});

test("the sweep asks once more after a full page and hands out no empty page", async () => {
  const { ran } = recordQueries([[fakeDoc("a"), fakeDoc("b")], []]);
  const pages: unknown[] = [];
  for await (const page of repo.pagesOfEnabledChecks(2)) pages.push(page);
  assert.equal(pages.length, 1);
  assert.equal(ran.length, 2);
});

test("a folder page is ordered by document id and starts behind the id given", async () => {
  const { ran } = recordQueries();
  await repo.listChecksInFoldersPage("u1", ["a", "a/b"], 50);
  await repo.listChecksInFoldersPage("u1", ["a", "a/b"], 50, "c9");
  const first: Step[] = [...ofAccount, ["where", "folder", "in", ["a", "a/b"]], ["orderBy", "<document id>"], ["limit", 50]];
  assert.deepEqual(ran, [first, [...first, ["startAfter", "c9"]]]);
});

test("stored rows keep the document id apart from an id field in the document", async () => {
  const { ran } = recordQueries([[fakeDoc("a", { id: "stored", folder: "x" })]]);
  assert.deepEqual(await repo.listCheckRowsForAccount("u1"), [{ id: "a", data: { id: "stored", folder: "x" } }]);
  await repo.listCheckRowsForAccount("u1", { status: "online", folderRange: { start: "x", end: "y" } });
  await repo.listCheckRowsForAccount("u1", { folderRange: { start: "x", end: "y" } });
  const range: Step[] = [["where", "folder", ">=", "x"], ["where", "folder", "<", "y"]];
  assert.deepEqual(ran, [
    ofAccount,
    [...ofAccount, ["where", "status", "==", "online"], ...range],
    [...ofAccount, ...range],
  ]);
});

test("a page of stored rows uses the cursor, or else the offset, never both", async () => {
  const { ran } = recordQueries();
  await repo.listCheckRowsPageForAccount("u1", { limit: 25 });
  await repo.listCheckRowsPageForAccount("u1", { limit: 25, status: "offline", offset: 50 });
  await repo.listCheckRowsPageForAccount("u1", { limit: 25, after: { orderIndex: 3000, id: "c3" }, offset: 50 });
  const ordered: Step[] = [...ofAccount, ["orderBy", "orderIndex", "asc"], ["orderBy", "<document id>", "asc"]];
  assert.deepEqual(ran, [
    [...ordered, ["limit", 25]],
    [...ordered, ["where", "status", "==", "offline"], ["offset", 50], ["limit", 25]],
    [...ordered, ["startAfter", 3000, "c3"], ["limit", 25]],
  ]);
});

test("a check reference points at the check and reads nothing", () => {
  db.install(firestore);
  assert.equal(repo.checkRef("c1").id, "c1");
  assert.equal(checkReads(), 0);
});

test("a check reference can come from a client the caller was handed", () => {
  const asked: string[] = [];
  const other = { collection: (name: string) => ({ doc: (id: string) => { asked.push(`${name}/${id}`); return { id }; } }) };
  assert.equal(repo.checkRef("c1", other as never).id, "c1");
  assert.deepEqual(asked, ["checks/c1"]);
  assert.equal(checkReads(), 0);
});

test("a field read narrows to a folder, a folder range and a limit only when asked", async () => {
  const { ran } = recordQueries();
  await repo.listCheckFieldsForAccount("u1", ["url", "name"], { limit: 500 });
  await repo.listCheckFieldsForAccount("u1", ["folder"], { folder: "a" });
  await repo.listCheckFieldsForAccount("u1", ["folder"], { folderRange: { start: "a/", end: "a0" } });
  await repo.listCheckFieldsForAccount("u1", [], { limit: 1 });
  assert.deepEqual(ran, [
    [...ofAccount, ["select", "url", "name"], ["limit", 500]],
    [...ofAccount, ["where", "folder", "==", "a"], ["select", "folder"]],
    [...ofAccount, ["where", "folder", ">=", "a/"], ["where", "folder", "<", "a0"], ["select", "folder"]],
    [...ofAccount, ["select"], ["limit", 1]],
  ]);
});

test("fields by id are one getAll with the mask, in the order asked, null for the missing", async () => {
  db.put("checks", "a", { userId: "u1", folder: "x", name: "A", id: "stored" });
  db.put("checks", "b", { userId: "u2", name: "B" });
  const calls: unknown[][] = [];
  const getAll = (firestore as unknown as { getAll: (...args: unknown[]) => unknown }).getAll;
  Object.assign(firestore, { getAll: (...args: unknown[]) => { calls.push(args); return getAll(...args); } });

  const rows = await repo.getCheckFieldsByIds(["b", "gone", "a"], ["userId", "folder"]);
  assert.deepEqual(rows, [{ id: "b", data: { userId: "u2" } }, null, { id: "a", data: { userId: "u1", folder: "x" } }]);
  assert.equal(calls.length, 1);
  const refs = calls[0].slice(0, -1) as Array<{ collectionName: string; id: string }>;
  assert.deepEqual(refs.map((ref) => `${ref.collectionName}/${ref.id}`), ["checks/b", "checks/gone", "checks/a"]);
  assert.deepEqual(calls[0].at(-1), { fieldMask: ["userId", "folder"] });
  assert.equal(checkReads(), 3);
});

test("several whole checks are still asked for by reference only", async () => {
  db.put("checks", "a", { userId: "u1" });
  const calls: unknown[][] = [];
  const getAll = (firestore as unknown as { getAll: (...args: unknown[]) => unknown }).getAll;
  Object.assign(firestore, { getAll: (...args: unknown[]) => { calls.push(args); return getAll(...args); } });
  await repo.getChecksByIds(["a", "b"]);
  assert.deepEqual(calls[0].map((ref) => (ref as { id: string }).id), ["a", "b"]);
});

test("the reads over every account send their mask and filter", async () => {
  const { ran } = recordQueries([[fakeDoc("a", { userId: "u1", id: "stored" })], [fakeDoc("b", { checkFrequency: 1440 })]]);
  assert.deepEqual(await repo.listCheckFieldsForAllAccounts(["userId", "folder", "disabled", "lastDowntime"]), [
    { id: "a", data: { userId: "u1", id: "stored" } },
  ]);
  assert.deepEqual(await repo.listCheckFieldsSlowerThan(60, ["checkFrequency"]), [{ id: "b", data: { checkFrequency: 1440 } }]);
  assert.deepEqual(ran, [
    [["collection", "checks"], ["select", "userId", "folder", "disabled", "lastDowntime"]],
    [["collection", "checks"], ["where", "checkFrequency", ">", 60], ["select", "checkFrequency"]],
  ]);
});

test("the checks of several accounts are one in query, not chunked here", async () => {
  const accounts = Array.from({ length: 30 }, (_, i) => `u${i}`);
  const { ran } = recordQueries([[fakeDoc("a", { userId: "u3", id: "stored" })]]);
  assert.deepEqual(await repo.listCheckRowsForAccounts(accounts), [{ id: "a", data: { userId: "u3", id: "stored" } }]);
  assert.deepEqual(ran, [[["collection", "checks"], ["where", "userId", "in", accounts]]]);
});

test("the public checks and the recently failing ones keep their filters, order and limit", async () => {
  const { ran } = recordQueries([[fakeDoc("a", { public: true })], [fakeDoc("b", { lastError: "timeout" })]]);
  assert.deepEqual(await repo.listPublicChecks(), [{ id: "a", data: { public: true } }]);
  assert.deepEqual(await repo.listRecentlyFailingChecks(1000, 10), [{ id: "b", data: { lastError: "timeout" } }]);
  assert.deepEqual(ran, [
    [["collection", "checks"], ["where", "public", "==", true]],
    [
      ["collection", "checks"],
      ["where", "lastError", "!=", null],
      ["where", "lastChecked", ">", 1000],
      ["orderBy", "lastChecked", "desc"],
      ["limit", 10],
    ],
  ]);
});

test("owned ids are asked by document name within the account, and only ids come back", async () => {
  const { ran } = recordQueries([[fakeDoc("c2", { userId: "u1", id: "stored" })]]);
  assert.deepEqual(await repo.listOwnedCheckIds("u1", ["c1", "c2"]), ["c2"]);
  assert.deepEqual(ran, [[...ofAccount, ["where", "__name__", "in", ["c1", "c2"]]]]);
});

test("whether an account has checks is one read of at most one check", async () => {
  const { ran } = recordQueries([[fakeDoc("a")]]);
  assert.equal(await repo.accountHasChecks("u1"), true);
  assert.equal(await repo.accountHasChecks("u1"), false);
  assert.deepEqual(ran, [[...ofAccount, ["limit", 1]], [...ofAccount, ["limit", 1]]]);
});

test("the enabled count is one aggregation, on the caller's client when one is given", async () => {
  const other = recordQueries([], 4);
  const { ran } = recordQueries([], 9); // installed last, so this one is the default client
  assert.equal(await repo.countEnabledChecksForAccount("u1"), 9);
  assert.equal(await repo.countEnabledChecksForAccount("u1", other.client as never), 4);
  const enabled: Step[] = [...ofAccount, ["where", "disabled", "==", false], ["count"]];
  assert.deepEqual(ran, [enabled]);
  assert.deepEqual(other.ran, [enabled]);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors or the handlers", () => {
  const compiled = readFileSync(join(__dirname, "..", "checks-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./check-doc", "./init", "firebase-admin/firestore"]);
  assert.ok(!compiled.includes("HttpsError"));
});
