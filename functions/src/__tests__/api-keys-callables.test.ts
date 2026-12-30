// The API key callables (create, list, revoke, delete) against an in-memory
// Firestore and a stubbed Clerk. A local recorder around the `apiKeys` and
// `checks` collections states the exact reads and writes each callable sends.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const apiKeys = require("../api-keys") as typeof import("../api-keys");
const { membershipId } = require("../team-access") as typeof import("../team-access");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Call = unknown[];
type Fn = (...args: unknown[]) => unknown;
type Raw = Record<string, Fn> & { id: string };

const db = new FakeFirestore();
db.install(firestore);

/** Every call that reached `apiKeys` or `checks`, in order. */
let calls: Call[] = [];
const RECORDED = new Set(["apiKeys", "checks"]);

const recordedRef = (name: string, raw: Raw) => ({
  ...raw,
  raw,
  get: async (...args: unknown[]) => { calls.push(["doc.get", `${name}/${raw.id}`, ...args]); return raw.get(...args); },
  set: async (...args: unknown[]) => { calls.push(["doc.set", `${name}/${raw.id}`, ...args]); return raw.set(...args); },
  update: async (...args: unknown[]) => { calls.push(["doc.update", `${name}/${raw.id}`, ...args]); return raw.update(...args); },
  delete: async (...args: unknown[]) => { calls.push(["doc.delete", `${name}/${raw.id}`, ...args]); return raw.delete(...args); },
});

const recordedQuery = (raw: Record<string, Fn>, chain: Call[]): Record<string, unknown> => ({
  ...raw,
  where: (...args: unknown[]) => recordedQuery(raw.where(...args) as Record<string, Fn>, [...chain, ["where", ...args]]),
  limit: (...args: unknown[]) => recordedQuery(raw.limit(...args) as Record<string, Fn>, [...chain, ["limit", ...args]]),
  get: async () => { calls.push([...chain, ["get"]]); return raw.get(); },
});

const plainCollection = firestore.collection as unknown as (name: string) => Record<string, Fn>;
const plainGetAll = firestore.getAll as unknown as Fn;
Object.assign(firestore, {
  collection: (name: string) => {
    const raw = plainCollection(name);
    if (!RECORDED.has(name)) return raw;
    return {
      ...recordedQuery(raw, [["collection", name]]),
      doc: (...args: unknown[]) => recordedRef(name, raw.doc(...args) as Raw),
      add: async (...args: unknown[]) => {
        calls.push(["add", name, ...args]);
        return raw.add(...args);
      },
    };
  },
  getAll: (...refs: Array<{ raw?: Raw; id: string; collectionName: string }>) => {
    calls.push(["getAll", ...refs.map((ref) => `${ref.collectionName}/${ref.id}`)]);
    return plainGetAll(...refs.map((ref) => ref.raw ?? ref));
  },
});

const OWNER = "user_owner";
const MEMBER = "user_member";
const OTHER = "user_other";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc, uid = OWNER) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

const setTier = (tier: "free" | "pro") => {
  clerk.items = [tier === "free" ? item("free_user", "active", { period_end: null }) : item("pro", "active")];
  db.put("users", OWNER, { tier, subscribedPlanKey: tier === "free" ? "free_user" : tier, tierSource: "clerk", tierUpdatedAt: Date.now() });
};
/** MEMBER acts inside OWNER's account. */
const asMember = { accountId: OWNER };
const joinTeam = () =>
  db.put("teamMembers", membershipId(OWNER, MEMBER), { ownerUid: OWNER, memberUid: MEMBER, role: "viewer", email: "m@example.com" });

const putKey = (id: string, doc: Doc = {}) =>
  db.put("apiKeys", id, { userId: OWNER, name: id, hash: `hash-${id}`, prefix: "ek_live_aaaa", last4: "ffff", enabled: true, createdAt: 1000, ...doc });
const putCheck = (id: string, userId = OWNER) => db.put("checks", id, { userId, name: id });

const ACCOUNT_KEYS = [["collection", "apiKeys"], ["where", "userId", "==", OWNER], ["get"]];
const rejects = (promise: Promise<unknown>, code: string, message: string) =>
  assert.rejects(promise, (error: { code?: string; message?: string }) => {
    assert.equal(error.code, code);
    assert.equal(error.message, message);
    return true;
  });

beforeEach(() => {
  db.reset();
  resetClerk();
  setTier("pro");
  calls = [];
});

// ── createApiKey ────────────────────────────────────────────────────────────

