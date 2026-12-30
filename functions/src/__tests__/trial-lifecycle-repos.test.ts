// reverse-trial.ts, lifecycle.ts and lifecycle-mail.ts read and write users and
// checks through users-repo and checks-repo. These tests run the real jobs
// against an in-memory Firestore that keeps a journal of every read and write,
// in order, and check that journal: the query shapes, the number of reads per
// user, update versus set, and which mail went out. Mail, Clerk and Day3 are
// stubbed: nothing here reaches the network.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk, resetClerk } from "./fake-clerk";

installFakeClerk();

// The trial invite asks Clerk whether the account may still start a trial. The
// shared fake leaves that field out, so it is added here.
const clerkFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const res = await clerkFetch(input);
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.includes("/billing/") || !res.ok) return res;
  return new Response(JSON.stringify({ ...(await res.json()) as object, eligible_for_free_trial: true }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

// One clock for the whole file, so stamps are the same on every run.
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
Date.now = () => NOW;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const emailSend = require("../email-send") as typeof import("../email-send");
const clerkUsers = require("../clerk-users") as typeof import("../clerk-users");
const clerkEntitlement = require("../clerk-entitlement") as typeof import("../clerk-entitlement");
const day3 = require("../day3-sync") as typeof import("../day3-sync");
const env = require("../env") as typeof import("../env");
const { startReverseTrial, runReverseTrialExpiry, loadTrialChecks } = require("../reverse-trial") as typeof import("../reverse-trial");
const { sendReverseTrialReminders, sendTrialInvites } = require("../lifecycle") as typeof import("../lifecycle");
const { sendWelcomeEmail } = require("../lifecycle-mail") as typeof import("../lifecycle-mail");
/* eslint-enable @typescript-eslint/no-require-imports */

type ClerkUserFacts = import("../clerk-users").ClerkUserFacts;
type Entitlement = import("../subscription-tier-policy").Entitlement;
type CoverageUser = import("../alert-coverage").CoverageUser;
type UserCoverage = import("../alert-coverage").UserCoverage;

// ── Stubs: mail, Clerk, Day3 ────────────────────────────────────────────────

const mails: Array<{ to: string; subject: string; idempotencyKey?: string; category: string }> = [];
/** Who Clerk knows, by uid. A uid that is not here is unknown to Clerk. */
const facts = new Map<string, ClerkUserFacts>();
/** What each account pays for. A uid that is not here makes the lookup throw. */
const plans = new Map<string, Entitlement>();
const person = (email: string | null, createdAt: number | null = NOW - 8 * DAY): ClerkUserFacts =>
  ({ email, firstName: "Ada", lastName: null, createdAt, lastSignInAt: null });
const FREE_PLAN: Entitlement = { kind: "known", tier: "free", planKey: "free_user", settled: true };
const PRO_PLAN: Entitlement = { kind: "known", tier: "pro", planKey: "pro", settled: true };

Object.assign(emailSend, {
  isTransactionalEmailConfigured: () => true,
  sendTransactionalEmail: async (input: import("../email-send").TransactionalEmailInput) => {
    mails.push({ to: input.to, subject: input.subject, idempotencyKey: input.idempotencyKey, category: input.category });
    return { provider: "day3", id: "stub", fellBack: false };
  },
});
Object.assign(clerkUsers, {
  fetchClerkUserFacts: async (uids: string[]) =>
    new Map(uids.flatMap((uid) => (facts.has(uid) ? [[uid, facts.get(uid)!] as const] : []))),
  isEligibleForCardTrial: async () => false,
});
Object.assign(clerkEntitlement, {
  fetchEntitlement: async (uid: string) => {
    if (!plans.has(uid)) throw new Error("clerk is down");
    return plans.get(uid)!;
  },
});
Object.assign(day3, { getDay3Contact: async () => ({ ok: false, contact: null, error: "not_found" }) });
Object.assign(env, { getDay3ApiKey: () => "day3_test_key" });

// ── The journal ─────────────────────────────────────────────────────────────

const db = new FakeFirestore();
db.install(firestore);

interface RawRef {
  id: string;
  collectionName: string;
  collection(sub: string): RawQuery;
  get(fields?: string[]): Promise<RawSnap>;
  set(doc: object, options?: { merge?: boolean }): Promise<unknown>;
  update(doc: object): Promise<unknown>;
  delete(): Promise<unknown>;
}
interface RawSnap { id: string; exists: boolean; ref: RawRef; data(): unknown; get(field: string): unknown }
interface RawQuery {
  collectionName: string;
  doc?: (id?: string) => RawRef;
  add?: (doc: object) => Promise<RawRef>;
  where(field: unknown, op: string, value: unknown): RawQuery;
  select(...names: string[]): RawQuery;
  orderBy(...args: unknown[]): RawQuery;
  limit(max: number): RawQuery;
  get(): Promise<{ docs: RawSnap[]; size: number; empty: boolean }>;
}
type Wrapped<T> = T & { raw: T };
interface Writes {
  set(ref: RawRef, doc: object, options?: { merge?: boolean }): void;
  update(ref: RawRef, doc: object): void;
  delete(ref: RawRef): void;
}
interface Tx extends Writes { get(ref: RawRef): Promise<unknown>; getAll(...refs: RawRef[]): Promise<unknown> }
interface Batch extends Writes { commit(): Promise<unknown> }
interface Client {
  collection(name: string): RawQuery;
  doc(path: string): RawRef;
  batch(): Batch;
  runTransaction(fn: (tx: Tx) => Promise<unknown>): Promise<unknown>;
}

/** Every read and write since the last reset, in order. */
const journal: string[] = [];
let afterUsersQuery: (() => void) | null = null;

/** Sentinels (FieldValue.delete and friends) by class name, the rest as JSON. */
const show = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => {
  if (v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype) {
    return `<${(v as object).constructor.name}>`;
  }
  return v;
});
const pathOf = (ref: RawRef) => `${ref.collectionName}/${ref.id}`;
const rawOf = (ref: RawRef): RawRef => (ref as Partial<Wrapped<RawRef>>).raw ?? ref;
const mergeNote = (options?: { merge?: boolean }) => (options?.merge ? " merge" : "");

/**
 * update() reads a dotted key as a path into a map. The shared fake stores it
 * as a field with a dot in its name, so one level of path is resolved here.
 */
function asPaths(stored: Record<string, unknown>, doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    const dot = key.indexOf(".");
    if (dot < 0) {
      out[key] = value;
      continue;
    }
    const top = key.slice(0, dot);
    const map = (out[top] ?? stored[top]) as Record<string, unknown> | undefined;
    out[top] = { ...(map && typeof map === "object" ? map : {}), [key.slice(dot + 1)]: value };
  }
  return out;
}

