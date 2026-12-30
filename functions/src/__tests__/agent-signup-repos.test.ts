// Runs the real agent-signup handlers against an in-memory Firestore and
// records every read and write they make: collection, filters, method and
// payload. Clerk and the mail sender are fakes, so nothing leaves the machine.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";

globalThis.fetch = (async (input: string | URL | Request) => {
  throw new Error(`no network in tests: ${input instanceof Request ? input.url : String(input)}`);
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const logger = require("firebase-functions/logger") as typeof import("firebase-functions/logger");
const init = require("../init") as typeof import("../init");
const emailSend = require("../email-send") as typeof import("../email-send");
const suppression = require("../email-suppression") as typeof import("../email-suppression");
const usersModule = require("../users") as typeof import("../users");
const clerkWebhook = require("../clerk-webhook") as typeof import("../clerk-webhook");
const agentSignup = require("../agent-signup") as typeof import("../agent-signup");
/* eslint-enable @typescript-eslint/no-require-imports */

const DAY = 24 * 60 * 60 * 1000;
const PAUSED_REASON = "Unclaimed agent account: open the claim email to resume";

// ── A recording layer over the shared fake ──

type Ref = { collectionName: string; id: string };
type Filter = [unknown, unknown, unknown?];
type AnyFn = (...args: never[]) => unknown;
type FakeQuery = {
  where: (field: unknown, op: string, value: unknown) => FakeQuery;
  select: (...names: string[]) => FakeQuery;
  get: () => Promise<{ size: number }>;
};
type FakeDoc = Ref & {
  get: () => Promise<unknown>;
  set: (doc: object, options?: { merge?: boolean }) => Promise<unknown>;
  update: (doc: object) => Promise<unknown>;
  delete: () => Promise<unknown>;
};
type FakeCollection = FakeQuery & { doc: (id?: string) => FakeDoc; add: (doc: object) => Promise<Ref> };
type FakeBatch = {
  set: (ref: Ref, doc: object, options?: { merge?: boolean }) => void;
  update: (ref: Ref, doc: object) => void;
  delete: (ref: Ref) => void;
  commit: () => Promise<void>;
};
type FakeTx = {
  get: (source: { collectionName: string; get: () => unknown }) => unknown;
  getAll: (...sources: Array<{ collectionName: string; get: () => unknown }>) => unknown;
  set: FakeBatch["set"];
  update: FakeBatch["update"];
  delete: FakeBatch["delete"];
};
type FakeClient = {
  collection: (name: string) => FakeCollection;
  batch: () => FakeBatch;
  runTransaction: (fn: (tx: FakeTx) => Promise<unknown>) => Promise<unknown>;
};

const db = new FakeFirestore();
db.install(init.firestore);
const client = init.firestore as unknown as FakeClient;
const fake: FakeClient = {
  collection: client.collection,
  batch: client.batch,
  runTransaction: client.runTransaction,
};

/** Everything the code did to Firestore, in order. */
const log: string[] = [];
/** The writes of each committed batch, in order. */
const commits: string[][] = [];
/** Throws on the commit with this number (1 is the first). */
let failCommit = 0;

// Times are "now" at the call, so they are written as a mark.
const show = (value: unknown): string =>
  JSON.stringify(value, (key, v: unknown) => {
    if (key === "expiresAt") return "<date>";
    if (typeof v === "number" && v > 1e12) return "<now>";
    if (v && typeof v === "object" && v.constructor.name.endsWith("Transform")) return `<${v.constructor.name}>`;
    return v;
  });
const at = (ref: Ref) => `${ref.collectionName}/${ref.id}`;
const setName = (options?: { merge?: boolean }) => (options?.merge ? "set(merge)" : "set");

type Snap = { data: () => Record<string, unknown> };
type Wanted = (doc: Record<string, unknown>) => boolean;

/** The shared fake reads a dotted field as a literal key, so a nested filter is applied here. */
const nested = (path: string, value: unknown): Wanted => (doc) =>
  path.split(".").reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], doc) === value;

