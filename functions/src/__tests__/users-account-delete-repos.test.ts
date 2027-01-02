// users.ts reads and deletes checks, webhooks, API keys, settings, check stats,
// user logs and the user doc through the data modules. These tests pin what
// reaches Firestore: the queries in order, the references deleted in order,
// the batch sizes, and that another account is left alone.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clerk, installFakeClerk, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { CONFIG } = require("../config") as typeof import("../config");
const users = require("../users") as typeof import("../users");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Filter = [field: string, op: string, value: unknown];
interface Ref { id: string; path: string }

// A recording Firestore: documents by full path, in the order they were put.
let store = new Map<string, Doc>();
let queries: string[] = [];
let deleted: string[] = [];
let commits: number[] = [];

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const idOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const docRef = (collectionPath: string, id: string) => {
  const path = `${collectionPath}/${id}`;
  return {
    id,
    path,
    collection: (sub: string) => collection(`${path}/${sub}`),
    get: async () => snapshot(path),
  };
};

const snapshot = (path: string) => {
  const doc = store.get(path);
  return { id: idOf(path), exists: doc !== undefined, ref: docRef(parentOf(path), idOf(path)), data: () => (doc ? structuredClone(doc) : undefined) };
};

const query = (collectionPath: string, filters: Filter[]): Record<string, unknown> => ({
  where: (field: unknown, op: string, value: unknown) =>
    query(collectionPath, [...filters, [typeof field === "string" ? field : "__name__", op, value]]),
  get: async () => {
    queries.push(`${collectionPath} ${filters.map(([f, op, v]) => `${f} ${op} ${JSON.stringify(v)}`).join(" & ")}`.trim());
    const docs = [...store.keys()]
      .filter((path) => parentOf(path) === collectionPath)
      .filter((path) => filters.every(([field, op, value]) => {
        const v = field === "__name__" ? idOf(path) : store.get(path)![field];
        if (op === "==") return v === value;
        if (op === "in") return (value as unknown[]).includes(v);
        if (op === ">=") return typeof v === "string" && v >= (value as string);
        if (op === "<=") return typeof v === "string" && v <= (value as string);
        throw new Error(`recording firestore: operator ${op} is not supported`);
      }))
      .map(snapshot);
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});

const collection = (collectionPath: string) => ({
  doc: (id: string) => docRef(collectionPath, id),
  ...query(collectionPath, []),
});

Object.assign(firestore, {
  collection,
  batch: () => {
    const refs: Ref[] = [];
    return {
      delete: (ref: Ref) => { refs.push(ref); deleted.push(ref.path); },
      commit: async () => { commits.push(refs.length); refs.forEach((ref) => store.delete(ref.path)); },
    };
  },
});

const put = (path: string, doc: Doc) => store.set(path, doc);

/** Two documents in every collection the deletion touches, plus the six single ones. */
function seedAccount(uid: string, tag: string): void {
  for (const i of [0, 1]) {
    put(`checks/${tag}c${i}`, { userId: uid, ...(i === 1 ? { id: "a-stored-id" } : {}) });
    put(`webhooks/${tag}w${i}`, { userId: uid, ...(i === 1 ? { id: "a-stored-id" } : {}) });
    put(`apiKeys/${tag}k${i}`, { userId: uid, ...(i === 1 ? { id: "a-stored-id" } : {}) });
    put(`status_pages/${tag}sp${i}`, { userId: uid });
    put(`status_page_cache/${tag}sp${i}`, {});
    put(`user_notifications/${tag}n${i}`, { userId: uid });
    put(`users/${uid}/manualLogs/${tag}ml${i}`, {});
    put(`users/${uid}/logNotes/${tag}ln${i}`, {});
    put(`teamMembers/${tag}to${i}`, { ownerUid: uid });
    put(`teamMembers/${tag}tj${i}`, { memberUid: uid });
    put(`teamInvites/${tag}ti${i}`, { ownerUid: uid });
    put(`teamFolderMembers/${tag}fo${i}`, { ownerUid: uid });
    put(`teamFolderMembers/${tag}fj${i}`, { memberUid: uid });
    put(`teamFolderInvites/${tag}fi${i}`, { ownerUid: uid });
    put(`mcp_oauth_tokens/${tag}ot${i}`, { userId: uid });
    put(`mcp_oauth_codes/${tag}oc${i}`, { userId: uid });
    put(`${CONFIG.EMAIL_THROTTLE_COLLECTION}/${uid}__c${i}__down__1`, {});
    put(`stats_cache/${uid}_${i}`, {});
    put(`sla_reports/${tag}r${i}`, { userId: uid });
    put(`sla_reports/${tag}r${i}/periods/2026-12`, { userId: uid });
    put(`status_page_incidents/${tag}in${i}`, { userId: uid });
    put(`telegramChats/${tag}tc${i}`, { userId: uid });
    put(`telegramLinks/${tag}tl${i}`, { userId: uid });
    put(`public_monitor_follows/${tag}f${i}`, { userId: uid });
    put(`webhookRetryQueue/${tag}q${i}`, { userId: uid });
    put(`paymentFailedEmails/${tag}p${i}`, { userId: uid });
    put(`ga4Purchases/${tag}g${i}`, { payer: uid });
    put(`domainRefreshRateLimits/${uid}__c${i}__1`, {});
  }
  put(`emailSettings/${uid}`, {});
  put(`smsSettings/${uid}`, {});
  put(`user_check_stats/${uid}`, {});
  put(`users/${uid}`, {});
  put(`userPreferences/${uid}`, {});
  put(`exportRateLimits/${uid}`, {});
}

const A = "user_a";
const B = "user_b";
const ADMIN = "user_admin";
const SINGLES = ["emailSettings", "smsSettings", "user_check_stats", "users", "userPreferences", "exportRateLimits"].map((c) => `${c}/user_a`);
const REPORT_CACHE = ["stats_cache/user_a_report_short", "stats_cache/user_a_report_long", "stats_cache/user_a_report_metrics"];

beforeEach(() => {
  store = new Map();
  queries = [];
  deleted = [];
  commits = [];
  resetClerk();
});

test("deleteAllUserData reads the same queries and deletes the same references, in order", async () => {
  seedAccount(B, "B");
  // Documents that are not A's, whatever their id or stored fields say.
  put("checks/no-owner", { url: "x" });
  put("checks/null-owner", { userId: null });
  put(`checks/${A}`, { userId: B });
  put("checks/id-field-says-a", { userId: B, id: A });
  put(`webhooks/${A}`, { userId: B });
  put("webhooks/no-owner", {});
  put("apiKeys/id-field-says-a", { userId: B, id: A });
  put(`users/${B}/manualLogs/${A}`, { userId: A });
  put(`users/${B}/logNotes/${A}`, { userId: A });
  // A near miss on every added collection: another id, a longer id, or A named in another field.
  put("sla_reports/not-a", { userId: B, createdBy: A });
  put("sla_reports/not-a/periods/2026-12", { userId: A });
  put("sla_reports/longer-id", { userId: `${A}2` });
  put("status_page_incidents/not-a", { userId: B, createdBy: A });
  put(`telegramChats/${A}_1`, { userId: B });
  put("ga4Purchases/not-a", { payer: `${A}2`, userId: A });
  put(`domainRefreshRateLimits/${A}2__c0__1`, {});
  put(`userPreferences/${A}2`, {});
  const others = [...store.keys()];
  seedAccount(A, "A");
  const all = store.size;

  const counts = await users.deleteAllUserData(A);

  assert.deepEqual(counts, { checks: 2, webhooks: 2, apiKeys: 2, statusPages: 2, notifications: 2 });
  assert.deepEqual(queries, [
    'checks userId == "user_a"',
    'webhooks userId == "user_a"',
    'apiKeys userId == "user_a"',
    'status_pages userId == "user_a"',
    'user_notifications userId == "user_a"',
    "users/user_a/manualLogs",
    "users/user_a/logNotes",
    'teamMembers ownerUid == "user_a"',
    'teamMembers memberUid == "user_a"',
    'teamInvites ownerUid == "user_a"',
    'teamFolderMembers ownerUid == "user_a"',
    'teamFolderMembers memberUid == "user_a"',
    'teamFolderInvites ownerUid == "user_a"',
    'mcp_oauth_tokens userId == "user_a"',
    'mcp_oauth_codes userId == "user_a"',
    'sla_reports userId == "user_a"',
    'status_page_incidents userId == "user_a"',
    'telegramChats userId == "user_a"',
    'telegramLinks userId == "user_a"',
    'public_monitor_follows userId == "user_a"',
    'webhookRetryQueue userId == "user_a"',
    'paymentFailedEmails userId == "user_a"',
    'ga4Purchases payer == "user_a"',
    "sla_reports/Ar0/periods",
    "sla_reports/Ar1/periods",
    ...[
      [CONFIG.EMAIL_THROTTLE_COLLECTION, "__"],
      [CONFIG.SMS_THROTTLE_COLLECTION, "__"],
      [CONFIG.EMAIL_USER_BUDGET_COLLECTION, "__"],
      [CONFIG.EMAIL_USER_MONTHLY_BUDGET_COLLECTION, "__"],
      [CONFIG.SMS_USER_BUDGET_COLLECTION, "__"],
      [CONFIG.SMS_USER_MONTHLY_BUDGET_COLLECTION, "__"],
      ["domainRefreshRateLimits", "__"],
      ["stats_cache", "_"],
    ].map(([name, sep]) => `${name} __name__ >= "user_a${sep}" & __name__ <= ${JSON.stringify(`user_a${sep}\uf8ff`)}`),
  ]);
  assert.deepEqual(deleted, [
    "checks/Ac0", "checks/Ac1",
    "webhooks/Aw0", "webhooks/Aw1",
    "apiKeys/Ak0", "apiKeys/Ak1",
    "mcp_oauth_tokens/Aot0", "mcp_oauth_tokens/Aot1",
    "mcp_oauth_codes/Aoc0", "mcp_oauth_codes/Aoc1",
    "status_pages/Asp0", "status_pages/Asp1",
    "user_notifications/An0", "user_notifications/An1",
    "users/user_a/manualLogs/Aml0", "users/user_a/manualLogs/Aml1",
    "users/user_a/logNotes/Aln0", "users/user_a/logNotes/Aln1",
    "teamMembers/Ato0", "teamMembers/Ato1",
    "teamMembers/Atj0", "teamMembers/Atj1",
    "teamInvites/Ati0", "teamInvites/Ati1",
    "teamFolderMembers/Afo0", "teamFolderMembers/Afo1",
    "teamFolderMembers/Afj0", "teamFolderMembers/Afj1",
    "teamFolderInvites/Afi0", "teamFolderInvites/Afi1",
    // A report's months go before the report.
    "sla_reports/Ar0/periods/2026-12", "sla_reports/Ar0", "sla_reports/Ar1/periods/2026-12", "sla_reports/Ar1",
    ...["status_page_incidents/Ain", "telegramChats/Atc", "telegramLinks/Atl", "public_monitor_follows/Af", "webhookRetryQueue/Aq",
      "paymentFailedEmails/Ap", "ga4Purchases/Ag"].flatMap((p) => [`${p}0`, `${p}1`]),
    ...SINGLES,
    `${CONFIG.EMAIL_THROTTLE_COLLECTION}/user_a__c0__down__1`, `${CONFIG.EMAIL_THROTTLE_COLLECTION}/user_a__c1__down__1`,
    "domainRefreshRateLimits/user_a__c0__1", "domainRefreshRateLimits/user_a__c1__1",
    "stats_cache/user_a_0", "stats_cache/user_a_1",
    "status_page_cache/Asp0", "status_page_cache/Asp1",
    // After everything else, the user doc included.
    ...REPORT_CACHE,
  ]);
  assert.deepEqual(commits, [62, 3]);
  // Everything that was not A's is still there, and nothing else is.
  assert.equal(store.size, all - 62);
  assert.deepEqual([...store.keys()], others);
  assert.ok(store.has(`checks/${A}`) && store.has("checks/id-field-says-a") && store.has(`users/${B}`));
});

test("an account with nothing still gets its six single documents deleted", async () => {
  seedAccount(B, "B");
  const before = [...store.keys()];
  const counts = await users.deleteAllUserData(A);
  assert.deepEqual(counts, { checks: 0, webhooks: 0, apiKeys: 0, statusPages: 0, notifications: 0 });
  assert.deepEqual(deleted, [...SINGLES, ...REPORT_CACHE]);
  assert.deepEqual(commits, [6, 3]);
  assert.deepEqual([...store.keys()], before);
});

test("the delete batches stay at 500", async () => {
  for (const [refs, expected] of [[500, [500]], [501, [500, 1]], [1001, [500, 500, 1]]] as Array<[number, number[]]>) {
    store = new Map();
    deleted = [];
    commits = [];
    for (let i = 0; i < refs - 6; i++) put(`checks/c${i}`, { userId: A });
    put("checks/b0", { userId: B });
    const counts = await users.deleteAllUserData(A);
    assert.equal(counts.checks, refs - 6);
    assert.deepEqual(commits, [...expected, 3]);
    assert.equal(deleted[0], "checks/c0");
    assert.equal(deleted[refs - 7], `checks/c${refs - 7}`);
    assert.deepEqual(deleted.slice(-9), [...SINGLES, ...REPORT_CACHE]);
    assert.deepEqual([...store.keys()], ["checks/b0"]);
  }
});

interface Callable { run(request: unknown): Promise<unknown> }
const call = (fn: unknown, uid: string, data: unknown) =>
  (fn as Callable).run({ auth: { uid, token: {} }, data, rawRequest: { headers: {} }, acceptsStreaming: false });

interface Listing {
  data: Array<{ id: string; checksCount: number; webhooksCount: number; createdAt: number; updatedAt: number }>;
}

test("getAllUsers reads checks and webhooks in chunks of 30 and counts them per user", async () => {
  // A different page size per run: the callable caches its answer by page size.
  for (const [n, limit] of [[0, 100], [1, 99], [30, 98], [31, 97], [65, 96]]) {
    store = new Map();
    queries = [];
    const ids = Array.from({ length: n }, (_, i) => `user_l${i}`);
    clerk.userList = ids;
    put(`users/${ADMIN}`, { admin: true, updatedAt: Date.now() });
    ids.forEach((id, i) => {
      put(`users/${id}`, { tier: "nano", tierUpdatedAt: Date.now() });
      for (let c = 0; c < i % 3; c++) put(`checks/${id}-c${c}`, { userId: id, id: "a-stored-id", createdAt: 1000 + i + c, updatedAt: 2000 + i + c });
      for (let w = 0; w < i % 2; w++) put(`webhooks/${id}-w${w}`, { userId: id });
    });
    put("checks/stranger", { userId: "user_stranger", createdAt: 1 });
    put("checks/no-owner", { createdAt: 1 });
    put("webhooks/stranger", { userId: "user_stranger" });

    const result = await call(users.getAllUsers, ADMIN, { limit }) as Listing;

    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
    assert.deepEqual(queries, [
      ...chunks.map((chunk) => `checks userId in ${JSON.stringify(chunk)}`),
      ...chunks.map((chunk) => `webhooks userId in ${JSON.stringify(chunk)}`),
    ], `${n} users`);
    assert.equal(result.data.length, n);
    for (const row of result.data) {
      const i = Number(row.id.slice("user_l".length));
      assert.equal(row.checksCount, i % 3, row.id);
      assert.equal(row.webhooksCount, i % 2, row.id);
      // The earliest createdAt and the latest updatedAt of the user's checks, taken from the stored data.
      if (i % 3 > 0) {
        assert.equal(row.createdAt, 1000 + i, row.id);
        assert.equal(row.updatedAt, 2000 + i + (i % 3) - 1, row.id);
      }
    }
  }
});
