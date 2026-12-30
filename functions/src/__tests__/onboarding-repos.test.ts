// onboarding.ts reads and writes user documents through users-repo.ts. These
// drive the four callables against a recording Firestore and assert every read
// and write on `users`: the path, the method, the payload and the options.
// Nothing here reaches the network: Clerk and Day3 answer from a stubbed fetch
// and BigQuery from stubbed prototype methods.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";

process.env.CLERK_SECRET_KEY_PROD = "sk_test_prod";
process.env.CLERK_SECRET_KEY_DEV = "";
process.env.RESEND_API_KEY = "";
process.env.DAY3_API_KEY = "";

// ── Clerk and Day3 over fetch ───────────────────────────────────────────────
// Installed before "../init" is loaded: the Clerk SDK takes fetch when it loads.
const net = { calls: [] as string[] };
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (input instanceof Request ? input.method : init?.method) ?? "GET";
  net.calls.push(`${method} ${url.hostname}${url.pathname}`);
  const reply = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (url.hostname === "api.clerk.com") {
    const id = url.pathname.split("/").filter((p) => p.startsWith("user_"))[0] ?? "user_x";
    return reply({
      object: "user", id, public_metadata: {}, created_at: Date.parse("2026-06-01T00:00:00Z"),
      first_name: "Ada", last_name: "Lovelace", primary_email_address_id: "em_1",
      email_addresses: [{ object: "email_address", id: "em_1", email_address: "ada@example.com", verification: null, linked_to: [] }],
      phone_numbers: [], web3_wallets: [], external_accounts: [],
    });
  }
  // Anything else is Day3 (the only other provider with a key in these tests).
  return reply({ id: "contact_1" });
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const onboarding = require("../onboarding") as typeof import("../onboarding");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Op =
  | { op: "get"; path: string }
  | { op: "set"; path: string; data: Doc; options: unknown }
  | { op: "query"; collection: string; orderBy: unknown; limit: unknown; startAfter: unknown };

// ── A recording Firestore, local to this file ───────────────────────────────
const store = new Map<string, Doc>();
const ops: Op[] = [];
const fail = { get: false, set: false, query: false };

const isMap = (v: unknown): v is Doc => !!v && typeof v === "object" && !Array.isArray(v);
const mergeDeep = (target: Doc, patch: Doc): Doc => {
  const out = { ...target };
  for (const [k, v] of Object.entries(patch)) out[k] = isMap(v) && isMap(out[k]) ? mergeDeep(out[k] as Doc, v) : v;
  return out;
};

const docRef = (collection: string, id: string) => {
  const path = `${collection}/${id}`;
  return {
    id,
    path,
    get: async () => {
      ops.push({ op: "get", path });
      if (fail.get) throw new Error("firestore get down");
      const doc = store.get(path);
      return { id, exists: !!doc, data: () => (doc ? structuredClone(doc) : undefined) };
    },
    set: async (data: Doc, options?: { merge?: boolean }) => {
      ops.push({ op: "set", path, data: structuredClone(data), options });
      if (fail.set) throw new Error("firestore set down");
      store.set(path, options?.merge ? mergeDeep(store.get(path) ?? {}, data) : structuredClone(data));
    },
    update: async () => { throw new Error("update is not expected here"); },
  };
};

