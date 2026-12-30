// The plan cut-back and its restore read and write through the data modules
// (users, checks, webhooks, API keys, SMS settings). This drives every exported
// entry point of plan-enforcement.ts, plan-restore.ts and plan-batches.ts
// against an in-memory Firestore and records each read and write in order:
// collection, filters, method and payload, inside and outside transactions.
//
// The scenarios are also the script for comparing two builds of these files:
// RESULTS holds the full ordered log and the database after every step.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as net from "node:net";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk } from "./fake-clerk";

installFakeClerk();

// Nothing here may reach the network: a socket that is opened throws and is counted.
let socketsOpened = 0;
net.Socket.prototype.connect = function refuse(): never {
  socketsOpened++;
  throw new Error("no network in tests: a socket was opened");
} as never;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { CONFIG } = require("../config") as typeof import("../config");
const logger = require("firebase-functions/logger") as Record<string, unknown>;
const enforcement = require("../plan-enforcement") as typeof import("../plan-enforcement");
const { restorePlanCut } = require("../plan-restore") as typeof import("../plan-restore");
const batches = require("../plan-batches") as typeof import("../plan-batches");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Tier = "free" | "indie" | "nano" | "pro";
interface Ref { collectionName: string; id: string }

// ── Recording ───────────────────────────────────────────────────────────────

const db = new FakeFirestore();
db.install(firestore);

let log: string[] = [];
/** The transaction that queues a write matching this fails when it commits. Once. */
let failOn: RegExp | null = null;
/** Runs once, as the nth transaction of a step begins: someone else changes things between the read and the commit. */
let beforeTx: { nth: number; run: () => void } | null = null;
let txCount = 0;
const failure = (message: string, code?: number) => Object.assign(new Error(message), code === undefined ? {} : { code });

/** JSON with sentinels and other class instances shown by class name. */
const show = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => {
  if (v === undefined) return "<undefined>";
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const name = Object.getPrototypeOf(v)?.constructor?.name;
    if (name && name !== "Object") return `<${name}>`;
  }
  return v;
});

const path = (ref: Ref) => `${ref.collectionName}/${ref.id}`;

type AnyFn = (...args: never[]) => unknown;
type Loose = Record<string, AnyFn> & Ref;

const recordDoc = (ref: Loose): Loose => ({
  ...ref,
  get: async (...args: never[]) => { log.push(`get ${path(ref)}`); return ref.get(...args); },
  set: async (doc: Doc, options?: object) => { log.push(`set ${path(ref)} ${show(doc)} ${show(options ?? null)}`); return ref.set(doc as never, options as never); },
  update: async (doc: Doc) => { log.push(`update ${path(ref)} ${show(doc)}`); return ref.update(doc as never); },
  delete: async () => { log.push(`delete ${path(ref)}`); return ref.delete(); },
} as unknown as Loose);

const recordQuery = (query: Loose, said: string): Loose => ({
  ...query,
  where: (field: unknown, op: string, value: unknown) =>
    recordQuery(query.where(field as never, op as never, value as never) as Loose, `${said} where ${String(field)} ${op} ${show(value)}`),
  select: (...names: string[]) => recordQuery(query.select(...(names as never[])) as Loose, `${said} select ${names.join(",")}`),
  orderBy: (...args: unknown[]) => recordQuery(query.orderBy(...(args as never[])) as Loose, `${said} orderBy ${show(args)}`),
  limit: (max: number) => recordQuery(query.limit(max as never) as Loose, `${said} limit ${max}`),
  get: async () => { log.push(`query ${said}`); return query.get(); },
} as unknown as Loose);

const plainCollection = (firestore.collection as unknown as (name: string) => Loose).bind(firestore);
const plainTransaction = (firestore.runTransaction as unknown as (fn: (tx: Loose) => Promise<unknown>) => Promise<unknown>).bind(firestore);
const plainBatch = (firestore.batch as unknown as () => Loose).bind(firestore);
const plainGetAll = (firestore.getAll as unknown as (...args: unknown[]) => Promise<unknown>).bind(firestore);

Object.assign(firestore, {
  collection: (name: string) => {
    const collection = plainCollection(name);
    return {
      ...recordQuery(collection, name),
      doc: (id?: string) => recordDoc(collection.doc(id as never) as Loose),
      add: async (doc: Doc) => {
        const ref = await collection.add(doc as never) as Ref;
        log.push(`add ${path(ref)} ${show(doc)}`);
        return ref;
      },
    };
  },
  getAll: (...args: Array<Ref | object>) => {
    log.push(`getAll ${args.map((a) => ("collectionName" in a ? path(a) : show(a))).join(" ")}`);
    return plainGetAll(...args);
  },
  batch: () => {
    const batch = plainBatch();
    log.push("batch begin");
    return {
      set: (ref: Ref, doc: Doc, options?: object) => { log.push(`batch.set ${path(ref)} ${show(doc)} ${show(options ?? null)}`); batch.set(ref as never, doc as never, options as never); },
      update: (ref: Ref, doc: Doc) => { log.push(`batch.update ${path(ref)} ${show(doc)}`); batch.update(ref as never, doc as never); },
      delete: (ref: Ref) => { log.push(`batch.delete ${path(ref)}`); batch.delete(ref as never); },
      commit: async () => { log.push("batch commit"); return batch.commit(); },
    };
  },
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    try {
      const result = await plainTransaction(async (tx) => {
        if (beforeTx && ++txCount === beforeTx.nth) { const { run } = beforeTx; beforeTx = null; run(); }
        log.push("tx begin");
        const updated: Ref[] = [];
        let doomed = false;
        const queued = (line: string) => {
          log.push(line);
          if (failOn?.test(line)) { failOn = null; doomed = true; }
        };
        const out = await fn({
          // The fake reads through the reference's own get(): pass the plain one, so a read is logged once.
          get: (ref: Ref) => { log.push(`tx.get ${path(ref)}`); return tx.get(plainCollection(ref.collectionName).doc(ref.id as never) as never); },
          getAll: (...refs: Ref[]) => {
            log.push(`tx.getAll ${refs.map(path).join(" ")}`);
            return tx.getAll(...(refs.map((ref) => plainCollection(ref.collectionName).doc(ref.id as never)) as never[]));
          },
          set: (ref: Ref, doc: Doc, options?: object) => { queued(`tx.set ${path(ref)} ${show(doc)} ${show(options ?? null)}`); tx.set(ref as never, doc as never, options as never); },
          update: (ref: Ref, doc: Doc) => { queued(`tx.update ${path(ref)} ${show(doc)}`); updated.push(ref); tx.update(ref as never, doc as never); },
          delete: (ref: Ref) => { queued(`tx.delete ${path(ref)}`); tx.delete(ref as never); },
        });
        log.push("tx end");
        // The shared fake creates a missing document on update(). Firestore refuses the whole commit.
        const gone = updated.find((ref) => db.peek(ref.collectionName, ref.id) === undefined);
        if (gone) throw failure(`5 NOT_FOUND: No document to update: ${path(gone)}`, 5);
        if (doomed) throw failure("14 UNAVAILABLE: the commit failed");
        return out;
      });
      log.push("tx committed");
      return result;
    } catch (e) {
      log.push(`tx failed ${(e as Error).name}: ${(e as Error).message}`);
      throw e;
    }
  },
});

