// The check callables themselves (enable, edit, regions) against an in-memory
// Firestore and a stubbed Clerk.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const checks = require("../checks") as typeof import("../checks");
const helpers = require("../check-helpers") as typeof import("../check-helpers");
const policy = require("../check-limits-policy") as typeof import("../check-limits-policy");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Query = Record<string, (...args: unknown[]) => unknown>;

const db = new FakeFirestore();
db.install(firestore);
// The shared fake has no count(): add it here.
const withCount = (query: Query): Query => ({
  ...query,
  where: (...args) => withCount(query.where(...args) as Query),
  count: () => ({
    get: async () => {
      const { size } = (await query.get()) as { size: number };
      return { data: () => ({ count: size }) };
    },
  }),
});
const collection = firestore.collection as unknown as (name: string) => Query;
Object.assign(firestore, { collection: (name: string) => withCount(collection(name)) });

let n = 0;
let USER = "";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid: USER, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;
const put = (id: string, doc: Doc = {}) =>
  db.put("checks", id, { userId: USER, type: "website", url: `https://${id}.example.com`, name: id, checkFrequency: 5, disabled: true, ...doc });
const check = (id: string) => db.peek("checks", id)!;
/** A `lastChecked` the runner wrote: the check has been probed. */
const PROBED = 1_700_000_000_000;
const notified = () => db.ids("check_edits").map((id) => db.peek("check_edits", id)!.checkId);

const setTier = (tier: string, tierUpdatedAt = Date.now()) =>
  db.put("users", USER, { tier, subscribedPlanKey: tier === "free" ? "free_user" : tier, tierSource: "clerk", tierUpdatedAt });

type Transaction = (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
const realTransaction = firestore.runTransaction as unknown as Transaction;
/** Run something at the start of every transaction, or as it ends (a throw there loses its reply). */
const aroundTransactions = (hooks: { before?: (nth: number) => void; after?: (nth: number) => void }) => {
  let nth = 0;
  Object.assign(firestore, {
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const mine = nth++;
      hooks.before?.(mine);
      const result = await realTransaction.call(firestore, fn);
      hooks.after?.(mine);
      return result;
    },
  });
};
/** The first transaction is the rate limit. The second writes the checks: it is written, and its reply is lost. */
const loseTheReplyOfTheWrite = () =>
  aroundTransactions({ after: (nth) => { if (nth === 1) throw new Error("deadline exceeded"); } });

beforeEach(() => {
  Object.assign(firestore, { runTransaction: realTransaction });
  db.reset();
  resetClerk();
  USER = `user_cmd${++n}`;
  setTier("free");
});

test("bulk enable: stops at the plan's cap, says why, and tells the runner about each check it switched on", async () => {
  for (let i = 0; i < 49; i++) put(`on${i}`, { disabled: false, lastChecked: PROBED });
  put("a");
  put("b");
  db.put("checks", "theirs", { userId: "someone_else", disabled: true });
  const { results } = await call(checks.bulkEnableChecks, { ids: ["on0", "a", "b", "theirs", "a"] });
  assert.equal(results.length, 4);
  assert.deepEqual(Object.fromEntries(results.map((r: Doc) => [r.id, r.success || r.error])), {
    on0: true,
    a: true,
    b: "Plan limit reached: 50 checks are enabled and your plan allows 50. Disable or delete another check first, or upgrade for up to 1000 checks.",
    theirs: "Check not found",
  });
  assert.deepEqual([check("a").disabled, check("b").disabled, check("theirs").disabled], [false, true, true]);
  // on0 is running and is left alone, as the single toggle does. The refused and the foreign one get no notice either.
  assert.deepEqual(notified().sort(), ["a"]);
});

test("enable at the top plan's cap: nobody is told to upgrade to what they have", async () => {
  setTier("pro");
  for (let i = 0; i < 1000; i++) put(`on${i}`, { disabled: false });
  put("a");
  const expected = "Plan limit reached: 1000 checks are enabled and your plan allows 1000. Disable or delete another check first.";
  const { results } = await call(checks.bulkEnableChecks, { ids: ["a"] });
  assert.deepEqual(results, [{ id: "a", success: false, error: expected }]);
  await assert.rejects(call(checks.toggleCheckStatus, { id: "a", disabled: false }), { code: "resource-exhausted", message: expected });
});

