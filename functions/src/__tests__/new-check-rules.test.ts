import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import * as init from "../init";
import * as teamAccess from "../team-access";
import * as callableRateLimit from "../callable-rate-limit";
import * as deployMode from "../deploy-mode";
import * as checkHelpers from "../check-helpers";
import { addCheck, bulkAddChecks } from "../checks";
import type { Tier } from "../config";
import { decideNewCheck, refuseBulkType, type NewCheckRequest } from "../check-limits-policy";
import type { CheckType, NewCheck, UserCheckStats } from "../check-helpers";

const SITE = "https://acme-shop.dev";
const decide = (type: CheckType, tier: Tier, request: NewCheckRequest = {}, callerIsAdmin = false) =>
  decideNewCheck(
    { url: type === "dns" ? "acme-shop.dev" : SITE, ...request },
    { type, tier, callerIsAdmin },
  );
const reasonOf = (decision: ReturnType<typeof decide>): string => (decision.ok ? "" : decision.reason);

// ── The rule ────────────────────────────────────────────────────────────────

test("dns: refused on Free, allowed on every paid plan", () => {
  assert.match(reasonOf(decide("dns", "free")), /paid plan/);
  for (const tier of ["indie", "nano", "pro"] as const) assert.equal(decide("dns", tier).ok, true);
});

test("dns: has its own interval floor", () => {
  assert.match(reasonOf(decide("dns", "nano", { checkFrequency: 1 })), /Minimum for your plan: 5 minutes/);
  assert.equal(decide("dns", "nano", { checkFrequency: 5 }).ok, true);
  assert.match(reasonOf(decide("dns", "pro", { checkFrequency: 0.5 })), /Minimum for your plan: 1 minutes/);
  assert.equal(decide("dns", "pro", { checkFrequency: 1 }).ok, true);
  assert.equal(decide("website", "nano", { checkFrequency: 1 }).ok, true);
});

test("dns: only known record types are kept", () => {
  const types = (dnsRecordTypes?: unknown) => {
    const decision = decide("dns", "pro", { dnsRecordTypes });
    return decision.ok ? decision.dnsRecordTypes : decision.reason;
  };
  assert.deepEqual(types(), ["A"]);
  assert.deepEqual(types([]), ["A"]);
  assert.deepEqual(types(["MX", "nope", "MX"]), ["MX"]);
  assert.match(String(types(["nope"])), /valid DNS record type/);
});

test("llm: admins only, with the same request rules as an API check", () => {
  assert.match(reasonOf(decide("llm", "pro")), /admin-only/);
  assert.equal(decide("llm", "free", {}, true).ok, true);
  assert.match(reasonOf(decide("llm", "pro", { httpMethod: "NOPE" }, true)), /Invalid HTTP method/);
  // An LLM check posts unless told otherwise, so its body is checked.
  assert.match(reasonOf(decide("llm", "pro", { requestBody: "{" }, true)), /valid JSON/);
});

test("domain: needs a plan with Domain Intelligence", () => {
  assert.match(reasonOf(decide("domain", "indie")), /Domain Intelligence/);
  assert.equal(decide("domain", "nano").ok, true);
});

test("interval: the plan's floor holds, and anything but a number is refused", () => {
  assert.match(reasonOf(decide("website", "free", { checkFrequency: 1 })), /too short/);
  assert.equal(decide("website", "indie", { checkFrequency: 1 }).ok, true);
  for (const checkFrequency of ["abc", {}, Infinity, true]) {
    assert.match(reasonOf(decide("website", "pro", { checkFrequency })), /number of minutes/);
  }
  const fallback = decide("website", "free");
  assert.ok(fallback.ok && fallback.checkFrequency > 0);
});

test("region: pinned without region choice, chosen or left open with it", () => {
  for (const tier of ["free", "indie"] as const) {
    const decision = decide("website", tier, { checkRegionOverride: "vps-us-1" });
    assert.ok(decision.ok);
    assert.deepEqual([decision.checkRegion, decision.checkRegionOverride], ["vps-eu-1", "vps-eu-1"]);
  }
  const chosen = decide("website", "nano", { checkRegionOverride: "vps-us-1" });
  assert.ok(chosen.ok);
  assert.deepEqual([chosen.checkRegion, chosen.checkRegionOverride], ["vps-us-1", "vps-us-1"]);
  const open = decide("website", "pro");
  assert.ok(open.ok);
  assert.deepEqual([open.checkRegion, open.checkRegionOverride], ["vps-eu-1", null]);
  assert.match(reasonOf(decide("website", "pro", { checkRegionOverride: "us-central1" })), /Invalid region/);
});

