// getAccountReport from the call to the answer: who gets in, whose plan counts,
// how often BigQuery is asked and what is cached. BigQuery, Firestore and Clerk
// are stand-ins in this process.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { BigQuery } from "@google-cloud/bigquery";
import { installFakeClerk, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const logger = require("firebase-functions/logger") as Record<"warn" | "error", (...args: unknown[]) => void>;
const { getAccountReport } = require("../account-report") as typeof import("../account-report");
const { resetReportMemoryForTests } = require("../account-report-repo") as typeof import("../account-report-repo");
const { deleteAllUserData } = require("../users") as typeof import("../users");
/* eslint-enable @typescript-eslint/no-require-imports */
import type { AccountReport, AccountReportResponse } from "../account-report-types";

type Doc = Record<string, unknown>;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;
const ROLLUP = "system_settings/sla_rollup";

const store = new Map<string, Doc>();
let writes: string[] = [];
let failWrites = false;
let hangWrites = false;
let failReads: string | null = null;

const snapshot = (path: string) => {
  const doc = store.get(path);
  return { id: path.split("/").pop()!, exists: !!doc, data: () => doc, ref: docRef(path) };
};
const docRef = (path: string) => ({
  path,
  get: async () => {
    if (failReads && path.startsWith(failReads)) throw new Error("no read");
    return snapshot(path);
  },
  collection: (sub: string) => collection(`${path}/${sub}`),
});
type Filter = [unknown, string, unknown];
const query = (name: string, filters: Filter[]): Doc => ({
  where: (...filter: Filter) => query(name, [...filters, filter]),
  get: async () => {
    const docs = [...store.keys()]
      .filter((path) => path.slice(0, path.lastIndexOf("/")) === name)
      .filter((path) => filters.every(([field, op, value]) => {
        const v = typeof field === "string" ? store.get(path)![field] : path.slice(name.length + 1);
        return op === "==" ? v === value : op === ">=" ? String(v) >= String(value) : String(v) <= String(value);
      }))
      .map(snapshot);
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});
const collection = (name: string) => ({ doc: (id: string) => docRef(`${name}/${id}`), ...query(name, []) });

Object.assign(firestore, {
  doc: docRef,
  collection,
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    if (hangWrites) return new Promise(() => undefined);
    return fn({
      get: (ref: { get: () => unknown }) => ref.get(),
      set: (ref: { path: string }, doc: Doc) => {
        if (failWrites) throw new Error("no write");
        writes.push(ref.path);
        store.set(ref.path, doc);
      },
    });
  },
  batch: () => {
    const paths: string[] = [];
    return { delete: (ref: { path: string }) => paths.push(ref.path), commit: async () => paths.forEach((p) => store.delete(p)) };
  },
});

let queries: Array<{ query: string; jobTimeoutMs: number; maximumBytesBilled: string; params: Record<string, { value: string }> & { userId: string } }> = [];
let rows: Doc[] = [];
let failQuery: Error | null = null;
/** Fails only the query that joins the facts. */
let failFacts: Error | null = null;
let gate: Promise<void> | null = null;
BigQuery.prototype.query = (async (q: (typeof queries)[number]) => {
  queries.push(q);
  await gate;
  if (failQuery) throw failQuery;
  if (failFacts && q.query.includes("check_report_daily")) throw failFacts;
  return [rows];
}) as unknown as typeof BigQuery.prototype.query;

/** What reaches the log, as it is written there. */
const logged: string[] = [];
for (const level of ["warn", "error"] as const) {
  logger[level] = (...args: unknown[]) => { logged.push(JSON.stringify(args)); };
}

let person = 0;
let owner = "";
const put = (path: string, doc: Doc) => store.set(path, doc);
const account = (tier: string) => {
  const uid = `user_${++person}`;
  put(`users/${uid}`, { tier, tierUpdatedAt: Date.now() });
  return uid;
};
const setFacts = (ms: number) => put("system_settings/report_rollup", { factsThrough: ms, ranAt: ms, completeThrough: "2020-01-01" });
const setThrough = (ms: number) => put(ROLLUP, { dataThrough: ms, ranAt: ms, completeThrough: "2020-01-01" });

beforeEach(() => {
  store.clear();
  writes = [];
  queries = [];
  rows = [];
  failWrites = hangWrites = false;
  failQuery = failFacts = null;
  logged.length = 0;
  failReads = null;
  gate = null;
  resetClerk();
  resetReportMemoryForTests();
  setThrough(Date.now() - 2 * HOUR);
  owner = account("pro");
});

const call = async (uid: string | null, data: Doc = {}): Promise<AccountReport> => {
  const run = (getAccountReport as unknown as { run: (r: unknown) => Promise<AccountReportResponse> }).run;
  const result = await run({ auth: uid ? { uid } : undefined, data: { history: "short", timeZone: "UTC", ...data } });
  assert.equal(result.success, true);
  return result.data;
};
const code = (expected: string) => (error: Error & { code?: string }) => {
  assert.equal(error.code, expected, error.message);
  return true;
};
/** A check with rows on every day of the last `days`, and one outage. */
const row = (id: string, days: number, down: [number, number]): Doc => ({
  website_id: id,
  first_day: dayStart(Date.now()) / DAY - days + 1,
  last_day: dayStart(Date.now()) / DAY,
  days_with_rows: [],
  partial_days: [],
  segments: [{ state: "down", start_ms: down[0], end_ms: down[1] }],
});

// ── Access ──────────────────────────────────────────────────────────────────

test("signed out is refused", async () => {
  await assert.rejects(call(null), code("unauthenticated"));
});

test("an outsider and a guest of a shared folder are refused before anything is read", async () => {
  const outsider = account("pro");
  const guest = account("free");
  put(`teamFolderMembers/${owner}_${guest}`, { ownerUid: owner, memberUid: guest, folders: ["/a"] });
  await assert.rejects(call(outsider, { accountId: owner }), code("permission-denied"));
  await assert.rejects(call(guest, { accountId: owner }), code("permission-denied"));
  assert.equal(queries.length, 0);
  // In their own account they get their own.
  await call(guest);
  assert.equal(queries[0].params.userId, guest);
});

test("editor and viewer get the owner's checks and the owner's plan", async () => {
  for (const role of ["editor", "viewer"]) {
    const member = account("free");
    put(`teamMembers/${owner}_${member}`, { ownerUid: owner, memberUid: member, role });
    const r = await call(member, { accountId: owner, history: "long" });
    assert.deepEqual([r.planDays, r.days.length, r.limitedByPlan], [1095, 181, false]);
  }
  assert.deepEqual(queries.map((q) => q.params.userId), [owner]);
});

test("a member loses access when the owner leaves Pro, also to a cached answer", async () => {
  const member = account("pro");
  put(`teamMembers/${owner}_${member}`, { ownerUid: owner, memberUid: member, role: "viewer" });
  await call(member, { accountId: owner });
  put(`users/${owner}`, { tier: "nano", tierUpdatedAt: Date.now() });
  await assert.rejects(call(member, { accountId: owner }), code("permission-denied"));
});

// ── Plan ────────────────────────────────────────────────────────────────────

test("Free asks BigQuery for no day before the plan, however long the range", async () => {
  const free = account("free");
  const r = await call(free, { history: "long" });
  const floor = dayStart(Date.now() - 60 * DAY);
  // One day of slack is read for other time zones, and not shown.
  assert.equal(Date.parse(queries[0].params.firstDay.value), floor - DAY);
  assert.equal(r.historyStartMs, floor);
  assert.deepEqual([r.planDays, r.limitedByPlan], [60, true]);
  // A custom range from before the plan is not read at all.
  const old = await call(free, { endDay: new Date(Date.now() - 200 * DAY).toISOString().slice(0, 10) });
  assert.deepEqual([old.days, old.checks, queries.length], [[], {}, 1]);
});

test("a downgrade counts at once, on a cached answer from memory and from Firestore", async () => {
  const through = Date.now() - 2 * HOUR;
  rows = [row("c1", 181, [through - 100 * DAY, through - 100 * DAY + HOUR])];
  const before = await call(owner, { history: "long" });
  assert.ok(before.checks.c1.spans.some(([s]) => s === "d"));
  put(`users/${owner}`, { tier: "free", tierUpdatedAt: Date.now() });
  for (const freshInstance of [false, true]) {
    if (freshInstance) resetReportMemoryForTests();
    const after = await call(owner, { history: "long" });
    assert.ok(after.historyStartMs >= dayStart(Date.now() - 60 * DAY));
    assert.deepEqual([after.checks.c1.spans.filter(([s]) => s === "d"), after.planDays, after.limitedByPlan], [[], 60, true]);
  }
  assert.equal(queries.length, 1);
});

test("an upgrade reads again instead of serving the short answer", async () => {
  const uid = account("free");
  await call(uid, { history: "long" });
  put(`users/${uid}`, { tier: "pro", tierUpdatedAt: Date.now() });
  assert.equal((await call(uid, { history: "long" })).days.length, 181);
  assert.equal(queries.length, 2);
});

// ── Cache ───────────────────────────────────────────────────────────────────

test("the second call runs no query, in this instance or the next; a new rollup runs one", async () => {
  const through = Date.now() - 2 * HOUR;
  rows = [row("c1", 62, [through - 3 * HOUR, through - 2 * HOUR])];
  const first = await call(owner);
  assert.deepEqual(await call(owner), first);
  resetReportMemoryForTests();
  assert.deepEqual(await call(owner), first);
  assert.equal(queries.length, 1);

  setThrough(through + HOUR);
  assert.equal((await call(owner)).dataThroughMs, through + HOUR);
  assert.equal(queries.length, 2);
  // Overwritten in place.
  assert.deepEqual([...new Set(writes)], [`stats_cache/${owner}_report_short`]);
});

test("the hourly run's countedThrough is used when it is ahead, and dataThrough when it is missing or behind", async () => {
  const through = Date.now() - 5 * HOUR;
  setThrough(through);
  assert.equal((await call(owner)).dataThroughMs, through);
  // The open outage goes on to where the hourly run got.
  rows = [row("c1", 62, [through - HOUR, through + 3 * HOUR])];
  put(ROLLUP, { ...store.get(ROLLUP), countedThrough: through + 3 * HOUR });
  assert.equal((await call(owner)).dataThroughMs, through + 3 * HOUR);
  assert.equal(queries.length, 2);
  await call(owner);
  assert.equal(queries.length, 2);
  // The next big run passes the last hourly one.
  put(ROLLUP, { dataThrough: through + 4 * HOUR, countedThrough: through + 3 * HOUR });
  assert.equal((await call(owner)).dataThroughMs, through + 4 * HOUR);
});

test("both cuts moved in one go cost one query", async () => {
  const through = Date.now() - 5 * HOUR;
  setThrough(through);
  setFacts(through);
  await call(owner);
  put(ROLLUP, { ...store.get(ROLLUP), countedThrough: through + HOUR });
  setFacts(through + HOUR);
  await call(owner);
  await call(owner);
  assert.equal(queries.length, 2);
});

test("colleagues in two zones share one query and each get their own days", async () => {
  const through = Date.now() - 2 * HOUR;
  const down: [number, number] = [through - 30 * HOUR, through - 29 * HOUR];
  rows = [row("c1", 64, down)];
  const a = await call(owner, { timeZone: "Pacific/Kiritimati" });
  const b = await call(owner, { timeZone: "America/New_York" });
  assert.equal(queries.length, 1);
  assert.notEqual(a.historyStartMs, b.historyStartMs);
  for (const r of [a, b]) {
    assert.equal(r.days.length, 62);
    assert.deepEqual(r.checks.c1.spans.filter(([s]) => s === "d").map(([, s, e]) => [s + r.historyStartMs, e + r.historyStartMs]), [down]);
  }
});

test("calls at the same time share one query, and also its failure", async () => {
  let open = () => {};
  gate = new Promise((resolve) => { open = resolve; });
  const all = Promise.all([call(owner), call(owner), call(owner, { timeZone: "Asia/Tokyo" })]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  open();
  await all;
  assert.equal(queries.length, 1);

  // A new rollup, and this time BigQuery fails.
  setThrough(Date.now() - HOUR);
  failQuery = new Error("BigQuery is down");
  const results = await Promise.allSettled([call(owner), call(owner)]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(queries.length, 2);
});

test("a failed query is an error and is not cached", async () => {
  failQuery = new Error("BigQuery is down");
  await assert.rejects(call(owner), code("unavailable"));
  assert.deepEqual(writes, []);
  failQuery = null;
  await call(owner);
  assert.equal(queries.length, 2);
});

test("without a rollup state, or when it cannot be read, there is no answer", async () => {
  store.delete(ROLLUP);
  await assert.rejects(call(owner), code("unavailable"));
  failReads = ROLLUP;
  await assert.rejects(call(owner), code("unavailable"));
  assert.equal(queries.length, 0);
});

test("a custom range and an unsure plan stay in memory", async () => {
  const endDay = new Date(Date.now() - 100 * DAY).toISOString().slice(0, 10);
  const r = await call(owner, { endDay });
  assert.equal(r.days.at(-1), endDay);
  await call(owner, { endDay });
  assert.equal(queries.length, 1);

  failReads = `users/${owner}`;
  assert.equal((await call(owner, { history: "long" })).planDays, 1095);
  assert.deepEqual(writes, []);
  // The sure answer is read and stored on its own.
  failReads = null;
  await call(owner, { history: "long" });
  assert.deepEqual(writes, [`stats_cache/${owner}_report_long`]);
});

test("a failed write and an unreadable document only cost a query", async () => {
  failWrites = true;
  await call(owner);
  resetReportMemoryForTests();
  failWrites = false;
  await call(owner);
  assert.equal(queries.length, 2);

  const path = `stats_cache/${owner}_report_short`;
  for (const damage of [{ openGz: Buffer.from("not gzip") }, { version: 0 }]) {
    put(path, { ...store.get(path)!, ...damage });
    resetReportMemoryForTests();
    await call(owner);
  }
  assert.equal(queries.length, 4);

  failReads = path;
  resetReportMemoryForTests();
  await call(owner);
  assert.equal(queries.length, 5);
});

test("a write that hangs holds the answer up for seconds, not for the whole call", async () => {
  hangWrites = true;
  const startedAt = Date.now();
  await call(owner);
  assert.ok(Date.now() - startedAt < 5_000);
});

test("an answer over 900 KB is not written, and still served from memory", async () => {
  const through = Date.now() - 2 * HOUR;
  // Random ids do not compress: enough checks to pass the limit.
  rows = Array.from({ length: 24_000 }, () => row(randomBytes(48).toString("base64url"), 62, [through - 2 * HOUR, through - HOUR]));
  await call(owner);
  await call(owner);
  assert.deepEqual([writes, queries.length], [[], 1]);
});

const storedRows = (packed: unknown) => JSON.parse(gunzipSync(packed as Buffer).toString()) as Doc[];

test("the stored document holds ids and spans, no names", async () => {
  const through = Date.now() - 2 * HOUR;
  rows = [row("c1", 70, [through - 2 * HOUR, through - HOUR])];
  await call(owner);
  const doc = store.get(`stats_cache/${owner}_report_short`)!;
  assert.deepEqual(Object.keys(doc).sort(), ["closedEndMs", "closedGz", "dataThroughMs", "endMs", "factsThroughMs", "hasFacts", "openGz", "startMs", "updatedAt", "version"]);
  const stored = [...storedRows(doc.closedGz), ...storedRows(doc.openGz)];
  assert.deepEqual(stored.map((r) => r.id), ["c1"]);
  assert.deepEqual(Object.keys(stored[0]).sort(), ["days", "first", "held", "id", "last", "outages", "partial", "segments", "speed"]);
});

test("deleting the account removes both documents, and an open tab does not bring them back", async () => {
  const other = account("pro");
  await call(other);
  await call(owner);
  await call(owner, { history: "long" });
  const mine = () => [...store.keys()].filter((p) => p.startsWith(`stats_cache/${owner}`));
  assert.equal(mine().length, 2);
  await deleteAllUserData(owner);
  assert.deepEqual(mine(), []);
  assert.ok(store.has(`stats_cache/${other}_report_short`));

  // The plan lookup would bring nothing back either: Clerk no longer knows the user.
  const { clerk } = await import("./fake-clerk.js");
  clerk.users = clerk.billing = "not_found";
  resetReportMemoryForTests();
  await call(owner);
  assert.deepEqual(mine(), []);
});

test("a report stored while the deletion runs is removed too", async () => {
  // The write lands after the deletion looked for cache documents and before the user is gone.
  const realBatch = firestore.batch;
  let first = true;
  firestore.batch = (() => {
    const batch = (realBatch as unknown as () => { delete: unknown; commit: () => Promise<void> })();
    if (!first) return batch;
    first = false;
    return { ...batch, commit: async () => { await call(owner); put(`stats_cache/${owner}_report_metrics`, {}); await batch.commit(); } };
  }) as unknown as typeof firestore.batch;
  try {
    await deleteAllUserData(owner);
  } finally {
    firestore.batch = realBatch;
  }
  assert.deepEqual(writes, [`stats_cache/${owner}_report_short`]);
  assert.deepEqual([...store.keys()].filter((p) => p.includes(owner)), []);
});

// ── Closed days ─────────────────────────────────────────────────────────────

/** Answers like BigQuery: only the days asked for, and the closed ones apart from the open ones. */
const answerByDay = (days: Record<string, Doc>) => {
  const inner = BigQuery.prototype.query;
  BigQuery.prototype.query = (async (q: (typeof queries)[number]) => {
    await inner.call(new BigQuery({ projectId: "offline-test" }), q as never);
    const [first, last, open] = [q.params.firstDay, q.params.lastDay, q.params.openDay].map((d) => Date.parse(d.value) / DAY);
    const groups = new Map<boolean, Array<[number, Doc]>>();
    for (const [key, doc] of Object.entries(days)) {
      const d = Date.parse(key) / DAY;
      if (d >= first && d <= last) groups.set(d >= open, [...(groups.get(d >= open) ?? []), [d, doc]]);
    }
    return [[...groups].map(([isOpen, list]) => ({
      website_id: "c1", is_open: isOpen, first_day: Math.min(...list.map(([d]) => d)), last_day: Math.max(...list.map(([d]) => d)),
      days_with_rows: list.map(([d]) => d), partial_days: [], segments: list.flatMap(([, doc]) => (doc.segments as Doc[] | undefined) ?? []),
      ...(q.query.includes("check_report_daily") ? { speed: list.map(([d]) => `${d},${100 + (d % 7)},,`).join(";") } : {}),
    }))];
  }) as unknown as typeof BigQuery.prototype.query;
  return () => { BigQuery.prototype.query = inner; };
};
const daysAsked = (i: number) => [queries[i].params.firstDay.value, queries[i].params.lastDay.value];
const closeThrough = (day: string, throughMs: number) => {
  put(ROLLUP, { dataThrough: throughMs, completeThrough: day });
  put("system_settings/report_rollup", { factsThrough: throughMs, completeThrough: day });
};

test("after the next rollup only the open days are read, and the answer equals a full read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 20, 9) });
  put(`users/${owner}`, { tier: "pro", tierUpdatedAt: Date.now() });
  const down = (a: number, b: number): Doc => ({ state: "down", start_ms: a, end_ms: b });
  const midnight = Date.UTC(2027, 0, 20);
  const days: Record<string, Doc> = {};
  for (let d = midnight - 70 * DAY; d <= midnight; d += DAY) days[new Date(d).toISOString().slice(0, 10)] = {};
  delete days["2026-12-25"];
  // An outage that runs over the seam between closed and open days.
  days["2027-01-19"] = { segments: [down(midnight - HOUR, midnight)] };
  days["2027-01-20"] = { segments: [down(midnight, midnight + HOUR)] };
  const restore = answerByDay(days);
  try {
    closeThrough("2027-01-19", midnight + 8 * HOUR);
    await call(owner);
    assert.deepEqual(daysAsked(0), ["2026-11-19", "2027-01-20"]);

    closeThrough("2027-01-19", midnight + 9 * HOUR);
    for (const freshInstance of [false, true]) {
      if (freshInstance) resetReportMemoryForTests();
      await call(owner);
    }
    assert.equal(queries.length, 2);
    assert.deepEqual(daysAsked(1), ["2027-01-20", "2027-01-20"]);
    const joined = await call(owner, { timeZone: "Europe/Copenhagen" });
    assert.equal(queries.length, 2);

    store.delete(`stats_cache/${owner}_report_short`);
    resetReportMemoryForTests();
    const full = await call(owner, { timeZone: "Europe/Copenhagen" });
    assert.equal(queries.length, 3);
    assert.deepEqual(joined, full);
    const spans = full.checks.c1.spans.filter(([s]) => s === "d").map(([, a, b]) => [a + full.historyStartMs, b + full.historyStartMs]);
    assert.deepEqual(spans, [[midnight - HOUR, midnight + HOUR]]);
  } finally {
    restore();
  }
});

test("a new closed day, a longer plan or facts that came or went read all days again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 20, 9) });
  const midnight = Date.UTC(2027, 0, 20);
  const all = (i: number) => daysAsked(i)[0] < "2026-12-20";
  const free = account("free");
  closeThrough("2027-01-18", midnight + HOUR);
  await call(free, { history: "long" });
  closeThrough("2027-01-18", midnight + 2 * HOUR);
  await call(free, { history: "long" });
  // Both days a rollup still writes.
  assert.deepEqual(daysAsked(1), ["2027-01-19", "2027-01-20"]);

  // One of the two rollups closed the day, the other did not yet.
  put(ROLLUP, { dataThrough: midnight + 2.2 * HOUR, completeThrough: "2027-01-19" });
  await call(free, { history: "long" });
  assert.deepEqual(daysAsked(2), ["2027-01-19", "2027-01-20"]);
  closeThrough("2027-01-19", midnight + 2.5 * HOUR);
  await call(free, { history: "long" });
  assert.ok(all(3));

  put(`users/${free}`, { tier: "pro", tierUpdatedAt: Date.now() });
  closeThrough("2027-01-19", midnight + 3 * HOUR);
  await call(free, { history: "long" });
  assert.ok(all(4));

  store.delete("system_settings/report_rollup");
  put(ROLLUP, { dataThrough: midnight + 4 * HOUR, completeThrough: "2027-01-19" });
  await call(free, { history: "long" });
  assert.ok(all(5));
  assert.equal(queries.length, 6);
});

test("when the facts are refused for the open days, all days are read without them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 20, 9) });
  const midnight = Date.UTC(2027, 0, 20);
  put(`users/${owner}`, { tier: "pro", tierUpdatedAt: Date.now() });
  closeThrough("2027-01-19", midnight + 7 * HOUR);
  await call(owner);
  closeThrough("2027-01-19", midnight + 8 * HOUR);
  failFacts = Object.assign(new Error("Not found"), { errors: [{ reason: "notFound" }] });
  const r = await call(owner);
  assert.ok(!("factsThroughMs" in r));
  assert.equal(queries.length, 3);
  assert.deepEqual([daysAsked(1)[0], daysAsked(2)[0]], ["2027-01-20", "2026-11-19"]);
});

