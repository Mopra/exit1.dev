// Domain expiry monitoring against an in-memory Firestore and a stubbed Clerk:
// what the callables answer and write, and how the scheduled refresh batches.
//
// Nothing here may reach the network. RDAP goes through fetch, which the fake
// Clerk already refuses for every other host. WHOIS opens a socket of its own
// and waits two seconds between lookups, so it is replaced below, and a socket
// that is opened anyway throws. Only "not a domain" is meant to reach a lookup,
// and it fails there: a refresh ends in its error path.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { FakeFirestore } from "./fake-firestore";
import { clerk, FREE, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

// The fake Clerk gives every user the same plan. Here each user has its own:
// paid when asPro() said so, Free otherwise.
const paidPlans = new Map<string, string>();
const clerkFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const user = url.pathname.split("/").find((part) => part.startsWith("user_"));
  if (url.hostname === "api.clerk.com" && user) {
    const plan = paidPlans.get(user);
    clerk.items = plan ? [item(plan, "active")] : FREE;
  }
  return clerkFetch(input, init);
}) as typeof fetch;

/** Every attempt to leave the process. Each test must end with none. */
const strayNetwork: string[] = [];
const NOT_A_DOMAIN = "not a domain";
Object.assign(net.Socket.prototype, {
  connect(...args: unknown[]) {
    strayNetwork.push(`socket ${JSON.stringify(args[0])}`);
    throw new Error("no network in tests: a socket was opened");
  },
});

/* eslint-disable @typescript-eslint/no-require-imports */
Object.assign(require("../whois-client") as typeof import("../whois-client"), {
  queryWhois: async (domain: string) => {
    if (domain !== NOT_A_DOMAIN) strayNetwork.push(`whois ${domain}`);
    throw new Error(`no network in tests: whois ${domain}`);
  },
});
const { firestore } = require("../init") as typeof import("../init");
const di = require("../domain-intelligence") as typeof import("../domain-intelligence");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;

const db = new FakeFirestore();
db.install(firestore);

// Count what each batch holds when it is committed.
const commits: number[] = [];
const fakeBatch = firestore.batch.bind(firestore) as unknown as () => Record<string, (...args: unknown[]) => unknown>;
Object.assign(firestore, {
  batch: () => {
    const batch = fakeBatch();
    let staged = 0;
    return {
      ...batch,
      update: (...args: unknown[]) => { staged++; return batch.update(...args); },
      commit: async () => { commits.push(staged); return batch.commit(); },
    };
  },
});