test("url: missing, private and wrong protocol are refused", () => {
  assert.match(reasonOf(decide("website", "pro", { url: undefined })), /URL is required/);
  assert.match(reasonOf(decide("website", "pro", { url: "http://10.0.0.1/admin" })), /Private and local/);
  assert.match(reasonOf(decide("tcp", "pro")), /tcp:\/\//);
  assert.equal(decide("heartbeat", "free", { url: "" }).ok, true);
});

test("bulk: domain and heartbeat checks are added one at a time", () => {
  assert.match(String(refuseBulkType("domain")), /Domain Intelligence page/);
  assert.match(String(refuseBulkType("heartbeat")), /one at a time/);
  assert.equal(refuseBulkType("dns"), null);
});

// ── The handlers, with every read and write stubbed ─────────────────────────

let tier: Tier;
let admin: boolean;
let adminLookups: number;
let checkCount: number;
let created: Array<Record<string, unknown>>;
let nextId = 0;

const stats = (): UserCheckStats => ({
  checkCount, maxOrderIndex: 0, lastCheckAddedAt: 0,
  checksAddedLastMinute: 0, checksAddedLastHour: 0, checksAddedLastDay: 0,
  lastMinuteWindowStart: 0, lastHourWindowStart: 0, lastDayWindowStart: 0, urlHashes: {},
});
const store = async (checks: NewCheck[], maxChecks: number) => {
  if (checkCount + checks.length > maxChecks) return { status: "refused", reason: "cap", stats: stats() };
  created.push(...checks.map((c) => c.data as Record<string, unknown>));
  return null;
};

Object.assign(init, {
  firestore: { collection: () => ({ doc: () => ({ id: `c${++nextId}` }), add: async () => ({}) }) },
  getUserTierLive: async () => tier,
  getUserTierDetailed: async () => ({ tier, failedOpen: false, confirmed: true }),
});
Object.assign(teamAccess, { resolveAccountId: async () => "owner" });
Object.assign(callableRateLimit, { enforceCallableRateLimit: async () => undefined });
Object.assign(deployMode, { syncAdminStatus: async () => { adminLookups++; return admin; } });
Object.assign(checkHelpers, {
  getUserCheckStats: async () => stats(),
  initializeUserCheckStats: async () => stats(),
  findDuplicateCheckId: async () => null,
  createChecksBulk: async (_uid: string, checks: NewCheck[], limits: { maxChecks: number }) =>
    (await store(checks, limits.maxChecks)) ?? { status: "done", failed: new Map() },
  createChecksWithinLimits: async (_uid: string, checks: NewCheck[], limits: { maxChecks: number }) =>
    (await store(checks, limits.maxChecks)) ?? { status: "created", stats: stats(), duplicateIds: new Set() },
});

beforeEach(() => {
  tier = "free";
  admin = false;
  adminLookups = 0;
  checkCount = 0;
  created = [];
});

type Callable = { run: (request: never) => unknown };
const call = (fn: unknown, data: unknown) =>
  Promise.resolve((fn as Callable).run({ data, auth: { uid: "caller" } } as never));
const bulk = async (checks: unknown[]) =>
  (await call(bulkAddChecks, { checks }) as { results: Array<{ success: boolean; error?: string; id?: string }> }).results;

test("both handlers refuse the same requests with the same words", async () => {
  const requests: Array<[Tier, RegExp, Record<string, unknown>]> = [
    ["free", /paid plan/, { type: "dns", url: "acme-shop.dev" }],
    ["nano", /DNS check interval/, { type: "dns", url: "acme-shop.dev", checkFrequency: 1 }],
    ["pro", /admin-only/, { type: "llm", url: SITE }],
    ["free", /interval too short/, { url: SITE, checkFrequency: 1 }],
    ["pro", /number of minutes/, { url: SITE, checkFrequency: "abc" }],
    ["pro", /Invalid region/, { url: SITE, checkRegionOverride: "mars" }],
    ["pro", /URL validation failed/, { url: "http://127.0.0.1/" }],
  ];
  for (const [plan, reason, request] of requests) {
    tier = plan;
    const [row] = await bulk([request]);
    assert.equal(row.success, false);
    assert.match(String(row.error), reason);
    await assert.rejects(call(addCheck, request), { message: row.error });
  }
  assert.equal(created.length, 0);
});

test("both handlers store the same check", async () => {
  tier = "indie";
  const request = { type: "dns", url: "acme-shop.dev", checkFrequency: 5, dnsRecordTypes: ["MX", "TXT"], checkRegionOverride: "vps-us-1" };
  await bulk([request]);
  await call(addCheck, request);
  const [fromBulk, fromAdd] = created.map(({ createdAt, updatedAt, nextCheckAt, ...rest }) => {
    assert.ok(createdAt && updatedAt && nextCheckAt);
    return rest;
  });
  assert.deepEqual(fromBulk, fromAdd);
  assert.equal(fromBulk.checkRegionOverride, "vps-eu-1");
});

test("bulk: a refused row fails alone and takes no room", async () => {
  checkCount = 48; // Free holds 50
  const results = await bulk([
    { url: "https://one.acme-shop.dev" },
    { type: "dns", url: "acme-shop.dev" },
    { type: "llm", url: "https://llm.acme-shop.dev" },
    { type: "llm", url: "https://llm2.acme-shop.dev" },
    { type: "heartbeat", url: "" },
    null,
    { url: "https://two.acme-shop.dev" },
  ]);
  assert.deepEqual(results.map((r) => r.success), [true, false, false, false, false, false, true]);
  assert.ok(results.every((r) => r.success ? r.id && !r.error : !r.id && r.error));
  assert.deepEqual(created.map((c) => c.url), ["https://one.acme-shop.dev", "https://two.acme-shop.dev"]);
  assert.equal(adminLookups, 1);
});

test("bulk: more good rows than the plan has room for are refused together", async () => {
  checkCount = 49;
  await assert.rejects(bulk([{ url: "https://one.acme-shop.dev" }, { url: "https://two.acme-shop.dev" }]), /Adding 2 checks would exceed/);
  assert.equal(created.length, 0);
});

test("bulk: an admin may import LLM checks, and other rows cost no admin lookup", async () => {
  admin = true;
  assert.equal((await bulk([{ type: "llm", url: SITE, requestBody: "{}" }]))[0].success, true);
  assert.equal(adminLookups, 1);
  await bulk([{ url: "https://one.acme-shop.dev" }]);
  assert.equal(adminLookups, 1);
});