const realLog = { info: logger.info, warn: logger.warn, error: logger.error };
for (const level of ["info", "warn", "error"] as const) {
  logger[level] = (...args: unknown[]) => { log.push(`log.${level} ${args.map((a) => (typeof a === "string" ? a : show(a))).join(" ")}`); };
}

// One fixed clock: every stamp the code writes is the same in every run.
const NOW = 1_800_000_000_000;
const realNow = Date.now;
Date.now = () => NOW;

after(() => {
  Date.now = realNow;
  Object.assign(logger, realLog);
});

/** The whole database, collections and documents in name order. */
const dump = (): string => show(
  [...db.data.keys()].sort().map((name) => [name, db.ids(name).sort().map((id) => [id, db.peek(name, id)])]),
);

// ── Seeding ─────────────────────────────────────────────────────────────────

const USER = "user_1";
const OTHER = "user_2";

interface Seed {
  tier?: string | null;
  user?: Doc;
  checks?: number;
  webhooks?: number;
  keys?: number;
  pages?: number;
  sms?: Doc | null;
  plain?: boolean;
}

/** An account with a bit of everything the plan code looks at. `plain` leaves out what a plan could cut. */
function seed(uid: string, { tier = "pro", user = {}, checks = 60, webhooks = 12, keys = 12, pages = 6, sms = { enabled: true }, plain = false }: Seed = {}): void {
  if (tier !== null) db.put("users", uid, { tier, ...user });
  for (let i = 0; i < checks; i++) {
    db.put("checks", `${uid}_c${i}`, {
      userId: uid, name: `check ${i}`, createdAt: 1000 + i, userTier: tier, disabled: false,
      checkFrequency: plain ? 10 : i % 4 === 0 ? 0.25 : i % 4 === 1 ? 0.5 : i % 4 === 2 ? 2 : 10,
      ...(plain ? {} : {
        checkRegion: i % 3 === 0 ? "vps-us-1" : "vps-eu-1",
        ...(i % 3 === 0 ? { checkRegionOverride: "vps-us-1" } : {}),
        status: i % 5 === 0 ? "offline" : "online",
        ...(i % 7 === 1 ? { maintenanceMode: true, maintenanceStartedAt: 5, maintenanceExpiresAt: 6, maintenanceDuration: 1, maintenanceReason: "work" } : {}),
        ...(i % 7 === 2 ? { maintenanceScheduledStart: 9, maintenanceScheduledDuration: 1, maintenanceScheduledReason: "later" } : {}),
        ...(i % 7 === 3 ? { maintenanceRecurring: { days: [1], start: 60, duration: 30 } } : {}),
        ...(i % 7 === 4 ? { domainExpiry: { enabled: true, domain: `d${i}.example` } } : {}),
        ...(i % 11 === 5 ? { type: "heartbeat", lastPingAt: 50 } : {}),
        ...(i % 13 === 6 ? { disabled: true, disabledAt: 77, disabledReason: "manual" } : {}),
        ...(i === 9 ? { id: "a stored id that is not the document id" } : {}),
      }),
    });
  }
  for (let i = 0; i < webhooks; i++) {
    db.put("webhooks", `${uid}_w${i}`, {
      userId: uid, url: `https://hook.example/${i}`, createdAt: 2000 + i, updatedAt: 1,
      ...(i === 1 ? { enabled: false } : i === 2 ? {} : { enabled: true }),
      ...(i === 3 ? { id: "stored" } : {}),
    });
  }
  for (let i = 0; i < keys; i++) {
    db.put("apiKeys", `${uid}_k${i}`, {
      userId: uid, hash: `h${i}`, createdAt: 3000 + i,
      ...(i === 1 ? { enabled: false, disabledReason: "revoked", planPausedAt: null } : i === 2 ? {} : { enabled: true }),
    });
  }
  for (let i = 0; i < pages; i++) {
    db.put("status_pages", `${uid}_p${i}`, {
      userId: uid, createdAt: 4000 + i, updatedAt: 1,
      ...(i === 1 ? { enabled: false } : { enabled: true }),
      ...(plain ? {} : {
        ...(i % 2 === 0 ? { branding: { logo: `logo${i}` } } : {}),
        ...(i % 3 === 0 ? { layout: "custom", customLayout: { rows: [i] } } : {}),
        ...(i === 0 ? { customDomain: { hostname: "status.example.com", status: "active" } } : {}),
      }),
    });
  }
  if (!plain && pages > 0) db.put("custom_domains", `${uid}.example.com`, { userId: uid, status: "active" });
  if (sms) db.put("smsSettings", uid, { userId: uid, updatedAt: 1, ...sms });
}

const patch = (collection: string, id: string, fields: Doc) => db.put(collection, id, { ...db.peek(collection, id), ...fields });
const setTier = (tier: string, uid = USER) => patch("users", uid, { tier });
const drop = (collection: string, id: string) => { db.data.get(collection)?.delete(id); };

// ── Scenarios ───────────────────────────────────────────────────────────────

type Step = [name: string, run: () => unknown];
interface Scenario { name: string; seed: () => void; steps: Step[] }

/** A plan change as the webhook handler does it: the tier is stored, then enforced. */
const cut = (tier: Tier, uid = USER): Step => [`store ${tier}, applyTierChange`, () => { setTier(tier, uid); return enforcement.applyTierChange(uid, tier); }];
const back = (tier: Tier, uid = USER): Step => [`store ${tier}, backfillCheckUserTier`, () => { setTier(tier, uid); return enforcement.backfillCheckUserTier(uid, tier); }];
const twice = (step: Step): Step[] => [step, [`${step[0]} (again)`, step[1]]];
const callable = (auth: string | null, data: unknown): Step => [
  `enforcePlanDowngrade as ${auth} with ${show(data)}`,
  () => enforcement.enforcePlanDowngrade.run({ auth: auth ? { uid: auth } : undefined, data } as never),
];

