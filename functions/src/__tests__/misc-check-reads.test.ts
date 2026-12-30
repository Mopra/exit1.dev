// The check and user reads of six small consumers, through checks-repo and
// users-repo: the public badge, the CSV export, the shared checks of a guest,
// the status page incidents, the ownership check and the public monitor build.
// A local recorder around `checks` and `users` states every read each one
// sends. Clerk and BigQuery are stubbed: nothing here reaches the network.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
// Before any consumer loads: public-monitors.ts makes its client at import.
const bigqueryClient = require("../bigquery-client") as { createBigQuery: unknown };
let bigQueryQueries = 0;
bigqueryClient.createBigQuery = () => ({
  projectId: "exit1-dev",
  query: async () => { bigQueryQueries++; return [[]]; },
});
const badgeAnalytics = require("../badge-analytics") as { trackBadgeView: unknown };
let badgeViews: Array<Record<string, unknown>> = [];
badgeAnalytics.trackBadgeView = (view: Record<string, unknown>) => { badgeViews.push(view); };

const { firestore } = require("../init") as typeof import("../init");
const { badge } = require("../badge") as typeof import("../badge");
const { exportChecksCsv } = require("../csv-export") as typeof import("../csv-export");
const sharedChecks = require("../shared-checks") as typeof import("../shared-checks");
const incidents = require("../status-page-incidents") as typeof import("../status-page-incidents");
const { assertCheckOwnership } = require("../check-ownership") as typeof import("../check-ownership");
const { buildPublicMonitors } = require("../public-monitors") as typeof import("../public-monitors");
const { sealCheckRef } = require("../shared-check-ref") as typeof import("../shared-check-ref");
const { membershipId } = require("../team-access") as typeof import("../team-access");
const { SHARED_CHECK_SOURCE_FIELDS } = require("../folder-access") as typeof import("../folder-access");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Call = unknown[];
type Fn = (...args: unknown[]) => unknown;
type Raw = Record<string, Fn> & { id: string };

const db = new FakeFirestore();
db.install(firestore);

/** Every read or write that reached `checks` or `users`, in order. */
let calls: Call[] = [];
const RECORDED = new Set(["checks", "users"]);

const recordedRef = (name: string, raw: Raw) => ({
  ...raw,
  raw,
  get: async (...args: unknown[]) => { calls.push(["doc.get", `${name}/${raw.id}`, ...args]); return raw.get(...args); },
  set: async (...args: unknown[]) => { calls.push(["doc.set", `${name}/${raw.id}`, ...args]); return raw.set(...args); },
  update: async (...args: unknown[]) => { calls.push(["doc.update", `${name}/${raw.id}`, ...args]); return raw.update(...args); },
  delete: async (...args: unknown[]) => { calls.push(["doc.delete", `${name}/${raw.id}`, ...args]); return raw.delete(...args); },
});

const recordedQuery = (raw: Record<string, Fn>, chain: Call[]): Record<string, unknown> => {
  const step = (method: string) => (...args: unknown[]) =>
    recordedQuery(raw[method](...args) as Record<string, Fn>, [...chain, [method, ...args]]);
  return {
    ...raw,
    where: step("where"),
    select: step("select"),
    orderBy: step("orderBy"),
    limit: step("limit"),
    get: async () => { calls.push([...chain, ["get"]]); return raw.get(); },
  };
};

const plainCollection = firestore.collection as unknown as (name: string) => Record<string, Fn>;
const plainGetAll = firestore.getAll as unknown as Fn;
Object.assign(firestore, {
  collection: (name: string) => {
    const raw = plainCollection(name);
    if (!RECORDED.has(name)) return raw;
    return {
      ...recordedQuery(raw, [["collection", name]]),
      doc: (...args: unknown[]) => recordedRef(name, raw.doc(...args) as Raw),
    };
  },
  getAll: (...args: Array<{ raw?: Raw; id?: string; collectionName?: string; fieldMask?: string[] }>) => {
    const refs = args.filter((a) => !("fieldMask" in a));
    if (refs.length === 0) throw new Error("getAll needs at least one document");
    const options = args.find((a) => "fieldMask" in a);
    if (refs.some((ref) => RECORDED.has(ref.collectionName ?? ""))) {
      calls.push(["getAll", ...refs.map((ref) => `${ref.collectionName}/${ref.id}`), ...(options ? [options] : [])]);
    }
    return plainGetAll(...args.map((a) => a.raw ?? a));
  },
});

const OWNER = "user_owner";
const OTHER = "user_other";
const GUEST = "user_guest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc, uid = OWNER) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

