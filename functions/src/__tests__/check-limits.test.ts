import test from "node:test";
import assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";

import {
  createChecksBulk,
  createChecksWithinLimits,
  deleteCheckAndCount,
  deleteChecksAndCount,
  enableCheckWithinLimits,
  enableChecksWithinLimits,
  hashCanonicalUrl,
  getCanonicalUrlKey,
  initializeUserCheckStats,
  type NewCheck,
  type UserCheckStats,
} from "../check-helpers";
import {
  accountMaxChecks,
  accountMinIntervalMinutes,
  bulkAddLimits,
  decideEnable,
  isCompleteStats,
  refuseAdd,
  singleAddLimits,
} from "../check-limits-policy";

const NOW = Date.UTC(2026, 11, 22, 12, 30, 30);
const UID = "u1";

// ── Just enough Firestore: optimistic transactions that rerun on a conflict ──

type Doc = Record<string, unknown>;
const tick = () => new Promise((resolve) => setImmediate(resolve));

const isMap = (v: unknown): v is Doc =>
  !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

// FieldValue sentinels compare by type name: increment carries an operand.
const applyMerge = (target: Doc, patch: Doc): Doc => {
  const out = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    const sentinel = value && typeof value === "object" ? value.constructor.name : "";
    if (sentinel === "DeleteTransform") delete out[key];
    else if (sentinel === "NumericIncrementTransform") {
      out[key] = Number(out[key] ?? 0) + Number((value as { operand: number }).operand);
    } else if (isMap(value)) out[key] = applyMerge(isMap(out[key]) ? (out[key] as Doc) : {}, value);
    else out[key] = value;
  }
  return out;
};

class FakeFirestore {
  docs = new Map<string, Doc>();
  versions = new Map<string, number>();
  nextId = 0;
  /** Set to make a commit fail the way Firestore refuses a bad document. */
  rejects: (data: Doc) => boolean = () => false;
  /** Commits that go through but whose reply is lost. */
  lostReplies = 0;
  commits = 0;
  /** select() field lists, in order. */
  selects: string[][] = [];

  put(path: string, data: Doc | null) {
    if (data) this.docs.set(path, data);
    else this.docs.delete(path);
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  collection(name: string) {
    const filters: Array<[string, unknown]> = [];
    const matches = () => [...this.docs].filter(([path, data]) =>
      path.startsWith(`${name}/`) && filters.every(([field, value]) => data[field] === value));
    const query = {
      where: (field: string, _op: string, value: unknown) => { filters.push([field, value]); return query; },
      select: (...fields: string[]) => { this.selects.push(fields); return query; },
      get: async () => {
        await tick();
        const docs = matches().map(([path, data]) => ({ id: path.split("/")[1], data: () => data }));
        return { docs, size: docs.length };
      },
      count: () => ({
        get: async () => { await tick(); const count = matches().length; return { data: () => ({ count }) }; },
      }),
      doc: (id = `auto${++this.nextId}`) => ({ id, path: `${name}/${id}` }),
    };
    return query;
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const read = new Map<string, number>();
      const writes: Array<[string, (old: Doc | undefined) => Doc | null]> = [];
      const tx = {
        getAll: (...refs: Array<{ id: string; path: string }>) => Promise.all(refs.map((ref) => tx.get(ref))),
        get: async (ref: { id: string; path: string }) => {
          await tick();
          read.set(ref.path, this.versions.get(ref.path) ?? 0);
          const data = this.docs.get(ref.path);
          return { exists: !!data, id: ref.id, ref, data: () => data };
        },
        set: (ref: { path: string }, data: Doc, opts?: { merge?: boolean }) =>
          writes.push([ref.path, (old) => applyMerge(opts?.merge ? old ?? {} : {}, data)]),
        update: (ref: { path: string }, data: Doc) => writes.push([ref.path, (old) => ({ ...old, ...data })]),
        delete: (ref: { path: string }) => writes.push([ref.path, () => null]),
      };
      const result = await fn(tx);
      await tick();
      if ([...read].some(([path, version]) => (this.versions.get(path) ?? 0) !== version)) continue;
      const next = writes.map(([path, write]) => [path, write(this.docs.get(path))] as const);
      if (next.some(([, data]) => data && this.rejects(data))) {
        throw Object.assign(new Error("3 INVALID_ARGUMENT: bad document"), { code: 3 });
      }
      next.forEach(([path, data]) => this.put(path, data));
      this.commits++;
      if (this.lostReplies > 0) {
        this.lostReplies--;
        throw Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
      }
      return result;
    }
    throw new Error("too much contention");
  }