const TIERS: Tier[] = ["free", "indie", "nano", "pro"];
const SCENARIOS: Scenario[] = [];
const scenario = (name: string, seedIt: () => void, steps: Step[]) => { SCENARIOS.push({ name, seed: seedIt, steps }); };

// Every tier to every tier, each run twice, then all the way back, twice.
for (const from of TIERS) {
  for (const to of TIERS) {
    scenario(`${from} to ${to} and back to pro`, () => seed(USER, { tier: from }), [...twice(cut(to)), ...twice(back("pro"))]);
  }
}

scenario("pro to indie with more monitors than indie allows", () => seed(USER, { checks: 105 }), [...twice(cut("indie")), ...twice(back("pro"))]);
scenario("pro to free past one batch of 400 and one chunk of 150", () => seed(USER, { checks: 210 }), [...twice(cut("free")), ...twice(back("pro"))]);
scenario("cut twice (nano, then free), then pro", () => seed(USER), [cut("nano"), cut("free"), ...twice(back("pro"))]);
scenario("cut to free, then indie, nano and pro in turn", () => seed(USER), [cut("free"), cut("indie"), cut("nano"), cut("pro"), back("pro")]);
scenario("cut to free, back by backfill to indie, nano, pro", () => seed(USER), [cut("free"), back("indie"), back("nano"), back("pro")]);

for (const to of TIERS) {
  scenario(`nothing to cut: a small plain account to ${to} and back`, () => seed(USER, { checks: 2, webhooks: 1, keys: 1, pages: 1, sms: null, plain: true }),
    [...twice(cut(to)), ...twice(back("pro"))]);
  scenario(`nothing to cut, but a cut record on the user: to ${to} and back`,
    () => seed(USER, { checks: 2, webhooks: 1, keys: 1, pages: 1, sms: null, plain: true, user: { planCutTier: "free" } }),
    [...twice(cut(to)), ...twice(back("pro"))]);
}

scenario("no SMS settings document", () => seed(USER, { sms: null }), [cut("nano"), cut("free"), back("pro")]);
scenario("SMS settings already off", () => seed(USER, { sms: { enabled: false } }), [cut("nano"), cut("free"), back("pro")]);
scenario("SMS settings without an enabled field", () => seed(USER, { sms: {} }), [cut("nano"), back("pro"), cut("free"), back("pro")]);
scenario("no webhooks, keys or pages", () => seed(USER, { webhooks: 0, keys: 0, pages: 0 }), [cut("free"), back("pro")]);
scenario("no monitors", () => seed(USER, { checks: 0 }), [cut("free"), back("pro")]);

const deleteSome = (): Step => ["documents deleted in between", () => {
  for (const [collection, id] of [
    ["checks", `${USER}_c0`], ["checks", `${USER}_c1`], ["checks", `${USER}_c59`], ["webhooks", `${USER}_w0`], ["webhooks", `${USER}_w11`],
    ["apiKeys", `${USER}_k0`], ["apiKeys", `${USER}_k5`], ["status_pages", `${USER}_p0`], ["smsSettings", USER],
  ]) drop(collection, id);
}];
for (const to of ["free", "indie", "nano"] as const) {
  scenario(`documents deleted between the cut to ${to} and the restore`, () => seed(USER), [cut(to), deleteSome(), ...twice(back("pro"))]);
}
scenario("everything deleted between the cut and the restore", () => seed(USER), [
  cut("free"),
  ["all of it deleted", () => { for (const name of ["checks", "webhooks", "apiKeys", "status_pages", "smsSettings", "custom_domains"]) db.data.delete(name); }],
  ...twice(back("pro")),
]);
scenario("the user document deleted between the cut and the restore", () => seed(USER), [
  cut("free"), ["user deleted", () => drop("users", USER)], ["backfillCheckUserTier pro", () => enforcement.backfillCheckUserTier(USER, "pro")],
  ["restorePlanCut pro", () => restorePlanCut(USER, "pro")],
]);

scenario("documents deleted while the restore runs", () => seed(USER), [
  cut("free"),
  ["store pro, restore with deletes under way", () => {
    setTier("pro");
    db.beforeNextCommitTo("webhooks", async () => { drop("webhooks", `${USER}_w4`); patch("webhooks", `${USER}_w5`, { enabled: true, disabledReason: null }); });
    return enforcement.backfillCheckUserTier(USER, "pro");
  }],
  back("pro"),
]);
scenario("a key revoked while the restore runs", () => seed(USER), [
  cut("free"),
  ["store pro, restore with a revoke under way", () => {
    setTier("pro");
    db.beforeNextCommitTo("apiKeys", async () => patch("apiKeys", `${USER}_k3`, { enabled: false, disabledReason: "revoked", planPausedAt: null }));
    return enforcement.backfillCheckUserTier(USER, "pro");
  }],
]);
scenario("the plan changes while the cut-back runs", () => seed(USER), [
  ["store free, cut with pro stored under way", () => {
    setTier("free");
    db.beforeNextCommitTo("checks", async () => setTier("pro"));
    return enforcement.applyTierChange(USER, "free");
  }],
  back("pro"),
]);
scenario("the plan is gone again while the restore runs", () => seed(USER), [
  cut("free"),
  ["store pro, restore with free stored under way", () => {
    setTier("pro");
    db.beforeNextCommitTo("webhooks", async () => setTier("free"));
    return enforcement.backfillCheckUserTier(USER, "pro");
  }],
  cut("free"), back("pro"),
]);