// ── Errors ──────────────────────────────────────────────────────────────────

test("a failure during the access check is a friendly error too", async () => {
  const member = account("free");
  failReads = "teamMembers/";
  await assert.rejects(call(member, { accountId: owner }), (error: Error & { code?: string }) => {
    assert.equal(error.code, "unavailable");
    assert.doesNotMatch(error.message, /no read/);
    return true;
  });
  assert.match(logged.join(), /no read/);
});

test("the log has the text and the stack, never the raw Google error", async () => {
  failQuery = Object.assign(new Error("Quota exceeded"), {
    response: { request: { headers: { Authorization: "Bearer ya29.secret" } } },
    config: { headers: { Authorization: "Bearer ya29.secret" } },
  });
  await assert.rejects(call(owner), code("unavailable"));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /"error":"Quota exceeded"/);
  assert.match(logged[0], /"stack":"Error: Quota exceeded/);
  assert.doesNotMatch(logged[0], /ya29|Bearer/);

  failQuery = null;
  failWrites = true;
  await call(owner);
  failReads = "stats_cache/";
  resetReportMemoryForTests();
  await call(owner);
  assert.match(logged.join(), /"error":"no write"/);
  assert.match(logged.join(), /"error":"no read"/);
});

// ── Facts ───────────────────────────────────────────────────────────────────