const thousand = (prefix: string) => Array.from({ length: 1000 }, (_, i) => `${prefix}${i}`);

test("bulk enable: 1,000 checks that are running get no notice, and a loop is stopped", async () => {
  setTier("pro");
  const ids = thousand("on");
  ids.forEach((id) => put(id, { disabled: false, lastChecked: PROBED }));
  // A real user resuming everything a few times in a row is fine.
  for (let i = 0; i < 5; i++) {
    const { results } = await call(checks.bulkEnableChecks, { ids });
    assert.ok(results.every((r: Doc) => r.success));
  }
  // The runner has probed them all: reloading them could repeat or drop an alert.
  assert.deepEqual(notified(), []);
  await assert.rejects(call(checks.bulkEnableChecks, { ids: ["on0"] }), { code: "resource-exhausted" });
  assert.deepEqual(notified(), []);
  // The limit is per account and per action.
  await call(checks.bulkDeleteChecks, { ids: ["on0"] });
  USER = `user_cmd${++n}`;
  setTier("free");
  put("mine");
  assert.deepEqual((await call(checks.bulkEnableChecks, { ids: ["mine"] })).results, [{ id: "mine", success: true }]);
});

test("bulk enable: a retry after a lost reply still tells the runner", async () => {
  put("a");
  put("b");
  // The enable is written, its reply is lost, and the second attempt finds both on already.
  loseTheReplyOfTheWrite();
  const first = await call(checks.bulkEnableChecks, { ids: ["a", "b"] });
  assert.deepEqual(first.results, [{ id: "a", success: true }, { id: "b", success: true }]);
  assert.deepEqual([check("a").disabled, check("b").disabled], [false, false]);
  assert.deepEqual(notified().sort(), ["a", "b"]);
  // So does a whole second call, whose notices the first one may never have sent.
  Object.assign(firestore, { runTransaction: realTransaction });
  const again = await call(checks.bulkEnableChecks, { ids: ["a", "b"] });
  assert.deepEqual(again.results, first.results);
  assert.deepEqual(notified().sort(), ["a", "a", "b", "b"]);
  // Once the runner has probed them, a third call has nothing to tell it.
  for (const id of ["a", "b"]) put(id, { ...check(id), lastChecked: PROBED });
  await call(checks.bulkEnableChecks, { ids: ["a", "b"] });
  assert.deepEqual(notified().sort(), ["a", "a", "b", "b"]);
});

test("bulk enable: of running and never probed checks, only the never probed are announced", async () => {
  put("running", { disabled: false, lastChecked: PROBED });
  put("waiting", { disabled: false, lastChecked: 0 });
  put("new", { disabled: false });
  put("off");
  const { results } = await call(checks.bulkEnableChecks, { ids: ["running", "waiting", "new", "off"] });
  assert.ok(results.every((r: Doc) => r.success));
  assert.deepEqual(notified().sort(), ["new", "off", "waiting"]);
});

test("bulk enable and bulk delete tell the runner part by part, not at the end", async () => {
  setTier("pro");
  const ids = Array.from({ length: 250 }, (_, i) => `c${i}`);
  for (const [fn, start] of [[checks.bulkEnableChecks, {}], [checks.bulkDeleteChecks, { disabled: false }]] as const) {
    db.reset();
    setTier("pro");
    ids.forEach((id) => put(id, start));
    const noticesAtStart: number[] = [];
    aroundTransactions({ before: () => { noticesAtStart.push(db.ids("check_edits").length); } });
    const { results } = await call(fn, { ids });
    assert.ok(results.every((r: Doc) => r.success));
    // The rate limit, then three parts of 100, 100 and 50.
    assert.deepEqual(noticesAtStart, [0, 0, 100, 200]);
    assert.equal(db.ids("check_edits").length, 250);
  }
});