scenario("what the user changed in between stays theirs", () => seed(USER), [
  cut("free"),
  ["the user edits", () => {
    patch("checks", `${USER}_c0`, { disabled: false, disabledAt: null, disabledReason: null });
    patch("checks", `${USER}_c4`, { disabledAt: 123 });
    patch("checks", `${USER}_c20`, { checkFrequency: 30 });
    patch("checks", `${USER}_c21`, { checkRegion: "vps-us-1" });
    patch("checks", `${USER}_c24`, { checkRegionOverride: "vps-eu-1" });
    patch("checks", `${USER}_c31`, { maintenanceRecurring: { days: [2], start: 1, duration: 1 } });
    patch("checks", `${USER}_c33`, { planCut: "not a record" });
    patch("webhooks", `${USER}_w0`, { enabled: true, disabledReason: null, planPausedAt: null });
    patch("webhooks", `${USER}_w4`, { updatedAt: NOW + 5 });
    patch("webhooks", `${USER}_w6`, { disabledReason: "manual" });
    patch("apiKeys", `${USER}_k3`, { enabled: false, disabledReason: "revoked", planPausedAt: null });
    patch("apiKeys", `${USER}_k4`, { disabledReason: "member_removed" });
    patch("status_pages", `${USER}_p0`, { updatedAt: NOW + 5, branding: { logo: "new" } });
    patch("status_pages", `${USER}_p3`, { layout: "grid-3" });
    patch("smsSettings", USER, { updatedAt: NOW + 5 });
  }],
  ...twice(back("nano")), ...twice(back("pro")),
]);

// Cut records written by hand, as an older cut-back could have left them.
const seedRecords = (tier: string) => () => {
  seed(USER, { tier, user: { planCutTier: "free" }, checks: 8, webhooks: 4, keys: 4, pages: 3, sms: { enabled: false, disabledReason: "plan_downgrade", planPausedAt: 500 } });
  patch("checks", `${USER}_c0`, { checkFrequency: 5, checkRegion: "vps-eu-1", planCut: { speed: { from: 0.25, to: 5 }, region: { from: "vps-us-1", to: "vps-eu-1" } } });
  patch("checks", `${USER}_c1`, { disabled: true, disabledAt: 500, disabledReason: "plan_downgrade", planCut: { pausedAt: 500 } });
  patch("checks", `${USER}_c2`, { disabled: true, disabledAt: 500, disabledReason: "plan_downgrade", type: "heartbeat", lastPingAt: 10, planCut: { pausedAt: 500 } });
  patch("checks", `${USER}_c3`, { maintenanceRecurring: null, planCut: { recurring: { days: [1], start: 60, duration: 30 } } });
  patch("checks", `${USER}_c4`, { domainExpiry: { enabled: false, domain: "d4.example" }, planCut: { domainIntel: true } });
  patch("checks", `${USER}_c5`, { planCut: {} });
  patch("checks", `${USER}_c6`, { planCut: { speed: "nonsense", pausedAt: -1 } });
  patch("webhooks", `${USER}_w0`, { enabled: false, disabledReason: "plan_downgrade", planPausedAt: 500 });
  patch("webhooks", `${USER}_w3`, { enabled: false, disabledReason: "plan_downgrade", planPausedAt: 500, updatedAt: 900 });
  patch("apiKeys", `${USER}_k0`, { enabled: false, disabledReason: "plan_downgrade", planPausedAt: 500 });
  patch("apiKeys", `${USER}_k3`, { enabled: false, disabledReason: "plan_downgrade" });
  patch("status_pages", `${USER}_p0`, { enabled: false, disabledReason: "plan_downgrade", planPausedAt: 500, branding: null, planCut: { branding: { logo: "old" }, layout: "custom", customLayout: { rows: [1] } }, layout: "grid-2", customLayout: null });
  patch("status_pages", `${USER}_p2`, { enabled: false, disabledReason: "plan_downgrade", planPausedAt: 500 });
};
for (const tier of TIERS) {
  scenario(`hand-written cut records, restorePlanCut on ${tier}`, seedRecords(tier), twice([`restorePlanCut ${tier}`, () => restorePlanCut(USER, tier)]));
  scenario(`hand-written cut records, backfillCheckUserTier on ${tier}`, seedRecords(tier), twice([`backfillCheckUserTier ${tier}`, () => enforcement.backfillCheckUserTier(USER, tier)]));
}
scenario("restorePlanCut for a plan that is not the stored one", seedRecords("free"), [["restorePlanCut pro", () => restorePlanCut(USER, "pro")]]);
scenario("restorePlanCut with no user document", () => seed(USER, { tier: null }), [["restorePlanCut pro", () => restorePlanCut(USER, "pro")]]);

// The entry points one by one, on an account of every tier.
for (const tier of TIERS) {
  scenario(`handlePlanDowngrade on ${tier}`, () => seed(USER, { tier }), twice(["handlePlanDowngrade", () => enforcement.handlePlanDowngrade(USER)]));
  scenario(`handleProToFreeDowngrade on ${tier}`, () => seed(USER, { tier }), twice(["handleProToFreeDowngrade", () => enforcement.handleProToFreeDowngrade(USER)]));
  scenario(`handleProToNanoDowngrade on ${tier}`, () => seed(USER, { tier }), twice(["handleProToNanoDowngrade", () => enforcement.handleProToNanoDowngrade(USER)]));
  scenario(`handleScaleToNanoDowngrade on ${tier}`, () => seed(USER, { tier }), twice(["handleScaleToNanoDowngrade", () => enforcement.handleScaleToNanoDowngrade(USER)]));
  for (const to of TIERS) {
    scenario(`enforceTierCeiling ${to} on ${tier}`, () => seed(USER, { tier }), twice([`enforceTierCeiling ${to}`, () => enforcement.enforceTierCeiling(USER, to)]));
  }
  scenario(`backfillCheckUserTier ${tier} with nothing cut`, () => seed(USER, { tier, checks: 5 }), twice([`backfillCheckUserTier ${tier}`, () => enforcement.backfillCheckUserTier(USER, tier)]));
}

scenario("on hold: nothing is cut", () => seed(USER, { tier: "free", user: { planHoldUntil: NOW + 1000 } }), [
  ["applyTierChange free", () => enforcement.applyTierChange(USER, "free")],
  ["enforceTierCeiling nano", () => enforcement.enforceTierCeiling(USER, "nano")],
  callable("admin", { userId: USER }),
]);
scenario("a hold that has ended", () => seed(USER, { tier: "free", user: { planHoldUntil: NOW - 1000 } }), [cut("free"), back("pro")]);
scenario("no user document", () => seed(USER, { tier: null }), [
  ["applyTierChange free", () => enforcement.applyTierChange(USER, "free")],
  ["applyTierChange nano", () => enforcement.applyTierChange(USER, "nano")],
  ["backfillCheckUserTier pro", () => enforcement.backfillCheckUserTier(USER, "pro")],
]);
scenario("a stored tier we cannot read", () => seed(USER, { tier: "gold" }), [
  ["applyTierChange free", () => enforcement.applyTierChange(USER, "free")],
  ["backfillCheckUserTier pro", () => enforcement.backfillCheckUserTier(USER, "pro")],
]);
for (const legacy of ["agency", "scale", "premium"]) {
  scenario(`legacy stored tier ${legacy}`, () => seed(USER, { tier: legacy }), [
    ["applyTierChange nano", () => enforcement.applyTierChange(USER, "nano")],
    ["applyTierChange free", () => enforcement.applyTierChange(USER, "free")],
    ["backfillCheckUserTier nano", () => enforcement.backfillCheckUserTier(USER, "nano")],
    ["backfillCheckUserTier pro", () => enforcement.backfillCheckUserTier(USER, "pro")],
  ]);
}
scenario("a legacy cut record on the user", () => seed(USER, { tier: "nano", user: { planCutTier: "premium" } }), [cut("free"), back("pro")]);