const withFacts = (r: Doc, startMs: number): Doc => ({
  ...r,
  outages: [{
    start_ms: startMs, first_failure_ms: startMs - 60_000, error: "connect ECONNREFUSED 203.0.113.7:443", status_code: 0, region: "vps-eu-1",
    peer_region: "vps-us-1", peer_status: "offline", peer_checked_ms: startMs - 2000, alert_sent: true, ips: ["203.0.113.7"], org: "Example", cdn: null,
  }],
  held: [startMs - 5 * HOUR],
  speed: `${dayStart(startMs) / DAY},210,400,63`,
});

test("without the job's state the query does not touch its table, and the answer has no facts", async () => {
  const through = Date.now() - 2 * HOUR;
  rows = [row("c1", 70, [through - 2 * HOUR, through - HOUR])];
  const r = await call(owner);
  assert.ok(!queries[0].query.includes("check_report_daily"));
  assert.ok(!("factsThroughMs" in r));
  assert.deepEqual(Object.keys(r.checks.c1), ["spans"]);

  // The same when the state cannot be read, and this read is the R1 answer from the cache.
  failReads = "system_settings/report_rollup";
  assert.deepEqual(await call(owner), r);
  assert.equal(queries.length, 1);
  assert.match(logged.join(), /no facts, their state cannot be read/);
});

