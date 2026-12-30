// getAdminStats, getSystemStatus and recomputeAllTiers reach Firestore through
// the data modules. These run the real callables against a recording Firestore
// and pin every read and write: collection, filters, order, limit, method and
// payload. Clerk is the in-process fake and BigQuery is cut off: no network.
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";
import * as logger from "firebase-functions/logger";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { getAdminStats } = require("../admin") as typeof import("../admin");
const { getSystemStatus } = require("../system") as typeof import("../system");
const { recomputeAllTiers } = require("../recompute-tiers") as typeof import("../recompute-tiers");
/* eslint-enable @typescript-eslint/no-require-imports */

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const ADMIN = "admin_1";

type Doc = Record<string, unknown>;
interface Write { path: string; method: string; data: Doc; options?: unknown }
/* eslint-disable @typescript-eslint/no-explicit-any */
type Loose = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const db = new FakeFirestore();
/** Every read and write, in order, as text. */
const log: string[] = [];
/** Every direct document write, with its payload as given. */
const writes: Write[] = [];
/** What a count query answers. May throw. */
let countFor: (query: string) => number = () => 0;
/** Rows for a query the small fake cannot filter (`!=`, `>`), by its text. */
let canned: Record<string, Array<{ id: string; data: Doc }>> = {};
/** A query that fails, by its text. */
let refused: Record<string, Error> = {};

/** The shared fake, with a recorder in front of collection(). */
function install(): void {
  db.install(firestore);
  const base = (firestore as Loose).collection as (name: string) => Loose;
  const chain = (inner: Loose, desc: string): Loose => ({
    where: (field: string, op: string, value: unknown) =>
      chain(inner.where(field, op, value), `${desc} where ${field} ${op} ${JSON.stringify(value)}`),
    orderBy: (field: string, dir?: string) => chain(inner.orderBy(field, dir), `${desc} orderBy ${field} ${dir}`),
    limit: (max: number) => chain(inner.limit(max), `${desc} limit ${max}`),
    select: (...names: string[]) => chain(inner.select(...names), `${desc} select ${names.join(",")}`),
    count: () => ({
      get: async () => {
        log.push(`${desc} count`);
        const count = countFor(desc);
        return { data: () => ({ count }) };
      },
    }),
    get: async () => {
      log.push(`${desc} get`);
      if (refused[desc]) throw refused[desc];
      const rows = canned[desc];
      if (!rows) return inner.get();
      const docs = rows.map((row) => ({ id: row.id, exists: true, data: () => structuredClone(row.data) }));
      return { docs, size: docs.length, empty: docs.length === 0 };
    },
  });
  Object.assign(firestore, {
    collection: (name: string) => {
      const col = base(name);
      return {
        ...chain(col, name),
        add: col.add,
        doc: (id?: string) => {
          const ref = col.doc(id);
          const path = `${name}/${ref.id}`;
          const write = (method: "set" | "update") => async (data: Doc, options?: unknown) => {
            log.push(`${path} ${method}`);
            writes.push({ path, method, data, ...(options === undefined ? {} : { options }) });
            return method === "set" ? ref.set(data, options) : ref.update(data);
          };
          return {
            ...ref,
            get: async (...args: unknown[]) => { log.push(`${path} get`); return ref.get(...args); },
            set: write("set"),
            update: write("update"),
          };
        },
      };
    },
  });
}

let errorLog: unknown[][] = [];

beforeEach(() => {
  mock.restoreAll();
  mock.method(Date, "now", () => NOW);
  // admin.ts counts rows in BigQuery too. It must never leave this process.
  mock.method(BigQuery.prototype, "query", async () => { throw new Error("no BigQuery in tests"); });
  errorLog = [];
  mock.method(logger, "error", (...args: unknown[]) => { errorLog.push(args); });
  mock.method(logger, "warn", () => undefined);
  mock.method(logger, "info", () => undefined);
  resetClerk();
  install();
  db.reset();
  log.length = 0;
  writes.length = 0;
  countFor = () => 0;
  canned = {};
  refused = {};
  // A fresh cached answer, so the admin gate needs no Clerk lookup.
  db.put("users", ADMIN, { admin: true, updatedAt: NOW });
});