function wrapRef(ref: RawRef): Wrapped<RawRef> {
  return {
    raw: ref,
    id: ref.id,
    collectionName: ref.collectionName,
    collection: (sub) => wrapQuery(ref.collection(sub), []),
    get: async (fields) => {
      journal.push(`get ${pathOf(ref)}${fields ? ` mask ${fields.join(",")}` : ""}`);
      return wrapSnap(await ref.get(fields));
    },
    set: async (doc, options) => {
      journal.push(`set${mergeNote(options)} ${pathOf(ref)} ${show(doc)}`);
      return ref.set(doc, options);
    },
    update: async (doc) => {
      journal.push(`update ${pathOf(ref)} ${show(doc)}`);
      // The shared fake creates the document. The real client refuses.
      const stored = db.peek(ref.collectionName, ref.id);
      if (!stored) throw new Error(`5 NOT_FOUND: No document to update: ${pathOf(ref)}`);
      return ref.update(asPaths(stored, doc as Record<string, unknown>));
    },
    delete: async () => {
      journal.push(`delete ${pathOf(ref)}`);
      return ref.delete();
    },
  };
}

const wrapSnap = (snap: RawSnap): RawSnap => ({ ...snap, ref: wrapRef(snap.ref) });

function wrapQuery(query: RawQuery, chain: string[]): RawQuery {
  const next = (inner: RawQuery, step: string) => wrapQuery(inner, [...chain, step]);
  return {
    collectionName: query.collectionName,
    ...(query.doc ? { doc: (id?: string) => wrapRef(query.doc!(id)) } : {}),
    ...(query.add ? { add: async (doc: object) => {
      journal.push(`add ${query.collectionName} ${show(doc)}`);
      return wrapRef(await query.add!(doc));
    } } : {}),
    where: (field, op, value) => next(query.where(field, op, value), `where ${String(field)} ${op} ${show(value)}`),
    select: (...names) => next(query.select(...names), `select ${names.join(",")}`),
    orderBy: (...args) => next(query.orderBy(...args), `orderBy ${args.map(String).join(" ")}`),
    limit: (max) => next(query.limit(max), `limit ${max}`),
    get: async () => {
      const snap = await query.get();
      journal.push(`query ${query.collectionName}: ${chain.join(" | ")} -> ${snap.docs.map((d) => d.id).join(",")}`);
      if (query.collectionName === "users" && afterUsersQuery) {
        const run = afterUsersQuery;
        afterUsersQuery = null;
        run();
      }
      return { ...snap, docs: snap.docs.map(wrapSnap) };
    },
  };
}