function recordQuery(query: FakeQuery, name: string, filters: Filter[], wanted: Wanted[] = []): FakeQuery & { count: AnyFn } {
  const run = async () => {
    const docs = ((await query.get()) as unknown as { docs: Snap[] }).docs.filter((d) => wanted.every((w) => w(d.data())));
    return { docs, size: docs.length, empty: docs.length === 0 };
  };
  return {
    ...query,
    where: (field, op, value) =>
      typeof field === "string" && field.includes(".") && op === "=="
        ? recordQuery(query, name, [...filters, [field, op, value]], [...wanted, nested(field, value)])
        : recordQuery(query.where(field, op, value), name, [...filters, [field, op, value]], wanted),
    select: (...names) => recordQuery(query.select(...names), name, [...filters, ["select", names]], wanted),
    get: () => {
      log.push(`${name} query ${show(filters)}`);
      return run();
    },
    count: () => ({
      get: async () => {
        log.push(`${name} count ${show(filters)}`);
        const size = (await run()).size;
        return { data: () => ({ count: size }) };
      },
    }),
  };
}

function recordDoc(doc: FakeDoc): FakeDoc & { rawGet: () => Promise<unknown> } {
  return {
    ...doc,
    rawGet: doc.get,
    get: () => {
      log.push(`${at(doc)} get`);
      return doc.get();
    },
    set: (data, options) => {
      log.push(`${at(doc)} ${setName(options)} ${show(data)}`);
      return doc.set(data, options);
    },
    update: (data) => {
      log.push(`${at(doc)} update ${show(data)}`);
      return doc.update(data);
    },
    delete: () => {
      log.push(`${at(doc)} delete`);
      return doc.delete();
    },
  };
}

Object.assign(init.firestore, {
  collection: (name: string) => {
    const collection = fake.collection(name);
    return {
      ...collection,
      ...recordQuery(collection, name, []),
      doc: (id?: string) => recordDoc(collection.doc(id)),
      add: (data: object) => {
        log.push(`${name} add ${show(data)}`);
        return collection.add(data);
      },
    };
  },
  batch: () => {
    const batch = fake.batch();
    const ops: string[] = [];
    return {
      set: (ref: Ref, data: object, options?: { merge?: boolean }) => {
        ops.push(`${at(ref)} ${setName(options)} ${show(data)}`);
        batch.set(ref, data, options);
      },
      update: (ref: Ref, data: object) => {
        ops.push(`${at(ref)} update ${show(data)}`);
        batch.update(ref, data);
      },
      delete: (ref: Ref) => {
        ops.push(`${at(ref)} delete`);
        batch.delete(ref);
      },
      commit: async () => {
        if (commits.length + 1 === failCommit) {
          failCommit = 0;
          throw new Error("commit refused");
        }
        commits.push([...ops]);
        log.push(`commit of ${ops.length}`);
        await batch.commit();
      },
    };
  },
  runTransaction: (fn: (tx: FakeTx) => Promise<unknown>) =>
    fake.runTransaction((tx) => {
      log.push("transaction");
      return fn({
        get: (ref) => {
          log.push(`tx.get ${at(ref as unknown as Ref)}`);
          const raw = (ref as { rawGet?: () => unknown }).rawGet;
          return tx.get(raw ? { collectionName: ref.collectionName, get: raw } : ref);
        },
        getAll: (...refs) => {
          for (const ref of refs) log.push(`tx.get ${at(ref as unknown as Ref)}`);
          return tx.getAll(
            ...refs.map((ref) => {
              const raw = (ref as { rawGet?: () => unknown }).rawGet;
              return raw ? { collectionName: ref.collectionName, get: raw } : ref;
            })
          );
        },
        set: (ref, data, options) => {
          log.push(`tx.${setName(options)} ${at(ref)} ${show(data)}`);
          tx.set(ref, data, options);
        },
        update: (ref, data) => {
          log.push(`tx.update ${at(ref)} ${show(data)}`);
          tx.update(ref, data);
        },
        delete: (ref) => {
          log.push(`tx.delete ${at(ref)}`);
          tx.delete(ref);
        },
      });
    }),
});