type Runnable = { run: (request: never) => unknown };
const call = (fn: Runnable, uid: string | null, data?: unknown) =>
  Promise.resolve(fn.run({ auth: uid ? { uid } : undefined, data } as never)) as Promise<Loose>;

const rejectsWith = (promise: Promise<unknown>, code: string, message: string) =>
  assert.rejects(promise, (err: { code?: string; message?: string }) => {
    assert.equal(err.code, code);
    assert.equal(err.message, message);
    return true;
  });

// ── getSystemStatus ─────────────────────────────────────────────────────────

const FAILING_QUERY =
  `checks where lastError != null where lastChecked > ${NOW - DAY} orderBy lastChecked desc limit 10`;

test("getSystemStatus: one query for failing checks of the last day, newest first, at most ten", async () => {
  canned[FAILING_QUERY] = [
    // A stored `id` field does not win: the document id is the id.
    { id: "c2", data: { id: "stored-id", url: "https://b.example", lastError: "timeout", lastChecked: NOW - 5, status: "offline" } },
    { id: "c1", data: { lastError: "HTTP 500", lastChecked: NOW - 9 } },
  ];
  const res = await call(getSystemStatus, ADMIN);
  assert.deepEqual(log, [`users/${ADMIN} get`, `${FAILING_QUERY} get`]);
  assert.deepEqual(writes, []);
  assert.equal(res.success, true);
  assert.deepEqual(res.data.recentErrors, [
    { id: "c2", website: "https://b.example", error: "timeout", timestamp: NOW - 5, status: "offline" },
    { id: "c1", website: "Unknown", error: "HTTP 500", timestamp: NOW - 9, status: undefined },
  ]);
  assert.deepEqual(res.data.services, { firestore: true, functions: true });
  assert.equal(res.data.systemInfo.timestamp, NOW);
});

test("getSystemStatus: a failing query is logged and answered with success false, not thrown", async () => {
  const boom = new Error("index missing");
  refused[FAILING_QUERY] = boom;
  const res = await call(getSystemStatus, ADMIN);
  assert.equal(res.success, false);
  assert.equal(res.error, "index missing");
  assert.deepEqual(res.data, { recentErrors: [], systemInfo: null, services: { firestore: false, functions: false } });
  assert.deepEqual(errorLog, [["Error getting system status:", boom]]);
});

test("getSystemStatus: admin gate first, no checks read for anyone else", async () => {
  await rejectsWith(call(getSystemStatus, null), "unauthenticated", "Authentication required");
  assert.deepEqual(log, []);
  db.put("users", "u1", { admin: false, updatedAt: NOW });
  await rejectsWith(call(getSystemStatus, "u1"), "permission-denied", "Admin access required");
  assert.deepEqual(log, ["users/u1 get"]);
});

// ── getAdminStats ───────────────────────────────────────────────────────────

const COUNTS: Record<string, number> = {
  "checks": 40,
  "checks where disabled == true": 4,
  "user_check_stats": 7,
  "webhooks": 9,
  "webhooks where enabled == true": 6,
};

const ADMIN_STATS_READS = [
  `users/${ADMIN} get`,
  "admin_metadata/stats_cache get",
  "checks count",
  "checks count",
  "checks where disabled == true count",
  'checks where disabled != true where status in ["up","online"] count',
  'checks where disabled != true where status in ["down","offline"] count',
  `checks where createdAt >= ${NOW - 7 * DAY} count`,
  "user_check_stats count",
  "webhooks count",
  "webhooks where enabled == true count",
  `checks where createdAt >= ${NOW - DAY} count`,
  "admin_metadata/stats_cache set",
];

test("getAdminStats: the count queries, in order, and where each number lands", async () => {
  countFor = (query) => COUNTS[query] ?? 0;
  const res = await call(getAdminStats, ADMIN, { refresh: true });
  assert.deepEqual(log, ADMIN_STATS_READS);
  assert.equal(res.success, true);
  assert.equal(res.data.activeUsers, 7);
  assert.equal(res.data.totalChecks, 40);
  assert.equal(res.data.totalWebhooks, 9);
  assert.equal(res.data.enabledWebhooks, 6);
  assert.deepEqual(res.data.checksByStatus, { online: 0, offline: 0, unknown: 36, disabled: 4 });
  // The only write is the cache document, set without merge.
  assert.deepEqual(writes.map((w) => [w.path, w.method, "options" in w]), [["admin_metadata/stats_cache", "set", false]]);
  assert.deepEqual(writes[0].data, { payload: res.data, updatedAt: NOW });
  assert.equal(errorLog.some((args) => args[0] === "Aggregate count failed"), false);
});