const wrapWrites = <T extends Writes>(inner: T, tag: string): Writes => ({
  set: (ref, doc, options) => {
    journal.push(`${tag}.set${mergeNote(options)} ${pathOf(ref)} ${show(doc)}`);
    inner.set(rawOf(ref), doc, options);
  },
  update: (ref, doc) => {
    journal.push(`${tag}.update ${pathOf(ref)} ${show(doc)}`);
    inner.update(rawOf(ref), doc);
  },
  delete: (ref) => {
    journal.push(`${tag}.delete ${pathOf(ref)}`);
    inner.delete(rawOf(ref));
  },
});

const client = firestore as unknown as Client;
const fake: Client = {
  collection: client.collection, doc: client.doc, batch: client.batch, runTransaction: client.runTransaction,
};
Object.assign(client, {
  collection: (name: string) => wrapQuery(fake.collection(name), []),
  doc: (path: string) => wrapRef(fake.doc(path)),
  batch: () => {
    const inner = fake.batch();
    return { ...wrapWrites(inner, "batch"), commit: async () => {
      journal.push("batch.commit");
      return inner.commit();
    } };
  },
  runTransaction: (fn: (tx: Tx) => Promise<unknown>) => fake.runTransaction(async (tx) => {
    journal.push("tx.begin");
    const result = await fn({
      ...wrapWrites(tx, "tx"),
      get: (ref) => {
        journal.push(`tx.get ${pathOf(ref)}`);
        return tx.get(rawOf(ref));
      },
      getAll: (...refs) => {
        journal.push(`tx.getAll ${refs.map(pathOf).join(",")}`);
        return tx.getAll(...refs.map(rawOf));
      },
    });
    journal.push("tx.end");
    return result;
  }),
});

/** The journal lines that name this user: its document, its checks query, the query that found it. */
const linesFor = (uid: string) => journal.filter((line) => line.includes(uid));
const user = (uid: string) => db.peek("users", uid);

beforeEach(() => {
  db.reset();
  resetClerk();
  journal.length = 0;
  mails.length = 0;
  facts.clear();
  plans.clear();
  afterUsersQuery = null;
});

// ── reverse-trial.ts: the start ─────────────────────────────────────────────