const queryOf = (collection: string, spec: { orderBy?: unknown; limit?: unknown; startAfter?: unknown }) => ({
  orderBy: (field: unknown) => queryOf(collection, { ...spec, orderBy: field }),
  limit: (n: unknown) => queryOf(collection, { ...spec, limit: n }),
  startAfter: (cursor: unknown) => queryOf(collection, { ...spec, startAfter: cursor }),
  get: async () => {
    ops.push({ op: "query", collection, orderBy: spec.orderBy ?? null, limit: spec.limit ?? null, startAfter: spec.startAfter ?? null });
    if (fail.query) throw new Error("firestore query down");
    const ids = [...store.keys()]
      .filter((p) => p.startsWith(`${collection}/`))
      .map((p) => p.slice(collection.length + 1))
      .sort()
      .filter((id) => spec.startAfter === undefined || id > String(spec.startAfter))
      .slice(0, typeof spec.limit === "number" ? spec.limit : undefined);
    const docs = ids.map((id) => ({ id, exists: true, data: () => structuredClone(store.get(`${collection}/${id}`)!) }));
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});

const installFirestore = () => Object.assign(firestore, {
  collection: (name: string) => ({ doc: (id: string) => docRef(name, id), ...queryOf(name, {}) }),
});

// ── BigQuery ────────────────────────────────────────────────────────────────
const bq = {
  queries: [] as Array<{ query: string; params?: Record<string, unknown> }>,
  inserts: [] as unknown[],
  rows: [] as unknown[],
  fail: false,
};
/* eslint-disable @typescript-eslint/no-explicit-any */
(BigQuery.prototype as any).query = async function (q: { query: string; params?: Record<string, unknown> }) {
  bq.queries.push(q);
  if (bq.fail) throw new Error("bigquery down");
  return [bq.rows];
};
(BigQuery.prototype as any).dataset = () => ({
  table: () => ({
    exists: async () => [true],
    insert: async (rows: unknown[]) => { bq.inserts.push(...rows); },
  }),
});
/* eslint-enable @typescript-eslint/no-explicit-any */

beforeEach(() => {
  installFirestore();
  store.clear();
  ops.length = 0;
  Object.assign(fail, { get: false, set: false, query: false });
  Object.assign(bq, { queries: [], inserts: [], rows: [], fail: false });
  net.calls.length = 0;
  process.env.DAY3_API_KEY = "";
  process.env.CLERK_SECRET_KEY_PROD = "sk_test_prod";
});

type Callable = { run: (request: never) => Promise<unknown> };
const call = (fn: unknown, uid: string | null, data: unknown = {}) =>
  (fn as Callable).run({ auth: uid ? { uid } : undefined, data } as never);

const usersOps = () => ops.filter((o) => (o.op === "query" ? o.collection === "users" : o.path.startsWith("users/")));
const freshFreeTier = () => ({ tier: "free", updatedAt: Date.now(), tierUpdatedAt: Date.now() });

// ── getOnboardingStatus ─────────────────────────────────────────────────────

test("getOnboardingStatus refuses a caller who is not signed in, before any read", async () => {
  await assert.rejects(call(onboarding.getOnboardingStatus, null), (err: { code?: string; message?: string }) => {
    assert.equal(err.code, "unauthenticated");
    assert.equal(err.message, "Authentication required");
    return true;
  });
  assert.deepEqual(ops, []);
  assert.equal(bq.queries.length, 0);
});

test("getOnboardingStatus answers from the user doc with one read and no BigQuery", async () => {
  store.set("users/user_a", { onboardingCompletedAt: 1750000000000 });
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: true, completedAt: 1750000000000 });
  assert.deepEqual(ops, [{ op: "get", path: "users/user_a" }]);
  assert.equal(bq.queries.length, 0);
});

test("getOnboardingStatus: no user doc and no BigQuery row is not completed, one read and no write", async () => {
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: false, completedAt: null });
  assert.deepEqual(ops, [{ op: "get", path: "users/user_a" }]);
  assert.equal(bq.queries.length, 1);
  assert.equal(bq.queries[0].params?.uid, "user_a");
});

test("getOnboardingStatus: a user doc without the marker and a null BigQuery answer is not completed", async () => {
  store.set("users/user_a", { tier: "free" });
  bq.rows = [{ first_ts: null }];
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: false, completedAt: null });
  assert.deepEqual(ops, [{ op: "get", path: "users/user_a" }]);
});

test("getOnboardingStatus fills the marker from BigQuery with one set and merge", async () => {
  store.set("users/user_a", { tier: "free" });
  bq.rows = [{ first_ts: 1760000000000 }];
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: true, completedAt: 1760000000000 });
  assert.deepEqual(ops, [
    { op: "get", path: "users/user_a" },
    { op: "set", path: "users/user_a", data: { onboardingCompletedAt: 1760000000000 }, options: { merge: true } },
  ]);
  assert.deepEqual(store.get("users/user_a"), { tier: "free", onboardingCompletedAt: 1760000000000 });
});