test("getAdminStats: a failing user_check_stats count is logged and reads as 0", async () => {
  const boom = new Error("count refused");
  countFor = (query) => {
    if (query === "user_check_stats") throw boom;
    return COUNTS[query] ?? 0;
  };
  const res = await call(getAdminStats, ADMIN, { refresh: true });
  assert.deepEqual(log, ADMIN_STATS_READS);
  assert.equal(res.data.activeUsers, 0);
  assert.equal(res.data.totalWebhooks, 9);
  assert.deepEqual(errorLog.filter((args) => args[0] === "Aggregate count failed"), [["Aggregate count failed", boom]]);
});

test("getAdminStats: the webhook counts have no safety net, a failure fails the call", async () => {
  for (const failing of ["webhooks", "webhooks where enabled == true"]) {
    log.length = 0;
    writes.length = 0;
    countFor = (query) => {
      if (query === failing) throw new Error("count refused");
      return COUNTS[query] ?? 0;
    };
    await assert.rejects(call(getAdminStats, ADMIN, { refresh: true }), (err: Error & { code?: string }) => {
      assert.equal(err.message, "Failed to get admin stats: count refused");
      assert.equal(err.code, undefined);
      return true;
    });
    // Both webhook counts and the check count beside them were started, nothing was cached.
    assert.deepEqual(log, ADMIN_STATS_READS.slice(0, -1));
    assert.deepEqual(writes, []);
  }
});

test("getAdminStats: a webhook count of undefined reads as 0", async () => {
  countFor = (query) => (query.startsWith("webhooks") ? (undefined as unknown as number) : 0);
  const res = await call(getAdminStats, ADMIN, { refresh: true });
  assert.equal(res.data.totalWebhooks, 0);
  assert.equal(res.data.enabledWebhooks, 0);
});

test("getAdminStats: admin gate first, no counts for anyone else", async () => {
  db.put("users", "u1", { admin: false, updatedAt: NOW });
  await rejectsWith(call(getAdminStats, "u1", { refresh: true }), "permission-denied", "Admin access required");
  assert.deepEqual(log, ["users/u1 get"]);
});

// ── recomputeAllTiers ───────────────────────────────────────────────────────

const NANO = [item("nanov2", "active")];

/** What one user costs when the tier is in sync: the user, the checks for the backfill, the user again for a restore. */
const userReads = (id: string, written: boolean) => [
  `users/${id} get`,
  ...(written ? [`users/${id} set`] : []),
  `checks where userId == "${id}" get`,
  `users/${id} get`,
];

test("recomputeAllTiers: writes exactly tier, plan key, source and a zeroed stamp, with merge, only where they differ", async () => {
  clerk.items = NANO;
  clerk.userList = ["u_new", "u_same", "u_stale"];
  db.put("users", "u_same", { tier: "nano", subscribedPlanKey: "nanov2", tierUpdatedAt: 55, email: "same@example.com" });
  db.put("users", "u_stale", { tier: "free", subscribedPlanKey: null, tierUpdatedAt: 55, email: "stale@example.com", admin: false });

  const res = await call(recomputeAllTiers, ADMIN, {});

  assert.deepEqual(log, [
    `users/${ADMIN} get`,
    ...userReads("u_new", true),
    ...userReads("u_same", false),
    ...userReads("u_stale", true),
  ]);
  const payload = { tier: "nano", subscribedPlanKey: "nanov2", tierSource: "clerk", tierUpdatedAt: 0 };
  assert.deepEqual(writes, [
    { path: "users/u_new", method: "set", data: payload, options: { merge: true } },
    { path: "users/u_stale", method: "set", data: payload, options: { merge: true } },
  ]);
  // Merge: a missing user is created, other fields of an existing one stay.
  assert.deepEqual(db.peek("users", "u_new"), payload);
  assert.deepEqual(db.peek("users", "u_stale"), { ...payload, email: "stale@example.com", admin: false });
  assert.deepEqual(db.peek("users", "u_same"), { tier: "nano", subscribedPlanKey: "nanov2", tierUpdatedAt: 55, email: "same@example.com" });
  assert.deepEqual(res, {
    success: true,
    done: true,
    nextOffset: 3,
    stats: { total: 3, recomputed: 2, unchanged: 1, checksBackfilled: 0, errors: 0, dryRun: false, startOffset: 0, batchSize: 200 },
    errors: [],
  });
});