  get db() { return this as unknown as Firestore; }
  stats() { return this.docs.get(`user_check_stats/${UID}`) as unknown as UserCheckStats; }
  checkCount() { return [...this.docs.keys()].filter((p) => p.startsWith("checks/")).length; }
}

const stats = (overrides: Partial<UserCheckStats> = {}): UserCheckStats => ({
  checkCount: 0,
  maxOrderIndex: 0,
  lastCheckAddedAt: 0,
  checksAddedLastMinute: 0,
  checksAddedLastHour: 0,
  checksAddedLastDay: 0,
  lastMinuteWindowStart: Math.floor(NOW / 60_000) * 60_000,
  lastHourWindowStart: Math.floor(NOW / 3_600_000) * 3_600_000,
  lastDayWindowStart: Math.floor(NOW / 86_400_000) * 86_400_000,
  urlHashes: {},
  ...overrides,
});

const seeded = (overrides: Partial<UserCheckStats> = {}) => {
  const fake = new FakeFirestore();
  fake.put(`user_check_stats/${UID}`, stats(overrides) as unknown as Doc);
  return fake;
};

const newCheck = (fake: FakeFirestore, url: string, extra: Doc = {}): NewCheck => ({
  ref: fake.db.collection("checks").doc(),
  urlHash: hashCanonicalUrl(getCanonicalUrlKey(url)),
  data: { url, userId: UID, disabled: false, createdAt: NOW, ...extra },
});

const batchOf = (fake: FakeFirestore, prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => newCheck(fake, `https://${prefix}${i}.example.com`));

const addChecks = (fake: FakeFirestore, enabled: number, disabled: number, extra: Doc = {}) => {
  for (let i = 0; i < enabled + disabled; i++) {
    fake.put(`checks/c${i}`, {
      userId: UID, url: `https://c${i}.example.com`, disabled: i >= enabled, checkFrequency: 5, status: "online", ...extra,
    });
  }
};

// ── Enabling ────────────────────────────────────────────────────────────────

const LIMITS = { maxChecks: 3, minIntervalMinutes: 5 };

test("enable: refused at the cap, and nothing is written", async () => {
  const fake = seeded();
  addChecks(fake, 3, 1);
  const before = { ...fake.docs.get("checks/c3") };
  assert.deepEqual(await enableCheckWithinLimits(UID, "c3", LIMITS, NOW, fake.db), { status: "refused", enabledCount: 3 });
  assert.deepEqual(fake.docs.get("checks/c3"), before);
});

test("enable: allowed below the cap, and the check starts clean", async () => {
  const fake = seeded();
  addChecks(fake, 2, 1);
  const result = await enableCheckWithinLimits(UID, "c2", LIMITS, NOW, fake.db);
  assert.deepEqual(result, { status: "enabled", raisedInterval: null });
  const check = fake.docs.get("checks/c2")!;
  assert.equal(check.disabled, false);
  assert.equal(check.status, "unknown");
  assert.equal(check.nextCheckAt, NOW);
  assert.equal(check.checkFrequency, 5);
});

test("enable: a check that is enabled already is harmless, even over the cap", async () => {
  const fake = seeded();
  addChecks(fake, 5, 0);
  assert.deepEqual(await enableCheckWithinLimits(UID, "c0", LIMITS, NOW, fake.db), { status: "already_enabled", unprobed: true });
  assert.equal(fake.docs.get("checks/c0")!.status, "online");
});