test("getOnboardingStatus creates the user doc with the marker when there was none", async () => {
  bq.rows = [{ first_ts: 1760000000000 }];
  await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(store.get("users/user_a"), { onboardingCompletedAt: 1760000000000 });
});

test("getOnboardingStatus: a failed read still asks BigQuery and writes nothing", async () => {
  fail.get = true;
  bq.rows = [{ first_ts: 1760000000000 }];
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: true, completedAt: 1760000000000 });
  assert.deepEqual(ops, [{ op: "get", path: "users/user_a" }]);
});

test("getOnboardingStatus: a failed marker write does not change the answer", async () => {
  fail.set = true;
  bq.rows = [{ first_ts: 1760000000000 }];
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: true, completedAt: 1760000000000 });
  assert.equal(ops.length, 2);
});

test("getOnboardingStatus: BigQuery down is not completed", async () => {
  bq.fail = true;
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: false, completedAt: null });
  assert.deepEqual(ops, [{ op: "get", path: "users/user_a" }]);
});

// ── submitOnboardingResponse ────────────────────────────────────────────────

test("submitOnboardingResponse writes the marker with one set and merge, before the BigQuery row", async () => {
  // No Clerk key: the metadata stamp and the contact sync both stop early.
  process.env.CLERK_SECRET_KEY_PROD = "";
  store.set("users/user_a", { tier: "free", onboarding: { old: true } });
  const before = Date.now();
  const res = await call(onboarding.submitOnboardingResponse, "user_a", {
    sources: ["google", "nonsense", "google"], useCases: ["saas"], teamSize: "solo", planChoice: "nano",
  });
  assert.deepEqual(res, { success: true });

  assert.equal(ops.length, 1);
  const write = ops[0] as Extract<Op, { op: "set" }>;
  assert.equal(write.op, "set");
  assert.equal(write.path, "users/user_a");
  assert.deepEqual(write.options, { merge: true });
  const submittedAt = write.data.onboardingCompletedAt as number;
  assert.ok(submittedAt >= before && submittedAt <= Date.now());
  assert.deepEqual(write.data, {
    onboardingCompletedAt: submittedAt,
    onboarding: { sources: ["google"], useCases: ["saas"], teamSize: "solo", planChoice: "nano", submittedAt },
  });
  // set with merge keeps what it does not name, also inside the nested map.
  assert.deepEqual(store.get("users/user_a"), {
    tier: "free",
    onboardingCompletedAt: submittedAt,
    onboarding: { old: true, sources: ["google"], useCases: ["saas"], teamSize: "solo", planChoice: "nano", submittedAt },
  });
  assert.equal(bq.inserts.length, 1);
  assert.equal((bq.inserts[0] as { user_id: string }).user_id, "user_a");
  assert.deepEqual(net.calls, []);
});

test("submitOnboardingResponse: a failed marker write is an internal error and nothing else runs", async () => {
  fail.set = true;
  await assert.rejects(call(onboarding.submitOnboardingResponse, "user_a", {}), (err: { code?: string; message?: string }) => {
    assert.equal(err.code, "internal");
    assert.equal(err.message, "Failed to save onboarding response");
    return true;
  });
  assert.equal(ops.length, 1);
  assert.equal(bq.inserts.length, 0);
  assert.deepEqual(net.calls, []);
});

test("submitOnboardingResponse stamps the provider sync time with a second set and merge", async () => {
  process.env.DAY3_API_KEY = "day3_test_key";
  store.set("users/user_a", freshFreeTier());
  const before = Date.now();
  const res = await call(onboarding.submitOnboardingResponse, "user_a", { sources: ["reddit"] });
  assert.deepEqual(res, { success: true });

  const sets = usersOps().filter((o): o is Extract<Op, { op: "set" }> => o.op === "set");
  assert.equal(sets.length, 2, JSON.stringify(ops));
  assert.ok("onboardingCompletedAt" in sets[0].data);
  const stamp = sets[1];
  assert.equal(stamp.path, "users/user_a");
  assert.deepEqual(stamp.options, { merge: true });
  assert.deepEqual(Object.keys(stamp.data), ["day3SyncedAt"]);
  assert.ok((stamp.data.day3SyncedAt as number) >= before);
  // The stamp is the last thing written.
  assert.equal(ops[ops.length - 1], stamp);
});