test("with the job's state one query brings both, and the cache keeps them", async () => {
  const through = Date.now() - 2 * HOUR;
  const startMs = through - 3 * HOUR;
  setFacts(through + 900_000);
  rows = [withFacts(row("c1", 70, [startMs, through - HOUR]), startMs)];
  const r = await call(owner);
  assert.equal(queries.length, 1);
  assert.equal(r.factsThroughMs, through + 900_000);
  assert.equal(r.checks.c1.outages![0].cause, "refused");
  assert.equal(r.checks.c1.outages![0].start + r.historyStartMs, startMs);
  assert.equal(r.checks.c1.held![0] + r.historyStartMs, startMs - 5 * HOUR);
  assert.doesNotMatch(JSON.stringify(r), /ECONNREFUSED/);
  const { closedGz, openGz } = store.get(`stats_cache/${owner}_report_short`)!;
  const stored = JSON.stringify([...storedRows(closedGz), ...storedRows(openGz)]);
  assert.match(stored, /refused/);
  assert.doesNotMatch(stored, /ECONNREFUSED/);

  resetReportMemoryForTests();
  assert.deepEqual(await call(owner), r);
  assert.equal(queries.length, 1);
  // The facts moved on: read again.
  setFacts(through + 7 * HOUR);
  await call(owner);
  assert.equal(queries.length, 2);
});