test("enable: an enabled check counts as unprobed until the runner has probed it", async () => {
  const fake = seeded();
  addChecks(fake, 0, 2);
  // What the enable itself leaves behind is unprobed, for one check and for many.
  await enableChecksWithinLimits(UID, ["c0", "c1"], LIMITS, NOW, fake.db);
  assert.equal(fake.docs.get("checks/c0")!.lastChecked, 0);
  assert.deepEqual(await enableCheckWithinLimits(UID, "c0", LIMITS, NOW, fake.db), { status: "already_enabled", unprobed: true });
  // The runner's first probe ends that.
  fake.docs.get("checks/c0")!.lastChecked = NOW + 1;
  assert.deepEqual(await enableCheckWithinLimits(UID, "c0", LIMITS, NOW, fake.db), { status: "already_enabled", unprobed: false });
  assert.deepEqual(Object.fromEntries(await enableChecksWithinLimits(UID, ["c0", "c1"], LIMITS, NOW, fake.db)), {
    c0: { status: "already_enabled", unprobed: false },
    c1: { status: "already_enabled", unprobed: true },
  });
});

test("enable: an interval below the plan's floor is raised to it", async () => {
  const fake = seeded();
  addChecks(fake, 0, 1, { checkFrequency: 0.25 });
  assert.deepEqual(await enableCheckWithinLimits(UID, "c0", LIMITS, NOW, fake.db), { status: "enabled", raisedInterval: 5 });
  assert.equal(fake.docs.get("checks/c0")!.checkFrequency, 5);
});

test("enable: parallel calls can't pass the cap together", async () => {
  const fake = seeded();
  addChecks(fake, 1, 8);
  const results = await Promise.all(
    [1, 2, 3, 4, 5, 6, 7, 8].map((i) => enableCheckWithinLimits(UID, `c${i}`, LIMITS, NOW, fake.db)),
  );
  assert.equal(results.filter((r) => r.status === "enabled").length, 2);
  assert.equal([...fake.docs.values()].filter((d) => d.disabled === false).length, 3);
});

test("enable: someone else's check is not found", async () => {
  const fake = seeded();
  addChecks(fake, 0, 1, { userId: "other" });
  assert.deepEqual(await enableCheckWithinLimits(UID, "c0", LIMITS, NOW, fake.db), { status: "not_found" });
});

test("enable: an unclaimed agent account gets 5 checks at 15 minutes", async () => {
  const limits = {
    maxChecks: accountMaxChecks(50, true),
    minIntervalMinutes: accountMinIntervalMinutes(5, true),
  };
  assert.deepEqual(limits, { maxChecks: 5, minIntervalMinutes: 15 });
  const fake = seeded();
  addChecks(fake, 4, 2);
  assert.deepEqual(await enableCheckWithinLimits(UID, "c4", limits, NOW, fake.db), { status: "enabled", raisedInterval: 15 });
  assert.equal((await enableCheckWithinLimits(UID, "c5", limits, NOW, fake.db)).status, "refused");
  // Claimed accounts get the plan's own limits.
  assert.equal(accountMaxChecks(50, false), 50);
  assert.equal(accountMinIntervalMinutes(5, false), 5);
});

test("enable: a check without an interval counts as the default one", () => {
  const input = { enabledCount: 0, maxChecks: 1, checkFrequency: undefined, minIntervalMinutes: 0.25 };
  assert.deepEqual(decideEnable(input), { action: "enable", raisedInterval: null });
});

const enabledIds = (fake: FakeFirestore) =>
  [...fake.docs].filter(([path, d]) => path.startsWith("checks/") && d.disabled === false).map(([path]) => path.slice(7));

test("enable: 100 parallel calls share a few transactions", async () => {
  const fake = seeded();
  addChecks(fake, 0, 100);
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    enableCheckWithinLimits(UID, `c${i}`, { ...LIMITS, maxChecks: 100 }, NOW, fake.db)));
  assert.ok(results.every((r) => r.status === "enabled"));
  assert.equal(enabledIds(fake).length, 100);
  assert.ok(fake.commits <= 3, `${fake.commits} transactions`);
});