scenario("two accounts: only the one that changed is touched", () => { seed(USER); seed(OTHER, { tier: "nano" }); }, [
  cut("free"), cut("free", OTHER), back("pro"), back("nano", OTHER),
]);

scenario("the admin callable", () => {
  seed(USER);
  db.put("users", "admin", { tier: "free", admin: true });
  db.put("users", "member", { tier: "pro" });
  db.put("users", "almost", { tier: "pro", admin: "true" });
}, [
  callable(null, { userId: USER }),
  callable("member", { userId: USER }),
  callable("almost", { userId: USER }),
  callable("nobody", { userId: USER }),
  callable("admin", null),
  callable("admin", {}),
  callable("admin", { userId: 7 }),
  callable("admin", { userId: USER }),
  ["store free", () => setTier("free")],
  ...twice(callable("admin", { userId: USER })),
  callable("admin", { userId: "nobody" }),
  back("pro"),
]);

// One under the monitor cap, exactly at it, one over it. Every monitor is running.
for (const to of ["free", "indie", "nano"] as const) {
  const cap = CONFIG.getTierLimits(to).maxChecks;
  for (const count of [cap - 1, cap, cap + 1]) {
    scenario(`${count} running monitors cut to ${to}`, () => seed(USER, { checks: count, plain: true }), [...twice(cut(to)), ...twice(back("pro"))]);
    scenario(`${count} running monitors, enforceTierCeiling ${to}`, () => seed(USER, { tier: to, checks: count, plain: true }),
      twice([`enforceTierCeiling ${to}`, () => enforcement.enforceTierCeiling(USER, to)]));
  }
}