const rejects = (promise: Promise<unknown>, code: string, message: string) =>
  assert.rejects(promise, (error: { code?: string; message?: string }) => {
    assert.equal(error.code, code);
    assert.equal(error.message, message);
    return true;
  });

const setPro = () => {
  clerk.items = [item("pro", "active")];
  db.put("users", OWNER, { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: Date.now() });
};

const checkCalls = () => calls.filter((c) => JSON.stringify(c).includes("checks"));

beforeEach(() => {
  db.reset();
  resetClerk();
  calls = [];
  badgeViews = [];
  bigQueryQueries = 0;
});

// ── check-ownership.ts ──────────────────────────────────────────────────────

test("assertCheckOwnership: one read of the check; missing, empty, foreign and owned", async () => {
  db.put("checks", "mine", { userId: OWNER });
  db.put("checks", "theirs", { userId: OTHER });
  db.put("checks", "empty", {});
  // A stored id field never decides who owns the check.
  db.put("checks", "odd", { userId: OWNER, id: "something-else" });

  await rejects(assertCheckOwnership(OWNER, "gone"), "not-found", "Website not found");
  await rejects(assertCheckOwnership(OWNER, "empty"), "permission-denied", "Access denied");
  await rejects(assertCheckOwnership(OWNER, "theirs"), "permission-denied", "Access denied");
  await assertCheckOwnership(OWNER, "mine");
  await assertCheckOwnership(OWNER, "odd");

  assert.deepEqual(calls, [
    ["doc.get", "checks/gone"],
    ["doc.get", "checks/empty"],
    ["doc.get", "checks/theirs"],
    ["doc.get", "checks/mine"],
    ["doc.get", "checks/odd"],
  ]);
});

// ── status-page-incidents.ts ────────────────────────────────────────────────

test("incident checks: one getAll in the order asked; a missing or foreign check is refused", async () => {
  db.put("status_pages", "page1", { userId: OWNER });
  db.put("checks", "a", { userId: OWNER });
  db.put("checks", "b", { userId: OWNER });
  db.put("checks", "theirs", { userId: OTHER });
  const create = (affectedCheckIds: string[]) => call(incidents.manageStatusPageIncident, {
    action: "create",
    statusPageId: "page1",
    title: "Checkout is slow",
    affectedCheckIds,
    update: { status: "investigating", message: "We are looking into it." },
  });
  const refused = "One of the affected checks was not found";

  await rejects(create(["a", "gone"]), "invalid-argument", refused);
  await rejects(create(["theirs", "a"]), "invalid-argument", refused);
  assert.deepEqual(db.ids("status_page_incidents"), []);

  await create(["b", "a"]);
  assert.equal(db.ids("status_page_incidents").length, 1);

  // No checks named: no read at all (getAll refuses an empty list).
  await create([]);

  assert.deepEqual(calls, [
    ["getAll", "checks/a", "checks/gone"],
    ["getAll", "checks/theirs", "checks/a"],
    ["getAll", "checks/b", "checks/a"],
  ]);
});

test("getStatusPageCheckDowntimes: a foreign check is refused before any history is read", async () => {
  db.put("status_pages", "page1", { userId: OWNER });
  db.put("checks", "theirs", { userId: OTHER });
  await rejects(
    call(incidents.getStatusPageCheckDowntimes, { statusPageId: "page1", checkId: "theirs" }),
    "invalid-argument",
    "One of the affected checks was not found",
  );
  assert.deepEqual(calls, [["getAll", "checks/theirs"]]);
  assert.equal(bigQueryQueries, 0);
});

// ── csv-export.ts ───────────────────────────────────────────────────────────