test("enable: a failed transaction fails its own calls, and the next call works", async () => {
  const fake = seeded();
  addChecks(fake, 0, 2);
  const run = fake.runTransaction.bind(fake);
  let calls = 0;
  fake.runTransaction = (fn) => (++calls <= 5 ? Promise.reject(new Error("10 ABORTED")) : run(fn));
  await assert.rejects(enableCheckWithinLimits(UID, "c0", LIMITS, NOW, fake.db), /ABORTED/);
  assert.equal((await enableCheckWithinLimits(UID, "c1", LIMITS, NOW, fake.db)).status, "enabled");
});

test("bulk enable: exactly as many as fit, in the order given, each with its result", async () => {
  const fake = seeded();
  addChecks(fake, 1, 4);
  fake.put("checks/theirs", { userId: "other", disabled: true });
  const results = await enableChecksWithinLimits(UID, ["c4", "theirs", "c0", "c2", "c1", "gone"], LIMITS, NOW, fake.db);
  assert.deepEqual(Object.fromEntries(results), {
    c4: { status: "enabled", raisedInterval: null },
    theirs: { status: "not_found" },
    c0: { status: "already_enabled", unprobed: true },
    c2: { status: "enabled", raisedInterval: null },
    c1: { status: "refused", enabledCount: 3 },
    gone: { status: "not_found" },
  });
  assert.deepEqual(enabledIds(fake).sort(), ["c0", "c2", "c4"]);
  assert.equal(fake.docs.get("checks/theirs")!.disabled, true);
});

test("bulk enable: a set larger than one transaction stops at the cap", async () => {
  const fake = seeded();
  addChecks(fake, 0, 250);
  const ids = Array.from({ length: 250 }, (_, i) => `c${i}`);
  const results = [...(await enableChecksWithinLimits(UID, ids, { ...LIMITS, maxChecks: 230 }, NOW, fake.db)).values()];
  assert.equal(results.filter((r) => r.status === "enabled").length, 230);
  assert.equal(results.filter((r) => r.status === "refused").length, 20);
  assert.equal(enabledIds(fake).length, 230);
});

test("bulk enable: with single calls beside it the cap still holds", async () => {
  const fake = seeded();
  addChecks(fake, 0, 60);
  const ids = Array.from({ length: 40 }, (_, i) => `c${i}`);
  await Promise.all([
    enableChecksWithinLimits(UID, ids, { ...LIMITS, maxChecks: 45 }, NOW, fake.db),
    ...Array.from({ length: 20 }, (_, i) => enableCheckWithinLimits(UID, `c${40 + i}`, { ...LIMITS, maxChecks: 45 }, NOW, fake.db)),
  ]);
  assert.equal(enabledIds(fake).length, 45);
});

// The single-check path shares one transaction per instance, so the tests above
// pass without any locking. Calls from separate instances share nothing: these
// are separate transactions, and only the write to the stats doc, which each
// of them has read, makes the second one run again and count afresh.
test("enable: separate transactions can't pass the cap together", async () => {
  const fake = seeded();
  addChecks(fake, 1, 8);
  const results = await Promise.all(
    [1, 2, 3, 4, 5, 6, 7, 8].map((i) => enableChecksWithinLimits(UID, [`c${i}`], LIMITS, NOW, fake.db)),
  );
  const statuses = results.map((r) => [...r.values()][0].status);
  assert.equal(statuses.filter((s) => s === "enabled").length, 2);
  assert.equal(statuses.filter((s) => s === "refused").length, 6);
  assert.equal(enabledIds(fake).length, 3);
});

test("enable: a transaction that enables a check always writes the stats doc", async () => {
  const fake = seeded();
  addChecks(fake, 1, 2);
  const version = () => fake.versions.get(`user_check_stats/${UID}`);
  const before = version();
  await enableChecksWithinLimits(UID, ["c0"], LIMITS, NOW, fake.db);
  assert.equal(version(), before, "nothing enabled, nothing written");
  await enableChecksWithinLimits(UID, ["c1"], LIMITS, NOW, fake.db);
  assert.equal(version(), before! + 1);
  assert.equal((fake.stats() as unknown as Doc).lastCheckEnabledAt, NOW);
});