const SIGNUP = NOW - HOUR;
// The week runs from the moment the webhook is handled, not from the signup.
const STARTED = { reverseTrialStartedAt: NOW, reverseTrialEndsAt: NOW + 7 * DAY, tierUpdatedAt: 0 };

test("start: one transaction, a read and a set with merge on the user document", async () => {
  db.put("users", "u_new", { email: "kept@example.com", tierUpdatedAt: 77 });
  const decision = await startReverseTrial({ uid: "u_new", createdAt: SIGNUP, agentUnclaimed: false });
  assert.ok("start" in decision);
  assert.deepEqual(journal, [
    "tx.begin",
    "tx.get users/u_new",
    `tx.set merge users/u_new ${JSON.stringify(STARTED)}`,
    "tx.end",
  ]);
  assert.deepEqual(user("u_new"), { email: "kept@example.com", ...STARTED });
});

test("start: an account without a user document gets one", async () => {
  await startReverseTrial({ uid: "u_nodoc", createdAt: SIGNUP, agentUnclaimed: false });
  assert.deepEqual(journal, [
    "tx.begin", "tx.get users/u_nodoc", `tx.set merge users/u_nodoc ${JSON.stringify(STARTED)}`, "tx.end",
  ]);
  assert.deepEqual(user("u_nodoc"), STARTED);
});

test("start: a retry, an unclaimed agent account and an unknown signup date read once and write nothing", async () => {
  db.put("users", "u_again", { ...STARTED });
  db.put("users", "u_agent", {});
  assert.deepEqual(await startReverseTrial({ uid: "u_again", createdAt: SIGNUP, agentUnclaimed: false }), { skip: "already_started" });
  assert.deepEqual(await startReverseTrial({ uid: "u_agent", createdAt: SIGNUP, agentUnclaimed: true }), { skip: "agent_unclaimed" });
  assert.deepEqual(await startReverseTrial({ uid: "u_nodate", createdAt: null, agentUnclaimed: false }), { skip: "unknown_signup" });
  assert.deepEqual(journal, [
    "tx.begin", "tx.get users/u_again", "tx.end",
    "tx.begin", "tx.get users/u_agent", "tx.end",
    "tx.begin", "tx.get users/u_nodate", "tx.end",
  ]);
  assert.deepEqual(user("u_agent"), {});
  assert.equal(user("u_nodate"), undefined);
});

// ── reverse-trial.ts: the checks an account used ────────────────────────────

const CHECKS_QUERY = (uid: string, ids: string) =>
  `query checks: where userId == "${uid}" | select url,name,checkFrequency,domainExpiry,checkRegionOverride,disabled | limit 500 -> ${ids}`;

test("loadTrialChecks: one query with the six fields, then the limit, and the same rows as before", async () => {
  db.put("checks", "a", { userId: "u1", url: "https://fast.example.com/x", name: "Fast", checkFrequency: 1, disabled: false });
  db.put("checks", "b", { userId: "u1", name: "  Named only ", checkFrequency: 0, domainExpiry: { enabled: true }, checkRegionOverride: "vps-eu-1" });
  db.put("checks", "c", { userId: "u1", url: "https://off.example.com", checkFrequency: "x", domainExpiry: { enabled: "yes" }, checkRegionOverride: "", disabled: true });
  db.put("checks", "d", { userId: "u2", url: "https://other.example.com" });
  assert.deepEqual(await loadTrialChecks("u1"), [
    { host: "fast.example.com", frequencyMinutes: 1, domainIntel: false, pinnedRegion: false, disabled: false },
    { host: "Named only", frequencyMinutes: 5, domainIntel: true, pinnedRegion: true, disabled: false },
    { host: "off.example.com", frequencyMinutes: 5, domainIntel: false, pinnedRegion: false, disabled: true },
  ]);
  assert.deepEqual(journal, [CHECKS_QUERY("u1", "a,b,c")]);
  assert.deepEqual(await loadTrialChecks("nobody"), []);
});

// ── reverse-trial.ts: the hourly expiry ─────────────────────────────────────