test("a missing table gives exactly the answer without facts, from the cache too", async () => {
  const through = Date.now() - 2 * HOUR;
  rows = [row("c1", 70, [through - 2 * HOUR, through - HOUR])];
  const plain = await call(owner);
  setFacts(through);
  failFacts = Object.assign(new Error("Not found: Table check_report_daily"), { errors: [{ reason: "notFound" }] });
  assert.deepEqual(await call(owner), plain);
  assert.equal(queries.length, 3);
  resetReportMemoryForTests();
  assert.deepEqual(await call(owner), plain);
  assert.equal(queries.length, 3);
});

test("when BigQuery itself fails, the query without facts is not tried", async () => {
  setFacts(Date.now() - HOUR);
  failFacts = Object.assign(new Error("Backend error"), { errors: [{ reason: "backendError" }] });
  await assert.rejects(call(owner), code("unavailable"));
  assert.equal(queries.length, 1);
});

// ── Input and limits ────────────────────────────────────────────────────────

test("bad input is refused, an unknown time zone becomes UTC", async () => {
  const tomorrow = new Date(Date.now() + DAY).toISOString().slice(0, 10);
  for (const bad of [{ history: "all" }, { history: undefined }, { history: "toString" }, { endDay: "2026-02-30" }, { endDay: tomorrow }, { endDay: 5 }]) {
    await assert.rejects(call(owner, bad), code("invalid-argument"), JSON.stringify(bad));
  }
  assert.equal(queries.length, 0);
  assert.equal((await call(owner, { timeZone: "Mars/Base" })).timeZone, "UTC");
  assert.equal((await call(owner, { timeZone: undefined })).timeZone, "UTC");
});