test("bulk calls: a loop of one-check calls stops at 200 a minute", async () => {
  for (let i = 0; i < 200; i++) await call(checks.bulkDeleteChecks, { ids: ["gone"] });
  await assert.rejects(call(checks.bulkDeleteChecks, { ids: ["gone"] }), { code: "resource-exhausted" });
  // 25 checks cost what one does, so nobody with a real selection notices.
  USER = `user_cmd${++n}`;
  for (let i = 0; i < 200; i++) await call(checks.bulkDeleteChecks, { ids: thousand("gone").slice(0, 25) });
  await assert.rejects(call(checks.bulkDeleteChecks, { ids: ["gone"] }), { code: "resource-exhausted" });
});

test("bulk import: two batches of 10 within a minute both go in", async () => {
  const batch = (prefix: string) => Array.from({ length: 10 }, (_, i) => ({ url: `https://${prefix}${i}.acme-shop.dev`, name: `${prefix}${i}` }));
  const minute = () => Math.floor(Date.now() / 60_000);
  const startedIn = minute();
  for (const prefix of ["first", "second"]) {
    const { results } = await call(checks.bulkAddChecks, { checks: batch(prefix) });
    assert.deepEqual(results.map((r: Doc) => r.error ?? true), Array(10).fill(true));
  }
  assert.equal(db.ids("checks").length, 20);
  assert.equal(db.peek("user_check_stats", USER)?.checkCount, 20);
  // Both batches fell in one minute (unless the clock just turned over), which
  // adding one at a time does not allow: its limit is 10 a minute.
  if (minute() === startedIn) {
    const stats = db.peek("user_check_stats", USER) as unknown as import("../check-helpers").UserCheckStats;
    assert.equal(stats.checksAddedLastMinute, 20);
    assert.equal(policy.refuseAdd(stats, 1, policy.singleAddLimits(50)), "minute");
  }
});

// ── Deleting ────────────────────────────────────────────────────────────────

const hashOf = (id: string) => helpers.hashCanonicalUrl(helpers.getCanonicalUrlKey(`https://${id}.example.com`));
const removed = () => db.ids("check_edits").map((id) => db.peek("check_edits", id)!)
  .filter((edit) => edit.action === "removed").map((edit) => edit.checkId).sort();
/** Checks with a stats doc that counts and indexes them, as the add path leaves it. */
const putCounted = (ids: string[]) => {
  ids.forEach((id) => put(id, { disabled: false }));
  db.put("user_check_stats", USER, { checkCount: ids.length, urlHashes: Object.fromEntries(ids.map((id) => [hashOf(id), id])) });
};
const page = (id: string, checkIds: string[], userId = USER) => db.put("status_pages", id, { userId, checkIds });

test("bulk delete: does for each check what a single delete does, and reports each row", async () => {
  putCounted(["a", "b", "c", "keep"]);
  db.put("checks", "theirs", { userId: "someone_else", url: "https://theirs.example.com" });
  page("p1", ["a", "keep", "b"]);
  page("p2", ["c"]);
  // A check that is not the account's is not deleted, so it stays on the page too.
  page("p3", ["keep", "theirs"]);
  page("foreign", ["a", "theirs"], "someone_else");

  const { results } = await call(checks.bulkDeleteChecks, { ids: ["a", "theirs", "b", "gone", "c", "a"] });
  assert.deepEqual(results, [
    { id: "a", success: true },
    { id: "theirs", success: false, error: "Check not found" },
    { id: "b", success: true },
    { id: "gone", success: false, error: "Check not found" },
    { id: "c", success: true },
  ]);
  assert.deepEqual(db.ids("checks").sort(), ["keep", "theirs"]);
  assert.deepEqual(db.peek("user_check_stats", USER), { checkCount: 1, urlHashes: { [hashOf("keep")]: "keep" } });
  assert.deepEqual(["p1", "p2", "p3", "foreign"].map((id) => db.peek("status_pages", id)!.checkIds), [["keep"], [], ["keep", "theirs"], ["a", "theirs"]]);
  assert.equal(db.peek("status_pages", "p3")!.updatedAt, undefined);
  assert.deepEqual(removed(), ["a", "b", "c"]);
});