const STALE = Date.now() - 24 * 60 * 60 * 1000;
let n = 0;
let USER = "";
beforeEach(() => {
  db.reset();
  resetClerk();
  paidPlans.clear();
  strayNetwork.length = 0;
  commits.length = 0;
  USER = `user_di${++n}`;
});
afterEach(() => {
  assert.deepEqual(strayNetwork, [], "the test reached for the network");
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid: USER, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;
const put = (id: string, doc: Doc = {}) =>
  db.put("checks", id, { userId: USER, type: "website", url: `https://www.${id}.com`, name: id, ...doc });
const check = (id: string) => db.peek("checks", id)!;
const asPro = () => {
  db.put("users", USER, { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: Date.now() });
  paidPlans.set(USER, "pro");
};
/** The fake matches on literal field names, so a watched check carries both shapes. */
const watching = (domain: string, extra: Doc = {}): Doc => ({
  "domainExpiry.enabled": true, "domainExpiry.domain": domain, "domainExpiry.nextCheckAt": 1,
  domainExpiry: { enabled: true, domain, nextCheckAt: 1, alertThresholds: [30], ...extra },
});
const checkReads = () => db.reads.filter((name) => name === "checks").length;

// ── The callables: a check that is missing and one of another account ───────

const SINGLE = [
  ["enableDomainExpiry", di.enableDomainExpiry],
  ["disableDomainExpiry", di.disableDomainExpiry],
  ["updateDomainExpiry", di.updateDomainExpiry],
  ["refreshDomainExpiry", di.refreshDomainExpiry],
] as const;
for (const [name, fn] of SINGLE) {
  test(`${name}: missing and somebody else's check are the same not-found, and nothing is written`, async () => {
    asPro();
    put("theirs", { userId: "user_other", ...watching("theirs.com") });
    const before = structuredClone(check("theirs"));
    for (const checkId of ["nope", "theirs"]) {
      await assert.rejects(call(fn, { checkId, alertThresholds: [10] }), { code: "not-found", message: "Check not found" });
    }
    assert.deepEqual(check("theirs"), before);
    assert.deepEqual(db.ids("checks"), ["theirs"]);
    assert.equal(checkReads(), 2, "one read per call");
  });
}

test("bulkEnableDomainExpiry: missing and somebody else's check fail one by one, the rest go on", async () => {
  asPro();
  put("theirs", { userId: "user_other" });
  put("mine");
  const { data } = await call(di.bulkEnableDomainExpiry, { checkIds: ["nope", "theirs", "mine"] });
  assert.deepEqual(data.results, [
    { checkId: "nope", success: false, error: "Check not found" },
    { checkId: "theirs", success: false, error: "Check not found" },
    { checkId: "mine", success: true, domain: "mine.com" },
  ]);
  assert.equal(check("theirs").domainExpiry, undefined);
  assert.equal((check("mine").domainExpiry as Doc).enabled, true);
  assert.equal(checkReads(), 4, "three checks read, one duplicate lookup");
});

// ── The callables: what they write ──────────────────────────────────────────

test("enableDomainExpiry: writes the whole domainExpiry map and nothing else", async () => {
  asPro();
  put("c1", { folder: "f" });
  const before = structuredClone(check("c1"));
  const reply = await call(di.enableDomainExpiry, { checkId: "c1", alertThresholds: [60, 5] });
  const stored = check("c1").domainExpiry as Doc;
  assert.deepEqual(reply, { success: true, data: { checkId: "c1", domainExpiry: stored } });
  assert.deepEqual({ ...stored, nextCheckAt: 0 }, {
    enabled: true, domain: "c1.com", status: "unknown", lastCheckedAt: 0, nextCheckAt: 0,
    consecutiveErrors: 0, alertThresholds: [60, 5], alertsSent: [],
  });
  assert.deepEqual({ ...check("c1"), domainExpiry: undefined }, { ...before, domainExpiry: undefined });
  assert.equal(checkReads(), 2, "the check and the duplicate lookup");
});

test("enableDomainExpiry: already on answers with what is stored, no lookup and no write", async () => {
  asPro();
  put("c1", watching("c1.com"));
  const before = structuredClone(check("c1"));
  const reply = await call(di.enableDomainExpiry, { checkId: "c1" });
  assert.deepEqual(reply, { success: true, data: { checkId: "c1", domainExpiry: before.domainExpiry } });
  assert.deepEqual(check("c1"), before);
  assert.equal(checkReads(), 1);
});

test("enableDomainExpiry: a domain the account already watches is refused by the other check's name", async () => {
  asPro();
  put("first", { name: "The first one", url: "https://shop.example.com", ...watching("example.com") });
  put("second", { url: "https://www.example.com" });
  await assert.rejects(call(di.enableDomainExpiry, { checkId: "second" }), {
    code: "already-exists",
    message: 'Domain "example.com" is already monitored on check "The first one"',
  });
  assert.equal(check("second").domainExpiry, undefined);
  const { data } = await call(di.bulkEnableDomainExpiry, { checkIds: ["second"] });
  assert.deepEqual(data.results, [
    { checkId: "second", success: false, error: 'Domain "example.com" is already monitored on check "The first one"' },
  ]);
});

test("disableDomainExpiry: switches the one field off; a domain-only check is refused", async () => {
  put("c1", watching("c1.com"));
  put("d1", { type: "domain", ...watching("d1.com") });
  const before = structuredClone(check("c1"));
  assert.deepEqual(await call(di.disableDomainExpiry, { checkId: "c1" }), { success: true });
  assert.deepEqual(check("c1"), { ...before, "domainExpiry.enabled": false });

  const domainOnly = structuredClone(check("d1"));
  await assert.rejects(call(di.disableDomainExpiry, { checkId: "d1" }), {
    code: "failed-precondition",
    message: "This is a domain-only check. Delete the check to stop monitoring its expiry.",
  });
  assert.deepEqual(check("d1"), domainOnly);
});

test("updateDomainExpiry: stores valid thresholds, highest first; refused when monitoring is off", async () => {
  put("c1", watching("c1.com"));
  put("off");
  const before = structuredClone(check("c1"));
  assert.deepEqual(await call(di.updateDomainExpiry, { checkId: "c1", alertThresholds: [7, 400, 30, 1.5] }), { success: true });
  assert.deepEqual(check("c1"), { ...before, "domainExpiry.alertThresholds": [30, 7] });
  assert.deepEqual(await call(di.updateDomainExpiry, { checkId: "c1" }), { success: true });
  assert.deepEqual(check("c1"), { ...before, "domainExpiry.alertThresholds": [30, 7] });

  for (const fn of [di.updateDomainExpiry, di.refreshDomainExpiry]) {
    await assert.rejects(call(fn, { checkId: "off" }), { code: "failed-precondition", message: "Domain expiry monitoring not enabled" });
  }
});

test("getDomainIntelligence: the account's watched checks by document id, soonest expiry first", async () => {
  put("late", { folder: "f", ...watching("late.com", { daysUntilExpiry: 90 }) });
  put("soon", { id: "stored-id", ...watching("soon.com", { daysUntilExpiry: 3 }) });
  put("unknown", watching("unknown.com"));
  put("off");
  put("theirs", { userId: "user_other", ...watching("theirs.com") });
  const reply = await call(di.getDomainIntelligence, {});
  assert.equal(reply.success, true);
  assert.equal(reply.data.count, 3);
  assert.deepEqual(reply.data.domains, [
    { checkId: "soon", checkName: "soon", checkUrl: "https://www.soon.com", folder: undefined,
      enabled: true, domain: "soon.com", nextCheckAt: 1, alertThresholds: [30], daysUntilExpiry: 3 },
    { checkId: "late", checkName: "late", checkUrl: "https://www.late.com", folder: "f",
      enabled: true, domain: "late.com", nextCheckAt: 1, alertThresholds: [30], daysUntilExpiry: 90 },
    { checkId: "unknown", checkName: "unknown", checkUrl: "https://www.unknown.com", folder: undefined,
      enabled: true, domain: "unknown.com", nextCheckAt: 1, alertThresholds: [30] },
  ]);
  assert.equal(checkReads(), 1);
});

// ── The scheduled refresh ───────────────────────────────────────────────────

test("refresh: nothing due means one read, no batch committed, nothing written", async () => {
  put("later", { "domainExpiry.enabled": true, "domainExpiry.nextCheckAt": Date.now() + 60_000 });
  put("off", { "domainExpiry.enabled": false, "domainExpiry.nextCheckAt": 1 });
  const before = [structuredClone(check("later")), structuredClone(check("off"))];
  await di.runDomainExpiryCheck();
  assert.deepEqual([check("later"), check("off")], before);
  assert.deepEqual(commits, []);
  assert.deepEqual(db.reads, ["checks"]);
});

test("refresh: a plan without it switches the check off, keeps the earlier cut record, writes no id", async () => {
  db.put("users", USER, { tier: "nano", tierUpdatedAt: STALE });
  put("c1", { ...watching("c1.com"), planCut: { speed: { from: 1, to: 5 } } });
  const before = structuredClone(check("c1"));
  await di.runDomainExpiryCheck();
  assert.deepEqual(check("c1"), {
    ...before,
    "domainExpiry.enabled": false,
    planCut: { speed: { from: 1, to: 5 }, domainIntel: true },
  });
  assert.equal("id" in check("c1"), false);
  assert.deepEqual(commits, [1]);
});

test("refresh: a paused check is skipped without a write or a commit", async () => {
  asPro();
  put("c1", { ...watching("c1.com"), disabled: true });
  const before = structuredClone(check("c1"));
  await di.runDomainExpiryCheck();
  assert.deepEqual(check("c1"), before);
  assert.deepEqual(commits, []);
});

test("refresh: a failed lookup backs off under domainExpiry.*, and no id is written", async () => {
  asPro();
  put("c1", watching(NOT_A_DOMAIN, { consecutiveErrors: 1, status: "active" }));
  const before = structuredClone(check("c1"));
  const start = Date.now();
  await di.runDomainExpiryCheck();
  const after = check("c1");
  assert.deepEqual(Object.keys(after).sort(), [
    ...Object.keys(before),
    "domainExpiry.consecutiveErrors", "domainExpiry.lastCheckedAt", "domainExpiry.lastError", "domainExpiry.status",
  ].sort());
  assert.equal(after["domainExpiry.consecutiveErrors"], 2);
  assert.equal(after["domainExpiry.status"], "active");
  const next = Number(after["domainExpiry.nextCheckAt"]);
  assert.ok(next >= start + 2 * 60 * 60 * 1000 && next <= Date.now() + 2 * 60 * 60 * 1000, `two hours on, got ${next}`);
  assert.deepEqual(after.domainExpiry, before.domainExpiry);
  assert.deepEqual(commits, [1]);
});

test("refresh: a lookup that fills the batch to 400 commits it, the rest goes in the last commit", async () => {
  // 399 switched off for a Free owner, then two failed lookups for a Pro owner.
  const FREE_USER = `${USER}_free`;
  db.put("users", FREE_USER, { tier: "nano", tierUpdatedAt: STALE });
  for (let i = 0; i < 399; i++) put(`f${i}`, { userId: FREE_USER, ...watching(`f${i}.com`) });
  asPro();
  put("p1", watching(NOT_A_DOMAIN));
  put("p2", watching(NOT_A_DOMAIN));
  await di.runDomainExpiryCheck();
  assert.deepEqual(commits, [400, 1]);
  assert.equal(db.ids("checks").filter((id) => check(id)["domainExpiry.enabled"] === false).length, 399);
  assert.equal(check("p1")["domainExpiry.consecutiveErrors"], 1);
  assert.equal(check("p2")["domainExpiry.consecutiveErrors"], 1);
  assert.equal(checkReads(), 1);
  assert.equal(clerk.billingCalls, 1, "one tier lookup for the stale owner, none for the fresh one");
});

test("refresh: takes at most 500; switching off does not commit at 400, as it never did", async () => {
  db.put("users", USER, { tier: "nano", tierUpdatedAt: STALE });
  for (let i = 0; i < 501; i++) put(`c${i}`, watching(`c${i}.com`));
  await di.runDomainExpiryCheck();
  assert.deepEqual(commits, [500]);
  assert.equal(db.ids("checks").filter((id) => check(id)["domainExpiry.enabled"] === false).length, 500);
  assert.equal(check("c500")["domainExpiry.enabled"], true);
  assert.equal(checkReads(), 1);
});