test("20 calls a minute per person, not per account", async () => {
  const member = account("free");
  put(`teamMembers/${owner}_${member}`, { ownerUid: owner, memberUid: member, role: "viewer" });
  for (let i = 0; i < 20; i++) await call(owner);
  await assert.rejects(call(owner), code("resource-exhausted"));
  await call(member, { accountId: owner });
});

/** Asks for `count` custom ranges that were not asked for before, each by a new member of the team. */
const customRanges = async (from: number, count: number) => {
  for (let i = from; i < from + count; i++) {
    const member = account("free");
    put(`teamMembers/${owner}_${member}`, { ownerUid: owner, memberUid: member, role: "viewer" });
    await call(member, { accountId: owner, endDay: new Date(Date.now() - (i + 3) * DAY).toISOString().slice(0, 10) });
  }
};

test("queries have a minute, hour and day limit per account, shared by the team; cached answers keep working", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 1, 9) });
  setThrough(Date.now() - HOUR);
  const refused = async (pattern: RegExp, hasRetry: boolean) => {
    const before = queries.length;
    await assert.rejects(customRanges(900, 1), (error: Error & { code?: string; details?: { retryAfterSeconds?: number } }) => {
      assert.equal(error.code, "resource-exhausted");
      assert.match(error.message, pattern);
      assert.equal(typeof error.details?.retryAfterSeconds === "number", hasRetry);
      return true;
    });
    // The page's own answer is cached, in memory and in Firestore.
    await call(owner);
    resetReportMemoryForTests();
    await call(owner);
    assert.equal(queries.length, before);
  };

  await call(owner);
  await customRanges(0, 29);
  assert.equal(queries.length, 30);
  await refused(/Try again in \d+s/, true);

  // Three more full minutes reach the hour's 120.
  for (let minute = 1; minute <= 3; minute++) {
    t.mock.timers.tick(61_000);
    await customRanges(minute * 30, 30);
  }
  assert.equal(queries.length, 120);
  t.mock.timers.tick(61_000);
  await refused(/too many reports\. Try again in 5\d minutes/, false);

  // 80 more in the next hour reach the day's 200.
  t.mock.timers.tick(HOUR);
  for (let minute = 0; minute < 3; minute++) {
    await customRanges(200 + minute * 30, minute === 2 ? 20 : 30);
    t.mock.timers.tick(61_000);
  }
  assert.equal(queries.length, 200);
  await refused(/too many reports\. Try again in 23 hours/, false);

  // Another account is not affected.
  await call(account("pro"));
  assert.equal(queries.length, 201);
});

test("the query stops itself before the call gives up, and may bill at most 500 MB", async () => {
  await call(owner);
  assert.deepEqual([queries[0].jobTimeoutMs, queries[0].maximumBytesBilled], [45_000, String(500 * 1024 * 1024)]);
});

test("the query is bounded by account and by both days", async () => {
  const through = Date.now() - 2 * HOUR;
  await call(owner);
  const { query: sql, params } = queries[0];
  for (const bound of ["user_id = @userId", "day >= @firstDay", "day <= @lastDay"]) assert.ok(sql.includes(bound));
  assert.equal(params.lastDay.value, new Date(through - 1).toISOString().slice(0, 10));
  const days = (Date.parse(params.lastDay.value) - Date.parse(params.firstDay.value)) / DAY + 1;
  assert.ok(days >= 63 && days <= 64, String(days));
});