test("create: counts the account's keys, adds one document, and returns the id and the key once", async () => {
  putKey("old");
  const reply = await call(apiKeys.createApiKey, { name: "ci", scopes: ["checks:read"] });

  assert.match(reply.key, /^ek_live_[0-9a-f]{64}$/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ACCOUNT_KEYS);
  const [method, collection, stored] = calls[1] as [string, string, Doc];
  assert.deepEqual([method, collection], ["add", "apiKeys"]);
  assert.deepEqual(stored, {
    userId: OWNER,
    name: "ci",
    hash: createHash("sha256").update(reply.key).digest("hex"),
    prefix: reply.key.slice(0, 12),
    last4: reply.key.slice(-4),
    enabled: true,
    scopes: ["checks:read"],
    expiresAt: null,
    access: null,
    createdAt: reply.createdAt,
  });

  const newId = db.ids("apiKeys").find((id) => id !== "old")!;
  assert.deepEqual(reply, {
    id: newId,
    key: reply.key,
    name: "ci",
    prefix: reply.key.slice(0, 12),
    last4: reply.key.slice(-4),
    createdAt: reply.createdAt,
    expiresAt: null,
    access: null,
  });
  // The key itself is never stored.
  assert.ok(!JSON.stringify(db.peek("apiKeys", newId)).includes(reply.key));
});

test("create: a teammate's key belongs to the account and carries who made it", async () => {
  joinTeam();
  await call(apiKeys.createApiKey, { ...asMember }, MEMBER);
  assert.deepEqual(calls[0], ACCOUNT_KEYS);
  const stored = (calls[1] as [string, string, Doc])[2];
  assert.equal(stored.userId, OWNER);
  assert.equal(stored.createdByUid, MEMBER);
  assert.equal(stored.name, "");
});

test("create: at the plan's limit it refuses and writes nothing", async () => {
  setTier("free");
  putKey("only");
  calls = [];
  await rejects(
    call(apiKeys.createApiKey, {}),
    "resource-exhausted",
    "You have reached the maximum of 1 API key for your plan. Upgrade to Indie for up to 3.",
  );
  assert.deepEqual(calls, [ACCOUNT_KEYS]);
  assert.deepEqual(db.ids("apiKeys"), ["only"]);
});

test("create: someone else's keys do not count against the limit", async () => {
  setTier("free");
  putKey("theirs", { userId: OTHER });
  const reply = await call(apiKeys.createApiKey, {});
  assert.equal(db.ids("apiKeys").length, 2);
  assert.ok(reply.id);
});

test("create: granted checks are read in one getAll, in the order asked, before the key is added", async () => {
  putCheck("a");
  putCheck("b");
  const reply = await call(apiKeys.createApiKey, { access: { checkIds: ["b", "a"] } });
  assert.deepEqual(calls.map((c) => c[0]), [ACCOUNT_KEYS[0], "getAll", "add"]);
  assert.deepEqual(calls[1], ["getAll", "checks/b", "checks/a"]);
  assert.deepEqual(reply.access.checkIds, ["b", "a"]);
});

test("create: a missing check or another account's check refuses the key, with nothing written", async () => {
  putCheck("mine");
  putCheck("theirs", OTHER);
  const refused = "One or more of the selected checks was not found";
  await rejects(call(apiKeys.createApiKey, { access: { checkIds: ["mine", "gone"] } }), "invalid-argument", refused);
  await rejects(call(apiKeys.createApiKey, { access: { checkIds: ["mine", "theirs"] } }), "invalid-argument", refused);
  assert.deepEqual(calls, [
    ACCOUNT_KEYS,
    ["getAll", "checks/mine", "checks/gone"],
    ACCOUNT_KEYS,
    ["getAll", "checks/mine", "checks/theirs"],
  ]);
  assert.deepEqual(db.ids("apiKeys"), []);
});

test("create: a teammate may grant the account's checks, not their own", async () => {
  joinTeam();
  putCheck("accounts");
  putCheck("members", MEMBER);
  await call(apiKeys.createApiKey, { ...asMember, access: { checkIds: ["accounts"] } }, MEMBER);
  await rejects(
    call(apiKeys.createApiKey, { ...asMember, access: { checkIds: ["members"] } }, MEMBER),
    "invalid-argument",
    "One or more of the selected checks was not found",
  );
});

test("create: no granted checks means no check read at all", async () => {
  await call(apiKeys.createApiKey, { access: { checkIds: [], folders: ["prod"] } });
  assert.deepEqual(calls.map((c) => c[0]), [ACCOUNT_KEYS[0], "add"]);
});

// ── listApiKeys ─────────────────────────────────────────────────────────────

test("list: one query on the account, newest first, with the document id and no hash", async () => {
  putKey("k1", { id: "stale", createdAt: 1000, lastUsedAt: 5, lastUsedPath: "/v1/checks", scopes: ["checks:read"], expiresAt: 99 });
  putKey("k2", { createdAt: 2000, enabled: false, disabledReason: "revoked", name: undefined, createdByUid: MEMBER });
  putKey("theirs", { userId: OTHER });
  const reply = await call(apiKeys.listApiKeys, {});
  assert.deepEqual(calls, [ACCOUNT_KEYS]);
  assert.deepEqual(reply, {
    success: true,
    data: [
      {
        id: "k2", name: "", prefix: "ek_live_aaaa", last4: "ffff", enabled: false, disabledReason: "revoked",
        createdAt: 2000, lastUsedAt: null, scopes: [], expiresAt: null, access: null, createdByUid: MEMBER, canManage: true,
      },
      {
        id: "k1", name: "k1", prefix: "ek_live_aaaa", last4: "ffff", enabled: true, disabledReason: null,
        createdAt: 1000, lastUsedAt: 5, scopes: ["checks:read"], expiresAt: 99, access: null, createdByUid: null, canManage: true,
      },
    ],
  });
  assert.ok(!JSON.stringify(reply).includes("hash"));
});