// ── backfillOnboardingMetadata ──────────────────────────────────────────────

const seedUsers = () => {
  store.set("users/user_a", { admin: true, updatedAt: Date.now(), onboardingCompletedAt: 1750000000000 });
  store.set("users/user_b", { onboardingCompletedAt: 0 });
  store.set("users/user_c", { onboardingCompletedAt: 1750000000001 });
  store.set("users/user_d", {});
  store.set("users/user_e", { onboardingCompletedAt: "1750000000002" });
};
const pageQueries = () => ops.filter((o) => o.op === "query");

test("backfillOnboardingMetadata reads the first page by document id, with no cursor for an empty string", async () => {
  seedUsers();
  const res = (await call(onboarding.backfillOnboardingMetadata, "user_a", { dryRun: true, batchSize: 3, startAfterId: "" })) as {
    success: boolean; done: boolean; nextStartAfterId: string | null; stats: Record<string, unknown>; errors: unknown[];
  };
  assert.deepEqual(pageQueries(), [{ op: "query", collection: "users", orderBy: "__name__", limit: 3, startAfter: null }]);
  assert.equal(res.success, true);
  assert.equal(res.done, false);
  assert.equal(res.nextStartAfterId, "user_c");
  assert.deepEqual(res.stats, {
    scanned: 3, eligible: 2, stamped: 2, alreadySynced: 0, missingFromClerk: 0, errors: 0, dryRun: true, batchSize: 3,
  });
  assert.deepEqual(res.errors, []);
  // The admin check reads the caller's doc; the page is the only other read, and nothing is written.
  assert.deepEqual(ops.filter((o) => o.op === "set"), []);
});

test("backfillOnboardingMetadata continues after the cursor id and says done on a short page", async () => {
  seedUsers();
  const res = (await call(onboarding.backfillOnboardingMetadata, "user_a", { dryRun: true, batchSize: 3, startAfterId: "user_c" })) as {
    done: boolean; nextStartAfterId: string | null; stats: Record<string, unknown>;
  };
  assert.deepEqual(pageQueries(), [{ op: "query", collection: "users", orderBy: "__name__", limit: 3, startAfter: "user_c" }]);
  assert.equal(res.done, true);
  assert.equal(res.nextStartAfterId, null);
  assert.equal(res.stats.scanned, 2);
  assert.equal(res.stats.eligible, 1);
});

test("backfillOnboardingMetadata uses 200 as the page size when none is given", async () => {
  seedUsers();
  await call(onboarding.backfillOnboardingMetadata, "user_a", { dryRun: true });
  assert.deepEqual(pageQueries(), [{ op: "query", collection: "users", orderBy: "__name__", limit: 200, startAfter: null }]);
});

test("backfillOnboardingMetadata turns a failed page read into an internal error with its message", async () => {
  seedUsers();
  fail.query = true;
  await assert.rejects(call(onboarding.backfillOnboardingMetadata, "user_a", { dryRun: true }), (err: { code?: string; message?: string }) => {
    assert.equal(err.code, "internal");
    assert.equal(err.message, "firestore query down");
    return true;
  });
});

test("backfillOnboardingMetadata stamps Clerk for each onboarded user of the page, with the stored time", async () => {
  seedUsers();
  const res = (await call(onboarding.backfillOnboardingMetadata, "user_a", { batchSize: 2 })) as {
    nextStartAfterId: string | null; stats: Record<string, unknown>;
  };
  assert.equal(res.nextStartAfterId, "user_b");
  assert.equal(res.stats.scanned, 2);
  assert.equal(res.stats.eligible, 1);
  assert.equal(res.stats.stamped, 1);
  assert.deepEqual(net.calls, ["GET api.clerk.com/v1/users/user_a", "PATCH api.clerk.com/v1/users/user_a/metadata"]);
});

// ── The lower time bound of the BigQuery fallback (part 2) ──────────────────