test("bulk delete and single delete leave the same behind", async () => {
  const run = async (remove: () => Promise<unknown>) => {
    db.reset();
    putCounted(["a", "keep"]);
    page("p1", ["a", "keep"]);
    // Another account's page that names the check is not ours to change.
    page("foreign", ["a"], "someone_else");
    await remove();
    assert.deepEqual(db.peek("status_pages", "foreign"), { userId: "someone_else", checkIds: ["a"] });
    return {
      checks: db.ids("checks"),
      stats: db.peek("user_check_stats", USER),
      pages: db.peek("status_pages", "p1")!.checkIds,
      removed: removed(),
    };
  };
  const single = await run(() => call(checks.deleteWebsite, { id: "a" }));
  const bulk = await run(() => call(checks.bulkDeleteChecks, { ids: ["a"] }));
  assert.deepEqual(bulk, single);
  assert.deepEqual(single, { checks: ["keep"], stats: { checkCount: 1, urlHashes: { [hashOf("keep")]: "keep" } }, pages: ["keep"], removed: ["a"] });
});

test("single delete: someone else's check is refused and stays", async () => {
  putCounted(["mine"]);
  db.put("checks", "theirs", { userId: "someone_else", url: "https://theirs.example.com" });
  await assert.rejects(call(checks.deleteWebsite, { id: "theirs" }), { code: "permission-denied" });
  await assert.rejects(call(checks.deleteWebsite, { id: "gone" }), { code: "not-found" });
  assert.deepEqual(db.ids("checks").sort(), ["mine", "theirs"]);
  assert.equal(db.peek("user_check_stats", USER)?.checkCount, 1);
  assert.deepEqual(removed(), []);
});

test("bulk delete: 1,000 checks in one call", async () => {
  const ids = thousand("c");
  putCounted([...ids, "keep"]);
  page("p1", [...ids.slice(0, 30), "keep"]);
  const { results } = await call(checks.bulkDeleteChecks, { ids });
  assert.equal(results.filter((r: Doc) => r.success).length, 1000);
  assert.deepEqual(db.ids("checks"), ["keep"]);
  assert.deepEqual(db.peek("user_check_stats", USER), { checkCount: 1, urlHashes: { [hashOf("keep")]: "keep" } });
  assert.deepEqual(db.peek("status_pages", "p1")!.checkIds, ["keep"]);
  assert.equal(removed().length, 1000);
});

test("bulk delete: refuses anything that is not a list of ids, and a loop", async () => {
  for (const ids of [undefined, [], "a", [1], ["a/b"], [""], thousand("c").concat("one-more")]) {
    await assert.rejects(call(checks.bulkDeleteChecks, { ids }), { code: "invalid-argument" });
  }
  for (let i = 0; i < 5; i++) await call(checks.bulkDeleteChecks, { ids: thousand("gone") });
  await assert.rejects(call(checks.bulkDeleteChecks, { ids: ["gone"] }), { code: "resource-exhausted" });
  assert.deepEqual(db.ids("check_edits"), []);
});

test("bulk delete: a retry after a lost reply reports the checks deleted and tells the runner", async () => {
  putCounted(["a", "b", "keep"]);
  db.put("checks", "theirs", { userId: "someone_else", url: "https://theirs.example.com" });
  // The delete is written, its reply is lost, and the second attempt finds nothing to delete.
  loseTheReplyOfTheWrite();
  const { results } = await call(checks.bulkDeleteChecks, { ids: ["a", "theirs", "b", "gone"] });
  assert.deepEqual(results, [
    { id: "a", success: true },
    { id: "theirs", success: false, error: "Check not found" },
    { id: "b", success: true },
    { id: "gone", success: false, error: "Check not found" },
  ]);
  assert.deepEqual(db.ids("checks").sort(), ["keep", "theirs"]);
  // Counted once, although it was asked for twice.
  assert.deepEqual(db.peek("user_check_stats", USER), { checkCount: 1, urlHashes: { [hashOf("keep")]: "keep" } });
  assert.deepEqual(removed(), ["a", "b"]);

  // A whole second call no longer finds them: nothing proves they were this
  // account's, so nobody is told to drop a check on the caller's word.
  Object.assign(firestore, { runTransaction: realTransaction });
  const again = await call(checks.bulkDeleteChecks, { ids: ["a", "b"] });
  assert.deepEqual(again.results.map((r: Doc) => r.error), ["Check not found", "Check not found"]);
  assert.deepEqual(removed(), ["a", "b"]);
});