const USERS_QUERY = (ids: string) =>
  `query users: where reverseTrialEndsAt >= ${NOW - 30 * DAY} | where reverseTrialEndsAt <= ${NOW} -> ${ids}`;
const ENDED_STAMP = `update users/UID {"lifecycle.reverseTrialEndedEmailAt":${NOW}}`;
const trial = (endsAt: number, extra: object = {}) => ({
  tier: "nano", tierSource: "reverse_trial", tierUpdatedAt: 5,
  reverseTrialStartedAt: endsAt - 7 * DAY, reverseTrialEndsAt: endsAt, ...extra,
});
const NO_CHANGES = { slowedChecks: 0, pausedChecks: 0, domainIntelOff: 0, regionsReset: 0, freeMaxChecks: 50 };

test("expiry: the window query, and nothing else for trials outside it", async () => {
  db.put("users", "u_running", trial(NOW + DAY));
  db.put("users", "u_long_ago", trial(NOW - 31 * DAY));
  db.put("users", "u_no_trial", { tier: "free" });
  const result = await runReverseTrialExpiry();
  assert.equal(result.examined, 0);
  assert.deepEqual(journal, [USERS_QUERY("")]);
  assert.equal(mails.length, 0);
});

test("expiry to Free: fresh read, checks query, guarded update, second read, mail, stamp by update", async () => {
  db.put("users", "u_free", trial(NOW - HOUR, { lifecycle: { welcomeAt: 1 } }));
  db.put("checks", "f1", { userId: "u_free", url: "https://one.example.com", checkFrequency: 1, disabled: false, createdAt: 1 });
  db.put("checks", "f2", { userId: "u_free", url: "https://two.example.com", checkFrequency: 5, disabled: false, createdAt: 2, domainExpiry: { enabled: true } });
  facts.set("u_free", person("free@example.com"));
  plans.set("u_free", FREE_PLAN);

  const result = await runReverseTrialExpiry();
  assert.deepEqual([result.examined, result.downgraded, result.endedEmails, result.failed], [1, 1, 1, 0]);

  const changes = { ...NO_CHANGES, slowedChecks: 1, domainIntelOff: 1 };
  const lines = linesFor("u_free");
  // Reads and writes of the job's own, in order. What the plan code does in between is not this file's.
  const own = lines.filter((line) => /^(query users|get users|update users|query checks: where userId == "u_free" \| select url,name,checkFrequency)/.test(line)
    || line.includes("reverseTrialChanges"));
  assert.deepEqual(own, [
    USERS_QUERY("u_free"),
    "get users/u_free",
    CHECKS_QUERY("u_free", "f1,f2"),
    `tx.update users/u_free ${JSON.stringify({ reverseTrialExpiredAt: NOW, reverseTrialOutcome: "free", reverseTrialChanges: changes })}`,
    "get users/u_free",
    ENDED_STAMP.replace("UID", "u_free"),
  ]);
  assert.deepEqual(mails.map((m) => [m.to, m.idempotencyKey, m.category]), [["free@example.com", "reverse-trial-ended:u_free", "account"]]);
  // The dotted key was a path: it joined the lifecycle map and left its other stamp alone.
  assert.deepEqual(user("u_free")?.lifecycle, { welcomeAt: 1, reverseTrialEndedEmailAt: NOW });
  assert.equal(Object.keys(user("u_free")!).some((key) => key.includes(".")), false);
  assert.deepEqual([user("u_free")?.tier, user("u_free")?.reverseTrialOutcome, user("u_free")?.reverseTrialChanges], ["free", "free", changes]);
});