test("bulk enable: when a later part can't be written, the earlier parts are kept and reported", async () => {
  const fake = seeded();
  addChecks(fake, 0, 150);
  const run = fake.runTransaction.bind(fake);
  let calls = 0;
  fake.runTransaction = (fn) => (++calls === 1 ? run(fn) : Promise.reject(new Error("14 UNAVAILABLE")));
  const ids = Array.from({ length: 150 }, (_, i) => `c${i}`);
  const results = [...(await enableChecksWithinLimits(UID, ids, { ...LIMITS, maxChecks: 1000 }, NOW, fake.db)).values()];
  assert.equal(results.filter((r) => r.status === "enabled").length, 100);
  assert.equal(results.filter((r) => r.status === "failed").length, 50);
  assert.equal(enabledIds(fake).length, 100);
});

// ── Adding ──────────────────────────────────────────────────────────────────

test("add: parallel calls stop at the cap", async () => {
  const fake = seeded({ checkCount: 45 });
  const results = await Promise.all(batchOf(fake, "p", 9).map((check) =>
    createChecksWithinLimits(UID, [check], singleAddLimits(50), NOW, fake.db)));
  assert.equal(results.filter((r) => r.status === "created").length, 5);
  assert.ok(results.every((r) => r.status === "created" || (r.status === "refused" && r.reason === "cap")));
  assert.equal(fake.stats().checkCount, 50);
  assert.equal(fake.checkCount(), 5);
});

test("add: parallel calls stop at 10 a minute", async () => {
  const fake = seeded();
  const results = await Promise.all(batchOf(fake, "m", 15).map((check) =>
    createChecksWithinLimits(UID, [check], singleAddLimits(1000), NOW, fake.db)));
  assert.equal(results.filter((r) => r.status === "created").length, 10);
  assert.ok(results.every((r) => r.status === "created" || (r.status === "refused" && r.reason === "minute")));
});

test("add: parallel calls for one URL create one check", async () => {
  const fake = seeded();
  const results = await Promise.all([1, 2, 3].map(() =>
    createChecksWithinLimits(UID, [newCheck(fake, "https://same.example.com")], singleAddLimits(50), NOW, fake.db)));
  assert.equal(results.filter((r) => r.status === "created" && r.duplicateIds.size === 0).length, 1);
  assert.equal(fake.checkCount(), 1);
  assert.equal(fake.stats().checkCount, 1);
});

test("add: a commit whose reply was lost is not counted twice", async () => {
  const fake = seeded();
  fake.lostReplies = 1;
  const result = await createChecksWithinLimits(UID, batchOf(fake, "l", 2), singleAddLimits(50), NOW, fake.db);
  assert.equal(result.status === "created" && result.duplicateIds.size, 0);
  assert.equal(fake.stats().checkCount, 2);
});

test("add: a partial stats doc is recounted instead of switching the limits off", async () => {
  const fake = new FakeFirestore();
  fake.put(`user_check_stats/${UID}`, { checkCount: -1 });
  addChecks(fake, 3, 0);
  const [check] = batchOf(fake, "x", 1);
  const refused = await createChecksWithinLimits(UID, [check], singleAddLimits(3), NOW, fake.db);
  assert.equal(refused.status === "refused" && refused.reason, "cap");
  assert.equal((await createChecksWithinLimits(UID, [check], singleAddLimits(4), NOW, fake.db)).status, "created");
  assert.equal(fake.stats().checkCount, 4);
  assert.ok(isCompleteStats(fake.stats()));
  assert.equal(isCompleteStats({ checkCount: 1 }), false);
});

// ── Bulk import ─────────────────────────────────────────────────────────────