test("bulk delete in a team account: an editor may, a viewer and a stranger may not", async () => {
  const OWNER = `owner_cmd${n}`;
  db.put("users", OWNER, { tier: "pro" });
  const fresh = () => db.put("checks", "a", { userId: OWNER, url: "https://a.example.com", disabled: false });
  const asMember = () => call(checks.bulkDeleteChecks, { ids: ["a"], accountId: OWNER });
  fresh();

  await assert.rejects(asMember(), { code: "permission-denied" });
  db.put("teamMembers", `${OWNER}_${USER}`, { ownerUid: OWNER, memberUid: USER, role: "viewer" });
  await assert.rejects(asMember(), { code: "permission-denied" });
  assert.deepEqual([db.ids("checks"), removed()], [["a"], []]);

  db.put("teamMembers", `${OWNER}_${USER}`, { ownerUid: OWNER, memberUid: USER, role: "editor" });
  assert.deepEqual((await asMember()).results, [{ id: "a", success: true }]);
  assert.deepEqual([db.ids("checks"), removed()], [[], ["a"]]);

  // Without the account, the editor acts on their own: the owner's check is not theirs.
  fresh();
  assert.deepEqual((await call(checks.bulkDeleteChecks, { ids: ["a"] })).results, [{ id: "a", success: false, error: "Check not found" }]);
  assert.deepEqual(db.ids("checks"), ["a"]);
});

test("bulk delete: needs a signed-in caller", async () => {
  await assert.rejects(checks.bulkDeleteChecks.run({ data: { ids: ["a"] }, rawRequest: { headers: {} } } as never), { code: "unauthenticated" });
});

test("bulk enable: refuses anything that is not a list of ids", async () => {
  for (const ids of [undefined, [], "a", [1], ["a/b"], [""], Array.from({ length: 1001 }, (_, i) => `c${i}`)]) {
    await assert.rejects(call(checks.bulkEnableChecks, { ids }), { code: "invalid-argument" });
  }
});

test("enabling a check that is running tells the runner nothing", async () => {
  put("a", { disabled: false, lastChecked: PROBED, status: "offline" });
  assert.deepEqual(await call(checks.toggleCheckStatus, { id: "a", disabled: false }), { success: true, disabled: false, message: "Check enabled" });
  assert.deepEqual(notified(), []);
  assert.deepEqual([check("a").status, check("a").lastChecked], ["offline", PROBED]);
});

test("enabling a check that is enabled but never probed still tells the runner", async () => {
  put("a");
  await call(checks.toggleCheckStatus, { id: "a", disabled: false });
  assert.deepEqual([check("a").disabled, check("a").lastChecked], [false, 0]);
  // The retry of a call whose notice was lost.
  await call(checks.toggleCheckStatus, { id: "a", disabled: false });
  assert.deepEqual(notified(), ["a", "a"]);
  // After the runner's first probe there is nothing left to tell it.
  put("a", { ...check("a"), lastChecked: PROBED });
  await call(checks.toggleCheckStatus, { id: "a", disabled: false });
  assert.deepEqual(notified(), ["a", "a"]);
});