test("expiry: an account without an address is stamped all the same, and one Clerk does not know is not", async () => {
  db.put("users", "u_noaddr", trial(NOW - HOUR));
  db.put("users", "u_unknown", trial(NOW - HOUR));
  facts.set("u_noaddr", person(null));
  plans.set("u_noaddr", FREE_PLAN);
  plans.set("u_unknown", FREE_PLAN);
  const result = await runReverseTrialExpiry();
  assert.deepEqual([result.downgraded, result.endedEmails, result.endedEmailsFailed], [2, 0, 1]);
  assert.equal(mails.length, 0);
  assert.deepEqual(user("u_noaddr")?.lifecycle, { reverseTrialEndedEmailAt: NOW });
  assert.equal(user("u_unknown")?.lifecycle, undefined);
  assert.deepEqual(linesFor("u_unknown").filter((line) => /^(get|update) users/.test(line)), ["get users/u_unknown", "get users/u_unknown"]);
});

test("expiry: paying accounts are closed with update and get no mail", async () => {
  db.put("users", "u_converted", trial(NOW - HOUR, { tier: "pro", tierSource: "clerk", reverseTrialConvertedAt: NOW - DAY }));
  db.put("users", "u_paid", trial(NOW - HOUR));
  plans.set("u_paid", PRO_PLAN);
  const result = await runReverseTrialExpiry();
  assert.deepEqual([result.examined, result.keptPaid, result.downgraded], [2, 2, 0]);
  const closed = JSON.stringify({ reverseTrialExpiredAt: NOW, reverseTrialOutcome: "paid" });
  // Already converted: no fresh read and no Clerk lookup, one update.
  assert.deepEqual(linesFor("u_converted"), [USERS_QUERY("u_converted,u_paid"), `update users/u_converted ${closed}`]);
  // The job reads the account first and closes it last. The read in between is the plan code's own.
  const paid = linesFor("u_paid").filter((line) => /^(get|update) users/.test(line));
  assert.deepEqual(paid, ["get users/u_paid", "get users/u_paid", `update users/u_paid ${closed}`]);
  assert.deepEqual([user("u_paid")?.tier, user("u_paid")?.reverseTrialOutcome], ["pro", "paid"]);
  assert.equal(mails.length, 0);
  assert.equal(journal.some((line) => line.startsWith("query checks: where userId == \"u_paid\" | select url,name,checkFrequency")), false);
});

test("expiry: no sure answer from Clerk reads the account once and writes nothing", async () => {
  db.put("users", "u_doubt", trial(NOW - HOUR));
  const before = structuredClone(user("u_doubt"));
  const result = await runReverseTrialExpiry();
  assert.deepEqual([result.examined, result.retried], [1, 1]);
  assert.deepEqual(journal, [USERS_QUERY("u_doubt"), "get users/u_doubt"]);
  assert.deepEqual(user("u_doubt"), before);
});

test("expiry: ended earlier, not mailed yet: one read for the stored changes, the mail, the stamp", async () => {
  const stored = { slowedChecks: 3, pausedChecks: 2, domainIntelOff: 1, regionsReset: 4, freeMaxChecks: 50 };
  db.put("users", "u_owed", trial(NOW - 3 * HOUR, {
    tier: "free", tierSource: "clerk", reverseTrialExpiredAt: NOW - 2 * HOUR, reverseTrialOutcome: "free", reverseTrialChanges: stored,
  }));
  db.put("users", "u_mailed", trial(NOW - 3 * HOUR, {
    tier: "free", tierSource: "clerk", reverseTrialExpiredAt: NOW - 2 * HOUR, reverseTrialOutcome: "free",
    lifecycle: { reverseTrialEndedEmailAt: NOW - HOUR },
  }));
  facts.set("u_owed", person("owed@example.com"));
  facts.set("u_mailed", person("mailed@example.com"));
  const result = await runReverseTrialExpiry();
  assert.deepEqual([result.examined, result.endedEmails, result.downgraded], [2, 1, 0]);
  // The stamped account costs nothing after the query.
  assert.deepEqual(journal.filter((line) => !line.includes("emailSuppressions")), [
    USERS_QUERY("u_owed,u_mailed"),
    "get users/u_owed",
    ENDED_STAMP.replace("UID", "u_owed"),
  ]);
  assert.deepEqual(mails.map((m) => m.to), ["owed@example.com"]);
  assert.deepEqual(user("u_mailed")?.lifecycle, { reverseTrialEndedEmailAt: NOW - HOUR });
});