test("bulk: 295 checks in batches of 10 within one minute go through", async () => {
  const fake = seeded();
  const all = batchOf(fake, "move", 295);
  for (let i = 0; i < all.length; i += 10) {
    const result = await createChecksBulk(UID, all.slice(i, i + 10), bulkAddLimits(1000), NOW, fake.db);
    assert.equal(result.status === "done" && result.failed.size, 0);
  }
  assert.equal(fake.stats().checkCount, 295);
  assert.equal(fake.stats().checksAddedLastDay, 295);
  assert.equal(new Set([...fake.docs.values()].map((d) => d.orderIndex).filter(Boolean)).size, 295);
});

test("bulk: parallel imports can't pass the daily 500 or the cap", async () => {
  const daily = seeded();
  const results = await Promise.all([0, 1, 2, 3].map((i) =>
    createChecksBulk(UID, batchOf(daily, `d${i}x`, 200), bulkAddLimits(1000), NOW, daily.db)));
  assert.equal(results.filter((r) => r.status === "done").length, 2);
  assert.ok(results.every((r) => r.status === "done" || r.reason === "day"));
  assert.equal(daily.checkCount(), 400);

  const cap = seeded();
  const capped = await Promise.all([0, 1, 2, 3].map((i) =>
    createChecksBulk(UID, batchOf(cap, `k${i}x`, 20), bulkAddLimits(50), NOW, cap.db)));
  assert.equal(capped.filter((r) => r.status === "done").length, 2);
  assert.equal(cap.checkCount(), 40);
  assert.equal(cap.stats().checkCount, 40);
});

test("bulk: rows that fail are reported and don't use the allowance", async () => {
  const fake = seeded();
  await createChecksWithinLimits(UID, [newCheck(fake, "https://taken.example.com")], singleAddLimits(50), NOW, fake.db);
  fake.rejects = (data) => data.bad === true;
  const good = newCheck(fake, "https://good.example.com");
  const bad = newCheck(fake, "https://bad.example.com", { bad: true });
  const taken = newCheck(fake, "https://taken.example.com");
  const last = newCheck(fake, "https://last.example.com");
  const result = await createChecksBulk(UID, [good, bad, taken, last], bulkAddLimits(50), NOW, fake.db);
  assert.equal(result.status, "done");
  if (result.status !== "done") return;
  assert.deepEqual([...result.failed.keys()], [bad.ref.id, taken.ref.id]);
  assert.equal(result.failed.get(taken.ref.id), "duplicate");
  assert.equal(fake.stats().checkCount, 3);
  assert.equal(fake.stats().checksAddedLastDay, 3);
  assert.equal(fake.checkCount(), 3);
  assert.equal(fake.stats().urlHashes?.[bad.urlHash], undefined);
});

test("bulk skips the minute and hour limits, single adds do not", () => {
  const busy = stats({ checksAddedLastMinute: 10, checksAddedLastHour: 295, checksAddedLastDay: 295 });
  assert.equal(refuseAdd(busy, 10, bulkAddLimits(1000)), null);
  assert.equal(refuseAdd(busy, 1, singleAddLimits(1000)), "minute");
  assert.equal(refuseAdd({ ...busy, checksAddedLastMinute: 0 }, 1, singleAddLimits(1000)), "hour");
  assert.equal(refuseAdd(busy, 206, bulkAddLimits(1000)), "day");
});

// ── Giving slots back ───────────────────────────────────────────────────────