// Writes that fail part of the way.
const failing = (name: string, pattern: RegExp, tier: Tier, run: () => unknown): Step => [name, () => { setTier(tier); failOn = pattern; return run(); }];
scenario("the cut to free fails in its second batch", () => seed(USER, { checks: 210 }), [
  failing("store free, applyTierChange with a failing commit", /^tx\.update checks\/user_1_c205 /, "free", () => enforcement.applyTierChange(USER, "free")),
  cut("free"), ...twice(back("pro")),
]);
scenario("the cut to free fails in its first batch", () => seed(USER, { checks: 210 }), [
  failing("store free, handlePlanDowngrade with a failing commit", /^tx\.update checks\/user_1_c3 /, "free", () => enforcement.handlePlanDowngrade(USER)),
  cut("free"), back("pro"),
]);
scenario("the cut to nano fails on the webhooks", () => seed(USER, { webhooks: 14 }), [
  failing("store nano, applyTierChange with a failing commit", /^tx\.update webhooks\//, "nano", () => enforcement.applyTierChange(USER, "nano")),
  cut("nano"), back("pro"),
]);
scenario("the cut to indie fails on the keys", () => seed(USER), [
  failing("store indie, enforceTierCeiling with a failing commit", /^tx\.update apiKeys\//, "indie", () => enforcement.enforceTierCeiling(USER, "indie")),
  cut("indie"), back("pro"),
]);
scenario("a monitor deleted while the cut-back commits", () => seed(USER), [
  ["store free, cut with a delete under way", () => {
    setTier("free");
    // The first transaction records the cut, the second one is the batch.
    beforeTx = { nth: 2, run: () => drop("checks", `${USER}_c3`) };
    return enforcement.applyTierChange(USER, "free");
  }],
  cut("free"), back("pro"),
]);
scenario("the backfill fails in its second batch", () => seed(USER, { tier: "free", checks: 450, plain: true }), [
  failing("store pro, backfillCheckUserTier with a failing commit", /^tx\.update checks\/user_1_c420 /, "pro", () => enforcement.backfillCheckUserTier(USER, "pro")),
  ...twice(back("pro")),
]);
for (const [what, pattern] of [
  ["the second chunk of monitors", /^tx\.update checks\/user_1_c200 \{.*planCut/],
  ["the webhooks", /^tx\.update webhooks\//],
  ["the status pages", /^tx\.update status_pages\//],
  ["the keys", /^tx\.update apiKeys\//],
  ["the SMS settings", /^tx\.update smsSettings\//],
  ["the user document", /^tx\.update users\/user_1 \{"planCutTier"/],
] as const) {
  scenario(`the restore fails on ${what}`, () => seed(USER, { checks: 210 }), [
    cut("free"),
    failing("store pro, backfillCheckUserTier with a failing commit", pattern, "pro", () => enforcement.backfillCheckUserTier(USER, "pro")),
    ...twice(back("pro")),
  ]);
}

// plan-batches.ts by itself.
scenario("runGuarded and requireStoredTier", () => seed(USER, { checks: 1 }), [
  ["the work sees the user document", () => batches.runGuarded(USER, () => undefined, (_tx, userDoc) => ({ userDoc }))],
  ["no user document", () => batches.runGuarded("nobody", (userDoc) => { log.push(`guard saw ${show(userDoc)}`); }, (_tx, userDoc) => ({ userDoc: userDoc ?? "none" }))],
  ["accepted tier", () => batches.runGuarded(USER, batches.requireStoredTier((stored) => stored === "pro"), (tx) => {
    batches.addCheckEdit(tx, `${USER}_c0`);
    return "done";
  })],
  ["refused tier", () => batches.runGuarded(USER, batches.requireStoredTier((stored) => stored === "free"), () => "never")],
  ["unknown account", () => batches.runGuarded("nobody", batches.requireStoredTier(() => true), () => "never")],
]);
scenario("the guarded batcher", () => seed(USER, { checks: 250, webhooks: 3, keys: 0, pages: 0 }), [
  ["nothing added", () => batches.createGuardedBatcher(() => undefined).commit("empty", USER)],
  ["past 400: the pair of a check stays together", () => {
    const batcher = batches.createGuardedBatcher(batches.requireStoredTier((stored) => stored === "pro"));
    for (let i = 0; i < 3; i++) batcher.add(plainCollection("webhooks").doc(`${USER}_w${i}` as never) as never, { note: i });
    for (let i = 0; i < 250; i++) batcher.addCheck(plainCollection("checks").doc(`${USER}_c${i}` as never) as never, { note: i });
    batcher.add(plainCollection("users").doc(USER as never) as never, { noted: true });
    return batcher.commit("many", USER);
  }],
  ["stopped by the guard", () => {
    const batcher = batches.createGuardedBatcher(batches.requireStoredTier((stored) => stored === "free"));
    batcher.add(plainCollection("webhooks").doc(`${USER}_w0` as never) as never, { note: "never" });
    return batcher.commit("refused", USER);
  }],
]);

// ── Running ─────────────────────────────────────────────────────────────────

interface StepResult { step: string; outcome: string; log: string[]; state: string }
interface ScenarioResult { name: string; steps: StepResult[] }

async function play({ name, seed: seedIt, steps }: Scenario): Promise<ScenarioResult> {
  db.reset();
  failOn = null;
  beforeTx = null;
  // The fake keeps counting its generated ids over a reset: start each scenario from the same number.
  (db as unknown as { nextId: number }).nextId = 1;
  seedIt();
  const results: StepResult[] = [];
  for (const [step, run] of steps) {
    log = [];
    txCount = 0;
    let outcome: string;
    try {
      outcome = `returned ${show(await run())}`;
    } catch (e) {
      const error = e as Error & { code?: string };
      outcome = `threw ${error.name}${error.code ? ` (${error.code})` : ""}: ${error.message}`;
    }
    results.push({ step, outcome, log, state: dump() });
  }
  return { name, steps: results };
}

/** Every scenario, played once. Read by the script that compares two builds. */
export const RESULTS: ScenarioResult[] = [];
const byName = (name: string): ScenarioResult => {
  const found = RESULTS.find((r) => r.name === name);
  assert.ok(found, `no scenario called "${name}"`);
  return found;
};
const stepLog = (name: string, step: number): string[] => byName(name).steps[step].log;
/** One collection as it was stored after a step: id and document, in id order. */
const stored = (name: string, step: number, collection: string): Array<[string, Doc]> =>
  (JSON.parse(byName(name).steps[step].state) as Array<[string, Array<[string, Doc]>]>).find(([c]) => c === collection)?.[1] ?? [];

test("every scenario plays, and plays the same a second time", async () => {
  for (const one of SCENARIOS) {
    const first = await play(one);
    assert.deepEqual(await play(one), first, one.name);
    RESULTS.push(first);
  }
  assert.equal(new Set(SCENARIOS.map((s) => s.name)).size, SCENARIOS.length);
});

test("every transaction reads the account first, and nothing else reads or writes inside it before that", () => {
  let transactions = 0;
  for (const { name, steps } of RESULTS) {
    for (const { log: lines } of steps) {
      lines.forEach((line, i) => {
        if (line !== "tx begin") return;
        transactions++;
        assert.match(lines[i + 1], /^tx\.get users\/(user_1|user_2|nobody)$/, name);
      });
      const inside = lines.filter((line) => line.startsWith("tx.get "));
      assert.ok(inside.every((line) => line.startsWith("tx.get users/")), name);
    }
  }
  assert.ok(transactions > 500);
});

test("the cut to Free reads each collection once, by owner, and nothing by field mask", () => {
  const reads = stepLog("pro to free and back to pro", 0).filter((line) => /^(query|get) /.test(line));
  assert.deepEqual(reads, [
    `query checks where userId == "user_1"`,
    `query apiKeys where userId == "user_1"`,
    `query webhooks where userId == "user_1"`,
    `query status_pages where userId == "user_1"`,
    `get smsSettings/user_1`,
    `query status_pages where userId == "user_1"`,
    `query custom_domains where userId == "user_1"`,
    `query status_pages where userId == "user_1"`,
  ]);
});

test("the cut to Free writes in one guarded batch: checks, keys, webhooks, pages, SMS, then the user", () => {
  const lines = stepLog("pro to free and back to pro", 0);
  const off = `{"enabled":false,"disabledReason":"plan_downgrade","planPausedAt":${NOW}}`;
  // The first transaction only records the tier the account is cut to.
  assert.deepEqual(lines.slice(0, 5), ["tx begin", "tx.get users/user_1", `tx.update users/user_1 {"planCutTier":"free"}`, "tx end", "tx committed"]);
  const main = lines.slice(lines.indexOf("tx begin", 5), lines.indexOf("tx end", 5));
  const others = main.filter((line) => !line.startsWith("tx.update checks/") && !line.startsWith("tx.set check_edits/"));
  assert.deepEqual(others, [
    "tx begin",
    "tx.get users/user_1",
    // 11 keys are on (one is revoked), Free keeps the newest one. A key with no `enabled` field counts as on.
    ...[0, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => `tx.update apiKeys/user_1_k${i} ${off}`),
    ...[0, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => `tx.update webhooks/user_1_w${i} ${off}`),
    // Pages: the newest stays, and the one that was off already gets its reason.
    ...[4, 3, 2, 0].map((i) => `tx.update status_pages/user_1_p${i} ${off}`),
    `tx.update status_pages/user_1_p1 {"disabledReason":"plan_downgrade"}`,
    `tx.update smsSettings/user_1 ${off}`,
    `tx.update users/user_1 {"downgradedAt":"<ServerTimestampTransform>"}`,
  ]);
  // Every check is followed by its note to the runners, in the same commit.
  const checks = main.filter((line) => line.startsWith("tx.update checks/") || line.startsWith("tx.set check_edits/"));
  assert.equal(checks.length, 120);
  checks.forEach((line, i) => assert.ok(line.startsWith(i % 2 === 0 ? `tx.update checks/user_1_c${i / 2} ` : "tx.set check_edits/"), line));
  // Webhooks and SMS went off: the runners are told to drop their cached settings, after the commit.
  assert.ok(lines.includes(`add check_edits/auto61 {"settingsUserId":"user_1","timestamp":${NOW},"expiresAt":"${new Date(NOW + 3600000).toISOString()}"}`));
});

test("a smaller paid plan asks for the enabled webhooks and keys only", () => {
  const reads = stepLog("pro to nano and back to pro", 0).filter((line) => /^(query|get) /.test(line));
  assert.deepEqual(reads, [
    `query checks where userId == "user_1"`,
    `query checks where userId == "user_1" where disabled == false`,
    `query webhooks where userId == "user_1" where enabled == true`,
    `query status_pages where userId == "user_1"`,
    `query apiKeys where userId == "user_1" where enabled == true`,
    `get smsSettings/user_1`,
    `query status_pages where userId == "user_1"`,
    `query custom_domains where userId == "user_1"`,
    // applyTierChange then looks for an older, deeper cut to put back.
    `get users/user_1`,
  ]);
  // Ten webhooks carry `enabled: true`: exactly Nano's cap, so none goes, and the one without the field is not counted.
  assert.ok(!stepLog("pro to nano and back to pro", 0).some((line) => line.startsWith("tx.update webhooks/")));
});

test("a plan without API keys left switches every key off that is not off already", () => {
  const lines = stepLog("pro to indie and back to pro", 0);
  const keys = lines.filter((line) => line.startsWith("tx.update apiKeys/")).map((line) => line.split(" ")[1]);
  // Ten carry `enabled: true`, Indie keeps the newest three.
  assert.deepEqual(keys, [0, 3, 4, 5, 6, 7, 8].map((i) => `apiKeys/user_1_k${i}`));
  assert.ok(lines.includes(`query apiKeys where userId == "user_1" where enabled == true`));
});

test("the restore reads by owner, reads again inside each transaction, and ends on the user document", () => {
  const lines = stepLog("pro to free and back to pro", 2);
  assert.deepEqual(lines.filter((line) => /^(query|get) /.test(line)), [
    `query checks where userId == "user_1"`,
    `get users/user_1`,
    `query checks where userId == "user_1"`,
    `query webhooks where userId == "user_1"`,
    `query status_pages where userId == "user_1"`,
    `query apiKeys where userId == "user_1"`,
    `get smsSettings/user_1`,
  ]);
  const on = `{"enabled":true,"disabledReason":null,"planPausedAt":null}`;
  const reread = lines.filter((line) => line.startsWith("tx.getAll ")).map((line) => line.slice("tx.getAll ".length).split(" "));
  assert.deepEqual(reread.slice(1), [
    // Newest first.
    [10, 9, 8, 7, 6, 5, 4, 3, 2, 0].map((i) => `webhooks/user_1_w${i}`),
    [4, 3, 2, 0].map((i) => `status_pages/user_1_p${i}`),
    [10, 9, 8, 7, 6, 5, 4, 3, 2, 0].map((i) => `apiKeys/user_1_k${i}`),
    [0, 1, 2, 3, 4, 5].map((i) => `status_pages/user_1_p${i}`).filter((id) => /p[0234]$/.test(id)),
    ["smsSettings/user_1"],
  ]);
  // Only the checks that carry a record, in the order the query gave them.
  const recorded = stored("pro to free and back to pro", 1, "checks").filter(([, doc]) => doc.planCut).map(([id]) => `checks/${id}`);
  // 53 carry a record. Four of them hold nothing to put back and only lose the record: 49 count as changed.
  assert.equal(recorded.length, 53);
  assert.deepEqual([...reread[0]].sort(), [...recorded].sort());
  const number = (ref: string) => Number(ref.split("_c")[1]);
  assert.deepEqual(reread[0], [...reread[0]].sort((a, b) => number(a) - number(b)));
  assert.equal(lines.filter((line) => line.endsWith(on)).length, 25);
  assert.deepEqual(lines.slice(-7, -2), ["tx begin", "tx.get users/user_1", `tx.update users/user_1 {"planCutTier":null}`, "tx end", "tx committed"]);
  assert.match(lines[lines.length - 2], /^add check_edits\/auto\d+ \{"settingsUserId":"user_1"/);
  assert.equal(lines[lines.length - 1],
    `log.info [plan-restore] put back what an earlier cut-back changed for user_1 {"tier":"pro","checksChanged":49,"checksResumed":5,"webhooks":10,"statusPages":4,"apiKeys":10,"sms":1,"left":false}`);
});

test("a repeated restore finds nothing to do and writes nothing", () => {
  const lines = stepLog("pro to free and back to pro", 3);
  assert.deepEqual(lines, [`query checks where userId == "user_1"`, `get users/user_1`]);
});

test("documents deleted since the cut are read again and skipped, never written", () => {
  const { steps } = byName("documents deleted between the cut to free and the restore");
  const lines = steps[2].log;
  for (const gone of ["checks/user_1_c0", "checks/user_1_c1", "checks/user_1_c59", "webhooks/user_1_w0", "webhooks/user_1_w11", "apiKeys/user_1_k0", "apiKeys/user_1_k5", "status_pages/user_1_p0", "smsSettings/user_1"]) {
    assert.ok(!lines.some((line) => line.startsWith(`tx.update ${gone} `)), gone);
  }
  assert.ok(!stored("documents deleted between the cut to free and the restore", 2, "checks").some(([id]) => id === "user_1_c0"));
  assert.equal(stored("documents deleted between the cut to free and the restore", 2, "smsSettings").length, 0);
  assert.match(steps[2].outcome, /^returned /);
});

test("a hold, a better stored plan and a missing account stop the cut before anything is read or written", () => {
  for (const [name, step, error] of [
    ["on hold: nothing is cut", 0, "PlanHoldError"],
    ["on hold: nothing is cut", 1, "PlanHoldError"],
    ["no user document", 0, "PlanChangedError"],
    ["a stored tier we cannot read", 0, "PlanChangedError"],
    ["pro to free and back to pro", 1, ""],
  ] as const) {
    const { log: lines, outcome } = byName(name).steps[step];
    if (!error) { assert.match(outcome, /^returned/); continue; }
    assert.ok(outcome.startsWith(`threw ${error}`), outcome);
    assert.deepEqual(lines.slice(0, 2), ["tx begin", "tx.get users/user_1"]);
    assert.equal(lines.length, 3);
    assert.ok(lines[2].startsWith(`tx failed ${error}`));
  }
});

test("the admin callable reads the caller's document and nothing else until it is an admin", () => {
  const { steps } = byName("the admin callable");
  assert.deepEqual(steps.slice(0, 7).map((s) => [s.outcome, s.log]), [
    ["threw Error (unauthenticated): Authentication required", []],
    ["threw Error (permission-denied): Admin access required", ["get users/member"]],
    ["threw Error (permission-denied): Admin access required", ["get users/almost"]],
    ["threw Error (permission-denied): Admin access required", ["get users/nobody"]],
    ["threw Error (invalid-argument): userId is required", ["get users/admin"]],
    ["threw Error (invalid-argument): userId is required", ["get users/admin"]],
    ["threw Error (invalid-argument): userId is required", ["get users/admin"]],
  ]);
  // Pro is stored: the cut to Free is refused, as a failed precondition.
  assert.equal(steps[7].outcome, "threw Error (failed-precondition): Stopped: the stored plan is now pro");
  assert.match(steps[9].outcome, /^returned \{"success":true,"result":\{"elapsed":0,"checksDisabled":5,/);
  assert.equal(steps[11].outcome, "threw Error (failed-precondition): Stopped: the stored plan is now unknown");
});

test("the guarded batcher: 400 writes to a transaction, a check and its note never apart, the label in the error line", () => {
  const { steps } = byName("the guarded batcher");
  assert.deepEqual([steps[0].outcome, steps[0].log], ["returned 0", []]);
  assert.equal(steps[1].outcome, "returned 2");
  const sizes: number[] = [];
  for (const line of steps[1].log) {
    if (line === "tx begin") sizes.push(0);
    else if (/^tx\.(update|set) /.test(line)) sizes[sizes.length - 1]++;
  }
  // 3 webhooks and 198 checks with their notes come to 399: the next pair would pass 400.
  assert.deepEqual(sizes, [399, 105]);
  assert.equal(steps[2].outcome, "threw PlanChangedError: Stopped: the stored plan is now pro");
  assert.equal(steps[2].log[steps[2].log.length - 1],
    `log.error [plan-enforcement] refused batch 1/1 failed for user_1 {"error":"Stopped: the stored plan is now pro"}`);
});

test("another account's documents are never read by id or written", () => {
  const { steps } = byName("two accounts: only the one that changed is touched");
  for (const [i, own] of [[0, "user_1"], [1, "user_2"], [2, "user_1"], [3, "user_2"]] as const) {
    const foreign = own === "user_1" ? "user_2" : "user_1";
    assert.ok(steps[i].log.length > 10);
    assert.ok(!steps[i].log.some((line) => line.includes(foreign)), `step ${i}`);
  }
});

test("the monitor cap: under it and at it nothing is paused, one over it pauses the oldest only", () => {
  for (const to of ["free", "indie", "nano"] as const) {
    const cap = CONFIG.getTierLimits(to).maxChecks;
    for (const entry of ["cut to", "enforceTierCeiling"] as const) {
      for (const count of [cap - 1, cap, cap + 1]) {
        const name = entry === "cut to" ? `${count} running monitors cut to ${to}` : `${count} running monitors, enforceTierCeiling ${to}`;
        const paused = stepLog(name, 0).filter((line) => line.startsWith("tx.update checks/") && line.includes(`"disabled":true`)).map((line) => line.split(" ")[1]);
        assert.deepEqual(paused, count > cap ? ["checks/user_1_c0"] : [], name);
        assert.equal(stored(name, 0, "checks").filter(([, doc]) => doc.disabled === true).length, count > cap ? 1 : 0, name);
        // The same call again pauses nothing more.
        assert.ok(!stepLog(name, 1).some((line) => line.includes(`"disabled":true`)), name);
      }
    }
    // The better plan brings the paused one back.
    const over = `${cap + 1} running monitors cut to ${to}`;
    assert.equal(stored(over, 2, "checks").filter(([, doc]) => doc.disabled === true).length, 0, over);
  }
});

test("a commit that fails stops the work there: earlier batches stay, later ones are never tried, and a second run finishes", () => {
  const second = byName("the cut to free fails in its second batch").steps;
  assert.equal(second[0].outcome, "threw Error: 14 UNAVAILABLE: the commit failed");
  const lines = second[0].log;
  assert.equal(lines.filter((line) => line === "tx committed").length, 2);
  assert.deepEqual(lines.slice(-2), [
    "tx failed Error: 14 UNAVAILABLE: the commit failed",
    `log.error [plan-enforcement] downgrade→free batch 2/2 failed for user_1 {"error":"14 UNAVAILABLE: the commit failed"}`,
  ]);
  const after = new Map(stored("the cut to free fails in its second batch", 0, "checks"));
  assert.equal(after.get("user_1_c0")?.userTier, "free");
  assert.equal(after.get("user_1_c205")?.userTier, "pro");
  assert.equal(stored("the cut to free fails in its second batch", 0, "users")[0][1].downgradedAt, undefined);
  assert.match(second[1].outcome, /^returned /);
  assert.equal(new Map(stored("the cut to free fails in its second batch", 1, "checks")).get("user_1_c205")?.userTier, "free");

  const first = byName("the cut to free fails in its first batch").steps[0];
  assert.equal(first.outcome, "threw Error: 14 UNAVAILABLE: the commit failed");
  assert.equal(first.log.filter((line) => line === "tx begin").length, 2);
  assert.ok(stored("the cut to free fails in its first batch", 0, "checks").every(([, doc]) => doc.userTier === "pro"));

  const gone = byName("a monitor deleted while the cut-back commits").steps[0];
  assert.equal(gone.outcome, "threw Error (5): 5 NOT_FOUND: No document to update: checks/user_1_c3");

  for (const what of ["the second chunk of monitors", "the webhooks", "the status pages", "the keys", "the SMS settings", "the user document"]) {
    const { steps } = byName(`the restore fails on ${what}`);
    assert.equal(steps[1].outcome, "threw Error: 14 UNAVAILABLE: the commit failed", what);
    assert.equal(steps[1].log[steps[1].log.length - 1], "tx failed Error: 14 UNAVAILABLE: the commit failed", what);
    // The record of the cut is still on the user, so the next run picks the restore up again.
    assert.equal(stored(`the restore fails on ${what}`, 1, "users")[0][1].planCutTier, "free", what);
    assert.match(steps[2].outcome, /^returned /, what);
    assert.equal(stored(`the restore fails on ${what}`, 2, "users")[0][1].planCutTier, null, what);
  }
});

test("nothing went past the client: no batch, no bare getAll, no socket", () => {
  for (const { name, steps } of RESULTS) {
    for (const { log: lines } of steps) {
      assert.ok(!lines.some((line) => /^(batch|getAll)/.test(line)), name);
    }
  }
  assert.equal(socketsOpened, 0);
});