test("exportChecksCsv: one query on userId, every check of the account in the file", async () => {
  setPro();
  db.put("checks", "c2", { userId: OWNER, name: "Second", url: "https://two.example", orderIndex: 2 });
  db.put("checks", "c1", { userId: OWNER, name: "First", url: "https://one.example", orderIndex: 1, id: "stored-id" });
  db.put("checks", "x1", { userId: OTHER, name: "Foreign", url: "https://other.example", orderIndex: 0 });

  const result = await call(exportChecksCsv, {});
  assert.equal(result.success, true);
  assert.equal(result.checksRowCount, 2);
  const lines = (result.checksCsv as string).split("\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[1].startsWith("First,https://one.example"));
  assert.ok(lines[2].startsWith("Second,https://two.example"));
  assert.ok(!result.checksCsv.includes("Foreign"));

  assert.deepEqual(checkCalls(), [
    [["collection", "checks"], ["where", "userId", "==", OWNER], ["get"]],
  ]);
});

// ── shared-checks.ts ────────────────────────────────────────────────────────

const grant = (folders: string[]) =>
  db.put("teamFolderMembers", membershipId(OWNER, GUEST), {
    ownerUid: OWNER, memberUid: GUEST, ownerName: "Owner", folders,
  });

test("listSharedChecks: two selected queries per folder, the folder itself and what lies under it", async () => {
  setPro();
  grant(["A"]);
  db.put("checks", "in", { userId: OWNER, folder: "A", name: "In", url: "https://in.example", orderIndex: 2 });
  db.put("checks", "under", { userId: OWNER, folder: "A/b", name: "Under", url: "https://under.example", orderIndex: 1 });
  db.put("checks", "neighbour", { userId: OWNER, folder: "A-old", name: "Neighbour", url: "https://n.example" });
  db.put("checks", "theirs", { userId: OTHER, folder: "A", name: "Theirs", url: "https://t.example" });

  const result = await call(sharedChecks.listSharedChecks, {}, GUEST);
  const [account] = result.data.accounts;
  assert.equal(account.state, "active");
  assert.deepEqual(account.checks.map((c: { name: string }) => c.name), ["Under", "In"]);
  // A guest gets a ref, never the check id.
  assert.deepEqual(
    account.checks.map((c: { id: string }) => c.id),
    ["under", "in"].map((checkId) => sealCheckRef("sk_test_prod", GUEST, { ownerUid: OWNER, checkId })),
  );

  const fields = [...SHARED_CHECK_SOURCE_FIELDS];
  const folderQueries = checkCalls();
  assert.equal(folderQueries.length, 2);
  assert.deepEqual(folderQueries[0], [
    ["collection", "checks"], ["where", "userId", "==", OWNER], ["where", "folder", "==", "A"], ["select", ...fields], ["get"],
  ]);
  const [, , from, to, select, get] = folderQueries[1] as Call[];
  assert.deepEqual(folderQueries[1].slice(0, 2), [["collection", "checks"], ["where", "userId", "==", OWNER]]);
  assert.deepEqual(from, ["where", "folder", ">=", "A/"]);
  assert.deepEqual(to.slice(0, 3), ["where", "folder", "<"]);
  assert.ok(typeof to[3] === "string" && to[3] > "A/zzzz" && to[3] <= "A0", "the range ends right behind the folder's children");
  assert.deepEqual(select, ["select", ...fields]);
  assert.deepEqual(get, ["get"]);
});

test("getSharedCheckHistory: one masked getAll; missing, foreign and outside checks all look the same", async () => {
  setPro();
  grant(["A"]);
  db.put("checks", "in", { userId: OWNER, folder: "A" });
  db.put("checks", "outside", { userId: OWNER, folder: "B" });
  db.put("checks", "theirs", { userId: OTHER, folder: "A" });
  const history = (checkId: string) => call(
    sharedChecks.getSharedCheckHistory,
    { checkId: sealCheckRef("sk_test_prod", GUEST, { ownerUid: OWNER, checkId }) },
    GUEST,
  );

  for (const id of ["gone", "theirs", "outside"]) {
    await rejects(history(id), "not-found", "Check not found");
  }
  assert.equal(bigQueryQueries, 0);

  const ok = await history("in");
  assert.deepEqual(ok, { success: true, data: { hours: [] } });
  assert.equal(bigQueryQueries, 1);

  const mask = { fieldMask: ["userId", "folder"] };
  assert.deepEqual(checkCalls(), [
    ["getAll", "checks/gone", mask],
    ["getAll", "checks/theirs", mask],
    ["getAll", "checks/outside", mask],
    ["getAll", "checks/in", mask],
  ]);
});

// ── public-monitors.ts ──────────────────────────────────────────────────────

test("buildPublicMonitors: one query on public, one getAll of the distinct owners, admin owners only", async () => {
  db.put("users", "admin1", { admin: true });
  db.put("users", "plain", { admin: false });
  db.put("checks", "pub1", { userId: "admin1", public: true, url: "https://one.example", name: "One", status: "online", id: "stored-id" });
  db.put("checks", "pub2", { userId: "admin1", public: true, url: "https://two.example", name: "Two", status: "online" });
  db.put("checks", "customer", { userId: "plain", public: true, url: "https://customer.example", name: "Customer" });
  db.put("checks", "orphan", { userId: "nobody", public: true, url: "https://orphan.example", name: "Orphan" });
  db.put("checks", "off", { userId: "admin1", public: true, url: "https://off.example", disabled: true });
  db.put("checks", "domain", { userId: "admin1", public: true, url: "https://domain.example", type: "domain" });
  db.put("checks", "private", { userId: "admin1", public: false, url: "https://private.example" });

  const built = await buildPublicMonitors();
  assert.deepEqual(built.index.map((entry) => entry.slug).sort(), ["one.example", "two.example"]);
  // The page's check id is the document id, whatever the document stores under `id`.
  assert.deepEqual(
    built.pages.map((page) => [page.slug, page.checkId]).sort(),
    [["one.example", "pub1"], ["two.example", "pub2"]],
  );

  assert.deepEqual(calls, [
    [["collection", "checks"], ["where", "public", "==", true], ["get"]],
    ["getAll", "users/admin1", "users/plain", "users/nobody"],
  ]);
});

test("buildPublicMonitors: public checks without an admin owner abort the build; none at all reads no users", async () => {
  db.put("checks", "customer", { userId: "plain", public: true, url: "https://customer.example" });
  await assert.rejects(buildPublicMonitors(), /1 public-flagged check\(s\) but no owner has admin: true/);
  assert.deepEqual(calls, [
    [["collection", "checks"], ["where", "public", "==", true], ["get"]],
    ["getAll", "users/plain"],
  ]);

  db.reset();
  calls = [];
  const built = await buildPublicMonitors();
  assert.deepEqual({ index: built.index, pages: built.pages }, { index: [], pages: [] });
  assert.deepEqual(calls, [[["collection", "checks"], ["where", "public", "==", true], ["get"]]]);
});

// ── badge.ts ────────────────────────────────────────────────────────────────

interface BadgeReply { status: number; body: string; headers: Record<string, string> }

const getBadge = (path: string, query: Doc = {}): Promise<BadgeReply> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    const reply = { status: 0 };
    const res = {
      setHeader: (name: string, value: unknown) => { headers[name.toLowerCase()] = String(value); return res; },
      getHeader: (name: string) => headers[name.toLowerCase()],
      set: (name: string, value: unknown) => res.setHeader(name, value),
      header: (name: string, value: unknown) => res.setHeader(name, value),
      on: () => res,
      status: (code: number) => { reply.status = code; return res; },
      send: (body: unknown) => { resolve({ status: reply.status, body: String(body), headers }); return res; },
      end: () => { resolve({ status: reply.status, body: "", headers }); return res; },
    };
    const req = {
      method: "GET", path, url: path, query, ip: "203.0.113.9",
      headers: { "x-forwarded-for": "203.0.113.9" } as Record<string, string>,
      header: (name: string) => req.headers[name.toLowerCase()],
      get: (name: string) => req.headers[name.toLowerCase()],
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Promise.resolve((badge as any)(req, res)).catch(reject);
  });