test("delete: parallel deletes of one check give back one slot", async () => {
  const fake = seeded({ checkCount: 3 });
  addChecks(fake, 3, 0);
  const results = await Promise.all([1, 2, 3, 4].map(() => deleteCheckAndCount(UID, "c0", fake.db)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(fake.stats().checkCount, 2);
});

test("delete: someone else's check stays, and no slot is given back", async () => {
  const fake = seeded({ checkCount: 3, urlHashes: { h: "c0" } });
  addChecks(fake, 2, 0);
  fake.put("checks/theirs", { userId: "other", url: "https://theirs.example.com" });
  const before = structuredClone(fake.stats());
  assert.equal(await deleteCheckAndCount(UID, "theirs", fake.db), false);
  assert.equal(await deleteCheckAndCount(UID, "gone", fake.db), false);
  assert.deepEqual(fake.docs.get("checks/theirs"), { userId: "other", url: "https://theirs.example.com" });
  assert.deepEqual(fake.stats(), before);
  assert.deepEqual(Object.fromEntries(await deleteChecksAndCount(UID, ["theirs", "c0"], fake.db)), { theirs: "not_found", c0: "deleted" });
  assert.ok(fake.docs.has("checks/theirs"));
  assert.equal(fake.stats().checkCount, 2);
});

const urlHashOf = (id: string) => hashCanonicalUrl(getCanonicalUrlKey(`https://${id}.example.com`));

test("bulk delete: 250 checks take three transactions and give back 250 slots and their URLs", async () => {
  const ids = Array.from({ length: 250 }, (_, i) => `c${i}`);
  const fake = seeded({ checkCount: 251, urlHashes: Object.fromEntries([...ids, "c250"].map((id) => [urlHashOf(id), id])) });
  addChecks(fake, 251, 0);
  const results = await deleteChecksAndCount(UID, ids, fake.db);
  assert.equal(results.size, 250);
  assert.ok([...results.values()].every((r) => r === "deleted"));
  assert.equal(fake.commits, 3);
  assert.equal(fake.checkCount(), 1);
  assert.equal(fake.stats().checkCount, 1);
  assert.deepEqual(fake.stats().urlHashes, { [urlHashOf("c250")]: "c250" });
});

test("bulk delete: parallel calls, bulk and single, give each slot back once", async () => {
  const ids = Array.from({ length: 150 }, (_, i) => `c${i}`);
  const fake = seeded({ checkCount: 150 });
  addChecks(fake, 150, 0);
  const [first, second, ...singles] = await Promise.all([
    deleteChecksAndCount(UID, ids, fake.db),
    deleteChecksAndCount(UID, [...ids].reverse(), fake.db),
    ...ids.slice(0, 20).map((id) => deleteCheckAndCount(UID, id, fake.db)),
  ]);
  const timesDeleted = (id: string) =>
    [first.get(id), second.get(id)].filter((r) => r === "deleted").length + (singles[ids.indexOf(id)] === true ? 1 : 0);
  assert.ok(ids.every((id) => timesDeleted(id) === 1));
  assert.equal(fake.checkCount(), 0);
  assert.equal(fake.stats().checkCount, 0);
});

test("bulk delete: when a later part can't be written, the earlier parts stay deleted and the rest is reported", async () => {
  const ids = Array.from({ length: 250 }, (_, i) => `c${i}`);
  const fake = seeded({ checkCount: 250 });
  addChecks(fake, 250, 0);
  const run = fake.runTransaction.bind(fake);
  let calls = 0;
  fake.runTransaction = (fn) => (++calls > 1 ? Promise.reject(new Error("10 ABORTED")) : run(fn));
  const results = [...(await deleteChecksAndCount(UID, ids, fake.db)).values()];
  assert.deepEqual([results.filter((r) => r === "deleted").length, results.filter((r) => r === "failed").length], [100, 150]);
  assert.equal(fake.checkCount(), 150);
  assert.equal(fake.stats().checkCount, 150);
  // When not even the first part goes through, the caller hears it.
  await assert.rejects(deleteChecksAndCount(UID, ids.slice(100), fake.db), /ABORTED/);
});

test("recount: corrects the count, keeps the daily allowance already used", async () => {
  // The recount uses the real clock, so its windows must be current.
  const day = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const fake = seeded({ checkCount: 50, checksAddedLastDay: 500, lastDayWindowStart: day });
  addChecks(fake, 2, 0);
  const result = await initializeUserCheckStats(UID, fake.db);
  assert.equal(result.checkCount, 2);
  assert.equal(result.checksAddedLastDay, 500);
  assert.equal(Object.keys(result.urlHashes ?? {}).length, 2);
  // One query on the client that was handed in, and only these fields travel.
  assert.deepEqual(fake.selects, [["orderIndex", "createdAt", "url"]]);
});