test("expiry: a user deleted after the query is read once and left alone", async () => {
  db.put("users", "u_gone", trial(NOW - HOUR));
  plans.set("u_gone", FREE_PLAN);
  facts.set("u_gone", person("gone@example.com"));
  afterUsersQuery = () => { db.data.get("users")!.delete("u_gone"); };
  const result = await runReverseTrialExpiry();
  assert.deepEqual(result, { examined: 1, downgraded: 0, keptPaid: 0, retried: 0, failed: 0, endedEmails: 0, endedEmailsFailed: 0 });
  assert.deepEqual(journal, [USERS_QUERY("u_gone"), "get users/u_gone"]);
  assert.equal(user("u_gone"), undefined);
  assert.equal(mails.length, 0);
});

test("expiry: deleted after the query, trial closed before: the second read finds nothing, as before", async () => {
  db.put("users", "u_gone2", trial(NOW - 3 * HOUR, {
    tier: "free", tierSource: "clerk", reverseTrialExpiredAt: NOW - 2 * HOUR, reverseTrialOutcome: "free",
    reverseTrialChanges: { slowedChecks: 9 },
  }));
  facts.set("u_gone2", person("gone2@example.com"));
  afterUsersQuery = () => { db.data.get("users")!.delete("u_gone2"); };
  const result = await runReverseTrialExpiry();
  // The mail goes out with zero changes and the stamp fails on the missing document. Unchanged behaviour.
  assert.deepEqual([result.endedEmails, result.endedEmailsFailed], [0, 1]);
  assert.deepEqual(journal.filter((line) => !line.includes("emailSuppressions")), [
    USERS_QUERY("u_gone2"),
    "get users/u_gone2",
    ENDED_STAMP.replace("UID", "u_gone2"),
  ]);
  assert.equal(user("u_gone2"), undefined);
  assert.equal(mails.length, 1);
});

// ── lifecycle.ts: stamps by update, and the invite's checks query ───────────

const coverageUser = (uid: string, extra: Partial<CoverageUser>): CoverageUser => ({
  userId: uid, tier: "free", subscribedPlanKey: null, onboarding: null,
  lifecycle: {
    firstIncidentEventAt: 0, noChannelNotifiedAt: 0, activationSyncedAt: 0, activationFingerprint: null,
    trialInvite1At: 0, trialInvite2At: 0, reverseTrialReminderAt: 0,
  },
  reverseTrial: { startedAt: 0, endsAt: 0, convertedAt: 0, expiredAt: 0, outcome: null, tierSource: null },
  ...extra,
} as CoverageUser);

test("reverse-trial reminder: the checks query, then the stamp as an update with a dotted path", async () => {
  db.put("users", "u_day5", trial(NOW + DAY, { lifecycle: { welcomeAt: 1 } }));
  db.put("checks", "r1", { userId: "u_day5", url: "https://r.example.com", checkFrequency: 1 });
  const users = new Map([["u_day5", coverageUser("u_day5", {
    tier: "nano",
    reverseTrial: { startedAt: NOW - 6 * DAY, endsAt: NOW + DAY, convertedAt: 0, expiredAt: 0, outcome: null, tierSource: "reverse_trial" },
  })]]);
  plans.set("u_day5", FREE_PLAN);
  const result = await sendReverseTrialReminders({
    dryRun: false, users, facts: new Map([["u_day5", person("day5@example.com")]]), startedAt: NOW,
  });
  assert.deepEqual([result.due, result.sent, result.stampFailed], [1, 1, 0]);
  assert.deepEqual(linesFor("u_day5"), [
    CHECKS_QUERY("u_day5", "r1"),
    `update users/u_day5 {"lifecycle.reverseTrialReminderAt":${NOW}}`,
  ]);
  assert.deepEqual(user("u_day5")?.lifecycle, { welcomeAt: 1, reverseTrialReminderAt: NOW });
  assert.deepEqual(mails.map((m) => m.idempotencyKey), ["reverse-trial-reminder:u_day5"]);
});