test("recomputeAllTiers: a free user is stored with a null plan key; a running trial is stored as Nano from the trial", async () => {
  clerk.userList = ["u_free", "u_trial"];
  db.put("users", "u_free", { tier: "nano", subscribedPlanKey: "nanov2" });
  const trial = { reverseTrialStartedAt: NOW - DAY, reverseTrialEndsAt: NOW + DAY };
  db.put("users", "u_trial", { tier: "free", ...trial });

  const res = await call(recomputeAllTiers, ADMIN, {});

  const [free, lifted] = writes.filter((w) => w.path === "users/u_free" || w.path === "users/u_trial");
  assert.equal(free.path, "users/u_free");
  assert.equal(free.method, "set");
  assert.deepEqual(free.options, { merge: true });
  assert.equal(free.data.tier, "free");
  assert.equal(free.data.tierSource, "clerk");
  assert.equal(free.data.tierUpdatedAt, 0);
  assert.deepEqual(Object.keys(free.data), ["tier", "subscribedPlanKey", "tierSource", "tierUpdatedAt"]);
  assert.equal(lifted.path, "users/u_trial");
  assert.deepEqual(lifted.options, { merge: true });
  assert.deepEqual({ ...lifted.data, subscribedPlanKey: null }, { tier: "nano", subscribedPlanKey: null, tierSource: "reverse_trial", tierUpdatedAt: 0 });
  assert.equal(lifted.data.subscribedPlanKey, free.data.subscribedPlanKey);
  assert.equal(res.stats.recomputed, 2);
  assert.equal(res.stats.errors, 0);
});

test("recomputeAllTiers: a dry run reads each user once and writes nothing", async () => {
  clerk.items = NANO;
  clerk.userList = ["u_new", "u_same"];
  db.put("users", "u_same", { tier: "nano", subscribedPlanKey: "nanov2" });
  const res = await call(recomputeAllTiers, ADMIN, { dryRun: true });
  assert.deepEqual(log, [`users/${ADMIN} get`, "users/u_new get", "users/u_same get"]);
  assert.deepEqual(writes, []);
  assert.deepEqual([res.stats.recomputed, res.stats.unchanged, res.stats.dryRun], [1, 1, true]);
});

test("recomputeAllTiers: a user Clerk cannot answer for is skipped: no read of the user, no write", async () => {
  clerk.userList = ["u1"];
  clerk.billing = "not_found";
  clerk.users = "not_found";
  const res = await call(recomputeAllTiers, ADMIN, {});
  assert.deepEqual(log, [`users/${ADMIN} get`]);
  assert.deepEqual(writes, []);
  assert.equal(res.stats.errors, 1);
  assert.equal(res.errors[0].userId, "u1");
});

test("recomputeAllTiers: only a stored admin gets in, with one read", async () => {
  clerk.userList = ["u1"];
  await rejectsWith(call(recomputeAllTiers, null, {}), "unauthenticated", "Authentication required");
  assert.deepEqual(log, []);

  // No user document.
  await rejectsWith(call(recomputeAllTiers, "ghost", {}), "permission-denied", "Admin access required");
  // A document without the flag, and one where it is not exactly true.
  db.put("users", "u1", { tier: "pro" });
  await rejectsWith(call(recomputeAllTiers, "u1", {}), "permission-denied", "Admin access required");
  db.put("users", "u2", { admin: "true" });
  await rejectsWith(call(recomputeAllTiers, "u2", {}), "permission-denied", "Admin access required");
  assert.deepEqual(log, ["users/ghost get", "users/u1 get", "users/u2 get"]);
  assert.deepEqual(writes, []);
  assert.equal(clerk.calls, 0);
});