// ── Fakes for what is not Firestore ──

const clerkCalls: string[] = [];
const infoLogs: unknown[][] = [];
const errorLogs: unknown[][] = [];
const deletedUserData: string[] = [];
let created = 0;

Object.assign(logger, {
  info: (...args: unknown[]) => { infoLogs.push(args); },
  warn: () => undefined,
  error: (...args: unknown[]) => { errorLogs.push(args); },
});
Object.assign(init, {
  getClerkClient: (instance: string) =>
    instance !== "prod" ? null : {
      users: {
        getUserList: async () => ({ data: [] }),
        createUser: async () => ({ id: `user_${++created}` }),
        getUser: async (uid: string) => {
          clerkCalls.push(`getUser ${uid}`);
          return { id: uid, publicMetadata: {}, lastSignInAt: null, firstName: "A", lastName: "B", createdAt: 1 };
        },
        updateUserMetadata: async (uid: string) => { clerkCalls.push(`updateUserMetadata ${uid}`); },
        deleteUser: async (uid: string) => { clerkCalls.push(`deleteUser ${uid}`); },
      },
      signInTokens: { createSignInToken: async () => ({ token: "ticket" }) },
    },
});
Object.assign(emailSend, {
  isTransactionalEmailConfigured: () => true,
  sendTransactionalEmail: async () => ({ provider: "resend", id: null, fellBack: false }),
});
Object.assign(suppression, { getActiveSuppressions: async () => [] });
Object.assign(usersModule, { deleteAllUserData: async (uid: string) => { deletedUserData.push(uid); } });
Object.assign(clerkWebhook, { syncSignupToEmailProviders: async () => undefined });

type Callable = { run: (request: unknown) => Promise<unknown> };
const call = (fn: unknown, uid: string, data: unknown = {}) => (fn as Callable).run({ auth: { uid }, data });

const unclaimed = (ageDays: number, extra: object = {}) => ({
  agentSignup: {
    status: "unclaimed", agentName: "Claude Code", email: "jane@site.com",
    createdAt: Date.now() - ageDays * DAY, clerkInstance: "prod", ...extra,
  },
});

beforeEach(() => {
  db.reset();
  log.length = 0;
  commits.length = 0;
  failCommit = 0;
  clerkCalls.length = 0;
  infoLogs.length = 0;
  errorLogs.length = 0;
  deletedUserData.length = 0;
});

// ── The move onto the data modules ──

test("getAgentClaim: no user document is one read and status none", async () => {
  assert.deepEqual(await call(agentSignup.getAgentClaim, "u1"), { success: true, data: { status: "none" } });
  assert.deepEqual(log, ["users/u1 get"]);

  // A user without signup state reads the same.
  db.put("users", "u1", { tier: "free" });
  log.length = 0;
  assert.deepEqual(await call(agentSignup.getAgentClaim, "u1"), { success: true, data: { status: "none" } });
  assert.deepEqual(log, ["users/u1 get"]);
});

test("getAgentClaim: an unclaimed account reads the user, counts checks and lists its channels", async () => {
  const user = unclaimed(1);
  db.put("users", "u1", user);
  db.put("checks", "c1", { userId: "u1", url: "https://a.example" });
  db.put("checks", "c2", { userId: "other", url: "https://b.example" });
  db.put("emailSettings", "u1", { recipients: ["jane@site.com", 7, "ops@site.com"] });
  db.put("webhooks", "w1", { userId: "u1", url: "https://hooks.site.com/x" });
  db.put("webhooks", "w2", { userId: "u1", url: "not a url" });
  db.put("webhooks", "w3", { userId: "other", url: "https://else.example/x" });

  assert.deepEqual(await call(agentSignup.getAgentClaim, "u1"), {
    success: true,
    data: {
      status: "unclaimed", agentName: "Claude Code", email: "jane@site.com", checkCount: 1,
      createdAt: user.agentSignup.createdAt,
      emailRecipients: ["jane@site.com", "ops@site.com"], webhookHosts: ["hooks.site.com", "webhook"],
    },
  });
  assert.deepEqual(log, [
    "users/u1 get",
    'checks count [["userId","==","u1"]]',
    "emailSettings/u1 get",
    'webhooks query [["userId","==","u1"]]',
  ]);
});