test("editing heartbeats keeps their ping url, also for the second one", async () => {
  for (const id of ["h1", "h2"]) put(id, { type: "heartbeat", url: `heartbeat://tok_${id}`, heartbeatToken: `tok_${id}`, disabled: false });
  for (const id of ["h1", "h2"]) {
    await call(checks.updateCheck, { id, type: "heartbeat", url: "", name: `Job ${id}`, checkFrequency: 10 });
    assert.deepEqual([check(id).url, check(id).name, check(id).checkFrequency], [`heartbeat://tok_${id}`, `Job ${id}`, 10]);
  }
});

test("a heartbeat that lost its url gets it back on the next edit", async () => {
  for (const id of ["h1", "h2"]) put(id, { type: "heartbeat", url: "", heartbeatToken: `tok_${id}`, disabled: false });
  for (const id of ["h1", "h2"]) {
    await call(checks.updateCheck, { id, type: "heartbeat", url: "", name: id });
    assert.equal(check(id).url, `heartbeat://tok_${id}`);
  }
});

test("a check without a ping token can't become a heartbeat", async () => {
  put("a", { disabled: false });
  await assert.rejects(call(checks.updateCheck, { id: "a", type: "heartbeat", url: "", name: "a" }), { code: "failed-precondition" });
  assert.deepEqual([check("a").type, check("a").url], ["website", "https://a.example.com"]);
});

test("updating regions while Clerk is down keeps the paid tier and every region", async () => {
  setTier("pro", Date.now() - 24 * 60 * 60 * 1000);
  const before = db.peek("users", USER);
  // Boston target on the US server, Frankfurt target pinned to the US.
  put("near", { checkRegion: "vps-us-1", targetLatitude: 42.4, targetLongitude: -71.1 });
  put("pinned", { checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1", targetLatitude: 50.1, targetLongitude: 8.7 });
  clerk.users = "error";
  assert.equal((await call(checks.updateCheckRegions, {})).updated, 0);
  assert.deepEqual(db.peek("users", USER), before);
  // An edit right after still sees Pro, so it doesn't pull the check to the default region either.
  await call(checks.updateCheck, { id: "pinned", checkFrequency: 10, checkRegionOverride: "vps-us-1" });
  assert.deepEqual([check("near").checkRegion, check("pinned").checkRegion, check("pinned").checkRegionOverride], ["vps-us-1", "vps-us-1", "vps-us-1"]);
});

test("updating regions stores what Clerk says now, without a moment of no tier", async () => {
  clerk.items = [item("pro", "active")];
  const seen: unknown[] = [];
  clerk.onBilling = () => { seen.push(db.peek("users", USER)?.tier); };
  await call(checks.updateCheckRegions, {});
  assert.deepEqual(new Set(seen), new Set(["free"]));
  assert.equal(db.peek("users", USER)?.tier, "pro");
});

test("a guessed plan never moves a check; a confirmed one without region choice does", async () => {
  const pinned = { disabled: false, checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" };
  const regions = () => [check("a").checkRegion, check("a").checkRegionOverride];
  // No tier on record and Clerk is down: Free is only a guess.
  db.put("users", USER, { email: "x" });
  clerk.users = "error";
  put("a", pinned);
  await call(checks.updateCheck, { id: "a", checkFrequency: 10, checkRegionOverride: "vps-us-1" });
  await call(checks.updateCheck, { id: "a", checkFrequency: 15 });
  assert.equal(check("a").checkFrequency, 15);
  assert.deepEqual(regions(), ["vps-us-1", "vps-us-1"]);

  const { results } = await call(checks.bulkAddChecks, {
    checks: [{ url: "https://acme-shop.dev", name: "New", type: "website", checkFrequency: 5, checkRegionOverride: "vps-us-1" }],
  });
  assert.equal(results[0].success, true, results[0].error);
  assert.equal(check(results[0].id).checkRegion, "vps-us-1");

  // Clerk answers for the next user: really Free.
  resetClerk();
  USER = `user_cmd${++n}`;
  setTier("free");
  put("a", pinned);
  await call(checks.updateCheck, { id: "a", checkFrequency: 10 });
  assert.deepEqual(regions(), ["vps-eu-1", "vps-eu-1"]);
});