test("badge: one cached read per check; a missing, a disabled and a normal check keep their answers", async () => {
  db.put("checks", "badge-up", { userId: OWNER, name: "Shop", status: "online", userTier: "free" });
  db.put("checks", "badge-off", { userId: OWNER, name: "Paused", status: "online", disabled: true });
  db.put("checks", "badge-domain", { userId: OWNER, name: "Domain", type: "domain" });

  const missing = await getBadge("/v1/badge/badge-gone");
  assert.equal(missing.status, 200);
  assert.equal(missing.headers["content-type"], "image/svg+xml");
  assert.equal(missing.headers["cache-control"], "public, max-age=60, s-maxage=60");
  assert.ok(missing.body.includes("unknown"));

  const up = await getBadge("/v1/badge/badge-up");
  assert.equal(up.status, 200);
  assert.equal(up.headers["cache-control"], "public, max-age=300, s-maxage=300");
  assert.ok(up.body.includes("Shop"));

  const off = await getBadge("/v1/badge/badge-off");
  assert.equal(off.headers["cache-control"], "public, max-age=300, s-maxage=300");
  assert.ok(off.body.includes("Paused"));
  assert.notEqual(off.body, up.body.replace("Shop", "Paused"), "a disabled check does not render as a live one");

  const domain = await getBadge("/v1/badge/badge-domain");
  assert.equal(domain.headers["cache-control"], "public, max-age=60, s-maxage=60");

  // Second round: served from the instance cache, the missing check included.
  await getBadge("/v1/badge/badge-gone");
  await getBadge("/v1/badge/badge-up");
  const embed = await getBadge("/v1/badge/badge-up/embed.js");
  assert.equal(embed.headers["content-type"], "application/javascript; charset=utf-8");
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, [
    ["doc.get", "checks/badge-gone"],
    ["doc.get", "checks/badge-up"],
    ["doc.get", "checks/badge-off"],
    ["doc.get", "checks/badge-domain"],
  ]);
  // Views are counted for checks that exist only, under the owner read from the check.
  assert.deepEqual(
    badgeViews.map((view) => [view.checkId, view.userId, view.embed]),
    [["badge-up", OWNER, false], ["badge-off", OWNER, false], ["badge-up", OWNER, false], ["badge-up", OWNER, true]],
  );
});