test("getAgentClaim: no settings document and no webhooks give empty lists", async () => {
  db.put("users", "u1", unclaimed(1));
  const result = (await call(agentSignup.getAgentClaim, "u1")) as { data: Record<string, unknown> };
  assert.deepEqual(result.data.emailRecipients, []);
  assert.deepEqual(result.data.webhookHosts, []);
});

const usersLines = () => log.filter((line) => line.startsWith("users"));
const signupReq = (ip: string) => ({ body: { email: `jane${ip}@site.com`, agent_name: "Claude Code" }, headers: { "x-forwarded-for": `203.0.113.${ip}` } });

test("signup writes the state with set and merge, once", async () => {
  let status = 0;
  await agentSignup.handleAgentSignup(
    signupReq("1"),
    { status: (n) => ({ json: () => { status = n; } }), set: () => undefined },
    async () => ({ accessToken: "a", refreshToken: "r", expiresIn: 3600 })
  );
  assert.equal(status, 201);
  const uid = `user_${created}`;
  assert.deepEqual(usersLines(), [
    `users/${uid} set(merge) {"agentSignup":{"status":"unclaimed","agentName":"Claude Code","email":"jane1@site.com","createdAt":"<now>","clerkInstance":"prod"},"acquisitionOrigin":"agent_signup"}`,
  ]);
  assert.equal(db.peek("users", uid)?.acquisitionOrigin, "agent_signup");
});