test("reverse-trial reminder: a stamp on a missing user document fails and is counted, never created", async () => {
  const users = new Map([["u_nodoc", coverageUser("u_nodoc", {
    tier: "nano",
    reverseTrial: { startedAt: NOW - 6 * DAY, endsAt: NOW + DAY, convertedAt: 0, expiredAt: 0, outcome: null, tierSource: "reverse_trial" },
  })]]);
  plans.set("u_nodoc", FREE_PLAN);
  const result = await sendReverseTrialReminders({
    dryRun: false, users, facts: new Map([["u_nodoc", person("nodoc@example.com")]]), startedAt: NOW,
  });
  assert.deepEqual([result.sent, result.stampFailed], [0, 1]);
  assert.equal(user("u_nodoc"), undefined);
});

test("trial invite: four fields, limit 200, then the stamp as an update", async () => {
  db.put("users", "u_inv", { tier: "free" });
  db.put("checks", "i1", { userId: "u_inv", url: "https://inv.example.com", lastDowntime: 5, disabled: false });
  db.put("checks", "i2", { userId: "u_inv", name: "Paused", disabled: true });
  const result = await sendTrialInvites({
    dryRun: false, limit: 10, startedAt: NOW,
    users: new Map([["u_inv", coverageUser("u_inv", {})]]),
    rows: [{ userId: "u_inv", checkCount: 2 } as UserCoverage],
    facts: new Map([["u_inv", person("inv@example.com", NOW - 4 * DAY)]]),
  });
  assert.deepEqual([result.due, result.invite1Sent, result.failed, result.stampFailed], [1, 1, 0, 0]);
  assert.deepEqual(linesFor("u_inv"), [
    "query checks: where userId == \"u_inv\" | select url,name,lastDowntime,disabled | limit 200 -> i1,i2",
    `update users/u_inv {"lifecycle.trialInvite1At":${NOW}}`,
  ]);
  assert.deepEqual(user("u_inv"), { tier: "free", lifecycle: { trialInvite1At: NOW } });
  assert.deepEqual(mails.map((m) => [m.to, m.idempotencyKey]), [["inv@example.com", "trial-invite1:u_inv"]]);
});

// ── lifecycle-mail.ts: the welcome mail's checks query ──────────────────────

test("welcome: user read, five fields with limit 500, stamp by set with merge", async () => {
  db.put("system_settings", "lifecycle_emails", { welcome: { enabled: true, enabledAt: NOW - DAY } });
  db.put("users", "u_hello", { ...trial(NOW + 7 * DAY), lifecycle: { other: 1 } });
  db.put("checks", "w1", { userId: "u_hello", url: "https://w.example.com", disabled: false, downtimeCount: 2, lastDowntime: 9 });
  const outcome = await sendWelcomeEmail({ uid: "u_hello", email: "hello@example.com", firstName: "Ada", createdAt: NOW - HOUR });
  assert.equal(outcome, "sent");
  assert.deepEqual(linesFor("u_hello"), [
    "get users/u_hello",
    "query checks: where userId == \"u_hello\" | select url,name,disabled,downtimeCount,lastDowntime | limit 500 -> w1",
    `set merge users/u_hello {"lifecycle":{"welcomeAt":${NOW}}}`,
  ]);
  assert.deepEqual(user("u_hello")?.lifecycle, { other: 1, welcomeAt: NOW });
  assert.deepEqual(mails.map((m) => m.idempotencyKey), ["lifecycle-welcome:u_hello"]);
});