const { onboardingFirstRowLowerBoundMs: bound, ONBOARDING_TABLE_FLOOR_MS: FLOOR } = onboarding;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 30, 12);

test("the floor is the first of April 2026, before the table existed", () => {
  assert.equal(FLOOR, Date.parse("2026-04-01T00:00:00Z"));
  assert.ok(FLOOR < Date.parse("2026-04-17T00:00:00Z"));
});

test("bound: a sign-up time gives one day before it", () => {
  const signedUpAt = Date.UTC(2026, 11, 20, 8, 30);
  assert.equal(bound(signedUpAt, NOW), signedUpAt - DAY);
});

test("bound: a missing sign-up time gives the floor", () => {
  assert.equal(bound(undefined, NOW), FLOOR);
  assert.equal(bound(null, NOW), FLOOR);
});

test("bound: garbage gives the floor", () => {
  for (const junk of ["2026-12-20", "1766000000000", NaN, Infinity, -Infinity, 0, -5, {}, [], true]) {
    assert.equal(bound(junk, NOW), FLOOR, String(junk));
  }
});

test("bound: a sign-up time in the future gives the floor", () => {
  assert.equal(bound(NOW + 1, NOW), FLOOR);
  assert.equal(bound(NOW + 400 * DAY, NOW), FLOOR);
  // Right now is not the future.
  assert.equal(bound(NOW, NOW), NOW - DAY);
});

test("bound: a sign-up time before the floor, or less than a day after it, gives the floor", () => {
  assert.equal(bound(Date.UTC(2025, 0, 15), NOW), FLOOR);
  assert.equal(bound(FLOOR, NOW), FLOOR);
  assert.equal(bound(FLOOR + DAY - 1, NOW), FLOOR);
  assert.equal(bound(FLOOR + DAY + 1, NOW), FLOOR + 1);
});

test("bound: never later than the sign-up time, and never before the floor", () => {
  for (const signedUpAt of [1, FLOOR - 1, FLOOR + 5, Date.UTC(2026, 7, 1), NOW - 1, NOW]) {
    const b = bound(signedUpAt, NOW);
    assert.ok(b >= FLOOR);
    assert.ok(b <= Math.max(FLOOR, signedUpAt));
  }
});

test("getOnboardingStatus bounds the BigQuery lookup with a parameter: the floor without a sign-up time", async () => {
  store.set("users/user_a", { tier: "free" });
  await call(onboarding.getOnboardingStatus, "user_a");
  assert.equal(bq.queries.length, 1);
  assert.deepEqual(bq.queries[0].params, { uid: "user_a", sinceMs: FLOOR });
  assert.match(bq.queries[0].query, /WHERE user_id = @uid\s+AND timestamp >= TIMESTAMP_MILLIS\(@sinceMs\)/);
  assert.deepEqual(ops, [{ op: "get", path: "users/user_a" }]);
});

test("getOnboardingStatus uses the sign-up time of the user doc it already read, minus a day", async () => {
  const signedUpAt = Date.now() - 3 * DAY;
  store.set("users/user_a", { acquisition: { signedUpAt } });
  bq.rows = [{ first_ts: signedUpAt + 60_000 }];
  const res = await call(onboarding.getOnboardingStatus, "user_a");
  assert.deepEqual(res, { completed: true, completedAt: signedUpAt + 60_000 });
  assert.deepEqual(bq.queries[0].params, { uid: "user_a", sinceMs: signedUpAt - DAY });
  // Still one read and one cache-fill write: the bound adds no call.
  assert.deepEqual(ops.map((o) => o.op), ["get", "set"]);
  assert.deepEqual(net.calls, []);
});

test("getOnboardingStatus falls back to the floor when the user doc could not be read or holds junk", async () => {
  fail.get = true;
  await call(onboarding.getOnboardingStatus, "user_a");
  assert.equal(bq.queries[0].params?.sinceMs, FLOOR);

  fail.get = false;
  store.set("users/user_b", { acquisition: { signedUpAt: "yesterday" } });
  await call(onboarding.getOnboardingStatus, "user_b");
  assert.equal(bq.queries[1].params?.sinceMs, FLOOR);
});