test("signup that fails after the Clerk user rolls back: Clerk delete, then the user document", async () => {
  await assert.rejects(
    agentSignup.handleAgentSignup(
      signupReq("2"),
      { status: () => ({ json: () => undefined }), set: () => undefined },
      async () => { throw new Error("token store down"); }
    ),
    /token store down/
  );
  const uid = `user_${created}`;
  assert.deepEqual(usersLines().map((line) => line.replace(/ \{.*/, "")), [`users/${uid} set(merge)`, `users/${uid} delete`]);
  assert.deepEqual(clerkCalls, [`deleteUser ${uid}`]);
  assert.equal(db.peek("users", uid), undefined);
});

test("claim without agent access: every read and write, in order", async () => {
  db.put("users", "u1", unclaimed(8, { pausedAt: 5 }));
  db.put("checks", "c1", { userId: "u1", agentUnclaimed: true, disabled: true, disabledReason: PAUSED_REASON, disabledAt: 5 });
  db.put("checks", "c2", { userId: "u1", agentUnclaimed: true, disabled: true, disabledReason: "by hand" });
  db.put("webhooks", "w1", { userId: "u1", url: "https://hooks.site.com/x" });
  db.put("webhooks", "w2", { userId: "other", url: "https://else.example/x" });
  db.put("emailSettings", "u1", { recipients: ["agent@bot.example"] });
  db.put("mcp_oauth_tokens", "t1", { userId: "u1", clientId: "agent-signup" });

  assert.deepEqual(await call(agentSignup.claimAgentAccount, "u1", { keepAgentAccess: false }), { success: true });

  assert.deepEqual(log, [
    "users/u1 get",
    'users/u1 set(merge) {"agentSignup":{"status":"claimed","claimedAt":"<now>","termsAcceptedAt":"<now>","keptAgentAccess":false},"onboardingCompletedAt":"<now>"}',
    'mcp_oauth_tokens query [["userId","==","u1"],["clientId","==","agent-signup"]]',
    "commit of 1",
    'webhooks query [["userId","==","u1"]]',
    "commit of 2",
    "transaction",
    "tx.get emailSettings/u1",
    'tx.set(merge) emailSettings/u1 {"userId":"u1","enabled":true,"recipients":["jane@site.com"],"events":["website_down","website_up"],"checkFilter":{"mode":"all"},"updatedAt":"<now>","createdAt":"<now>"}',
    'check_edits add {"settingsUserId":"u1","timestamp":"<now>","expiresAt":"<date>"}',
    'checks query [["userId","==","u1"]]',
    "commit of 2",
    'check_edits add {"checkId":"c1","action":"modified","timestamp":"<now>","expiresAt":"<date>"}',
    'check_edits add {"checkId":"c2","action":"modified","timestamp":"<now>","expiresAt":"<date>"}',
  ]);
  assert.deepEqual(commits, [
    ['mcp_oauth_tokens/t1 update {"revoked":true}'],
    ["webhooks/w1 delete", "emailSettings/u1 delete"],
    [
      'checks/c1 update {"agentUnclaimed":"<DeleteTransform>","disabled":false,"disabledReason":"<DeleteTransform>","disabledAt":"<DeleteTransform>"}',
      'checks/c2 update {"agentUnclaimed":"<DeleteTransform>"}',
    ],
  ]);
  assert.deepEqual(db.ids("webhooks"), ["w2"]);
  assert.deepEqual(db.peek("emailSettings", "u1")?.recipients, ["jane@site.com"]);
  assert.equal((db.peek("users", "u1")?.agentSignup as { status: string; email: string }).status, "claimed");
  // set with merge keeps what the signup stored.
  assert.equal((db.peek("users", "u1")?.agentSignup as { status: string; email: string }).email, "jane@site.com");
});

test("claim: a resumed heartbeat forgets an overdue ping and keeps a fresh one", async () => {
  db.put("users", "u1", unclaimed(8, { pausedAt: 5 }));
  const paused = { userId: "u1", type: "heartbeat", checkFrequency: 60, disabled: true, disabledReason: PAUSED_REASON, disabledAt: 5, status: "online" };
  const fresh = Date.now() - 1_000;
  db.put("checks", "old", { ...paused, lastPingAt: 1, updatedAt: 1 });
  db.put("checks", "fresh", { ...paused, lastPingAt: fresh });
  db.put("checks", "byHand", { ...paused, disabledReason: "by hand", lastPingAt: 1 });
  await call(agentSignup.claimAgentAccount, "u1", { keepAgentAccess: false });
  const stored = (id: string) => db.peek("checks", id) as { disabled: boolean; lastPingAt: number | null; updatedAt: number; status: string };
  assert.deepEqual([stored("old").disabled, stored("old").lastPingAt, stored("old").status], [false, null, "unknown"]);
  assert.ok(stored("old").updatedAt > 1, "the runner needs the moment of the resume");
  assert.deepEqual([stored("fresh").disabled, stored("fresh").lastPingAt, stored("fresh").status], [false, fresh, "online"]);
  assert.deepEqual([stored("byHand").disabled, stored("byHand").lastPingAt, stored("byHand").status], [true, 1, "online"]);
});

test("claim keeping agent access: channels stay, the settings merge keeps what is there", async () => {
  db.put("users", "u1", unclaimed(1));
  db.put("webhooks", "w1", { userId: "u1", url: "https://hooks.site.com/x" });
  db.put("emailSettings", "u1", { recipients: ["Jane@Site.com"], events: ["ssl_error"], checkFilter: { mode: "include" }, createdAt: 3 });

  await call(agentSignup.claimAgentAccount, "u1", { keepAgentAccess: true });

  assert.deepEqual(log, [
    "users/u1 get",
    'users/u1 set(merge) {"agentSignup":{"status":"claimed","claimedAt":"<now>","termsAcceptedAt":"<now>","keptAgentAccess":true},"onboardingCompletedAt":"<now>"}',
    "transaction",
    "tx.get emailSettings/u1",
    'tx.set(merge) emailSettings/u1 {"userId":"u1","enabled":true,"recipients":["Jane@Site.com"],"events":["ssl_error"],"updatedAt":"<now>"}',
    'check_edits add {"settingsUserId":"u1","timestamp":"<now>","expiresAt":"<date>"}',
    'checks query [["userId","==","u1"]]',
  ]);
  assert.deepEqual(commits, []);
  assert.deepEqual(db.ids("webhooks"), ["w1"]);
  assert.equal(db.peek("emailSettings", "u1")?.createdAt, 3);
});

test("claim: not an agent account is refused after one read, a claimed one returns after one read", async () => {
  await assert.rejects(call(agentSignup.claimAgentAccount, "u1"), { code: "not-found", message: "This account wasn't created by an agent" });
  assert.deepEqual(log, ["users/u1 get"]);

  db.put("users", "u1", { agentSignup: { status: "claimed" } });
  log.length = 0;
  assert.deepEqual(await call(agentSignup.claimAgentAccount, "u1"), { success: true });
  assert.deepEqual(log, ["users/u1 get"]);
});

test("checkAgentToken reads the user once", async () => {
  assert.deepEqual(await agentSignup.checkAgentToken("u1"), { allowed: false, unclaimed: false });
  db.put("users", "u1", unclaimed(8, { pausedAt: 5 }));
  assert.deepEqual(await agentSignup.checkAgentToken("u1"), { allowed: false, unclaimed: true });
  assert.deepEqual(log, ["users/u1 get", "users/u1 get"]);
});

test("expiry sweep: pauses at 7 days, deletes at 30, leaves the rest", async () => {
  db.put("users", "young", unclaimed(1));
  db.put("users", "week", unclaimed(8));
  db.put("users", "paused", unclaimed(9, { pausedAt: 5 }));
  db.put("users", "month", unclaimed(31));
  db.put("users", "claimed", { agentSignup: { status: "claimed", createdAt: 1 } });
  db.put("checks", "w1", { userId: "week" });
  db.put("checks", "w2", { userId: "week", disabled: true, disabledReason: "by hand" });
  db.put("checks", "w3", { userId: "week", disabled: false });
  db.put("checks", "m1", { userId: "month" });

  await agentSignup.runAgentSignupExpiry();

  assert.deepEqual(log, [
    'users query [["agentSignup.status","==","unclaimed"]]',
    'checks query [["userId","==","week"]]',
    "commit of 3",
    'check_edits add {"checkId":"w1","action":"modified","timestamp":"<now>","expiresAt":"<date>"}',
    'check_edits add {"checkId":"w3","action":"modified","timestamp":"<now>","expiresAt":"<date>"}',
    'checks query [["userId","==","month"],["select",[]]]',
    'check_edits add {"checkId":"m1","action":"removed","timestamp":"<now>","expiresAt":"<date>"}',
  ]);
  const pause = `{"disabled":true,"disabledReason":"${PAUSED_REASON}","disabledAt":"<now>"}`;
  assert.deepEqual(commits, [[
    `checks/w1 update ${pause}`,
    `checks/w3 update ${pause}`,
    'users/week update {"agentSignup.pausedAt":"<now>"}',
  ]]);
  assert.deepEqual(clerkCalls, ["deleteUser month"]);
  assert.deepEqual(deletedUserData, ["month"]);
  assert.deepEqual(infoLogs, [["Agent signup expiry sweep", { unclaimed: 4, paused: 1, deleted: 1 }]]);
  assert.deepEqual(errorLogs, []);
  assert.equal(db.peek("checks", "w2")?.disabledReason, "by hand");
  assert.equal(db.peek("checks", "w1")?.disabled, true);
});

test("expiry sweep with nobody unclaimed is one query", async () => {
  await agentSignup.runAgentSignupExpiry();
  assert.deepEqual(log, ['users query [["agentSignup.status","==","unclaimed"]]']);
  assert.deepEqual(infoLogs, [["Agent signup expiry sweep", { unclaimed: 0, paused: 0, deleted: 0 }]]);
});