test("list: a teammate sees every key of the account and may manage only their own", async () => {
  joinTeam();
  putKey("owners", { createdAt: 2 });
  putKey("mine", { createdAt: 1, createdByUid: MEMBER });
  const reply = await call(apiKeys.listApiKeys, { ...asMember }, MEMBER);
  assert.deepEqual(calls, [ACCOUNT_KEYS]);
  assert.deepEqual(reply.data.map((k: Doc) => [k.id, k.canManage]), [["owners", false], ["mine", true]]);
});

// ── revokeApiKey and deleteApiKey ───────────────────────────────────────────

for (const [name, fn] of [["revoke", apiKeys.revokeApiKey], ["delete", apiKeys.deleteApiKey]] as const) {
  test(`${name}: no id is refused before any read`, async () => {
    await rejects(call(fn, {}), "invalid-argument", "Key ID required");
    assert.deepEqual(calls, []);
  });

  test(`${name}: a missing key is not found, after one read and no write`, async () => {
    await rejects(call(fn, { id: "gone" }), "not-found", "Key not found");
    assert.deepEqual(calls, [["doc.get", "apiKeys/gone"]]);
  });

  test(`${name}: another account's key is refused, after one read and no write`, async () => {
    putKey("theirs", { userId: OTHER, enabled: false });
    await rejects(call(fn, { id: "theirs" }), "permission-denied", "Insufficient permissions");
    assert.deepEqual(calls, [["doc.get", "apiKeys/theirs"]]);
    assert.equal(db.peek("apiKeys", "theirs")!.disabledReason, undefined);
  });

  test(`${name}: a teammate may not touch a key someone else made`, async () => {
    joinTeam();
    putKey("owners", { enabled: false });
    putKey("colleagues", { enabled: false, createdByUid: "user_colleague" });
    for (const id of ["owners", "colleagues"]) {
      await rejects(
        call(fn, { ...asMember, id }, MEMBER),
        "permission-denied",
        "Only the account owner can manage keys made by someone else",
      );
    }
    assert.deepEqual(calls, [["doc.get", "apiKeys/owners"], ["doc.get", "apiKeys/colleagues"]]);
  });

  test(`${name}: a teammate outside the account gets the account answer first, not the member rule`, async () => {
    joinTeam();
    putKey("elsewhere", { userId: OTHER, enabled: false, createdByUid: "user_colleague" });
    await rejects(call(fn, { ...asMember, id: "elsewhere" }, MEMBER), "permission-denied", "Insufficient permissions");
  });
}

test("revoke: one read, then one update that switches the key off and stamps the time", async () => {
  putKey("k1", { planPausedAt: 7 });
  const before = Date.now();
  assert.deepEqual(await call(apiKeys.revokeApiKey, { id: "k1" }), { success: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["doc.get", "apiKeys/k1"]);
  const [method, path, fields, ...rest] = calls[1] as [string, string, Doc, ...unknown[]];
  assert.deepEqual([method, path, rest], ["doc.update", "apiKeys/k1", []]);
  assert.deepEqual(Object.keys(fields).sort(), ["disabledReason", "enabled", "lastUsedAt", "planPausedAt"]);
  assert.deepEqual({ ...fields, lastUsedAt: 0 }, { enabled: false, disabledReason: "revoked", planPausedAt: null, lastUsedAt: 0 });
  assert.ok((fields.lastUsedAt as number) >= before);
  // Fields not named stay.
  assert.equal(db.peek("apiKeys", "k1")!.hash, "hash-k1");
});

test("revoke: a teammate may revoke a key they made", async () => {
  joinTeam();
  putKey("mine", { createdByUid: MEMBER });
  assert.deepEqual(await call(apiKeys.revokeApiKey, { ...asMember, id: "mine" }, MEMBER), { success: true });
  assert.equal(db.peek("apiKeys", "mine")!.enabled, false);
});

test("delete: a key that is still on must be revoked first, and stays", async () => {
  putKey("k1");
  await rejects(call(apiKeys.deleteApiKey, { id: "k1" }), "failed-precondition", "Revoke the key before deleting");
  assert.deepEqual(calls, [["doc.get", "apiKeys/k1"]]);
  assert.ok(db.peek("apiKeys", "k1"));
});

test("delete: one read, then one delete", async () => {
  putKey("k1", { enabled: false });
  assert.deepEqual(await call(apiKeys.deleteApiKey, { id: "k1" }), { success: true });
  assert.deepEqual(calls, [["doc.get", "apiKeys/k1"], ["doc.delete", "apiKeys/k1"]]);
  assert.equal(db.peek("apiKeys", "k1"), undefined);
});
