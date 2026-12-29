import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FieldValue } from "firebase-admin/firestore";

import * as init from "../init";
import * as teamAccess from "../team-access";
import { toggleCheckStatus, updateCheck } from "../checks";
import type { Tier } from "../config";
import { refuseCheckUpdate } from "../check-limits-policy";

const reasonOf = (...args: Parameters<typeof refuseCheckUpdate>): string => refuseCheckUpdate(...args)?.reason ?? "";

// ── The rule ────────────────────────────────────────────────────────────────

test("switching to DNS needs a paid plan and an interval the plan allows for DNS", () => {
  const website = { type: "website", checkFrequency: 1 } as const;
  assert.equal(refuseCheckUpdate(website, { type: "dns" }, "free")?.code, "permission-denied");
  assert.equal(reasonOf(website, { type: "dns", checkFrequency: 5 }, "indie"), "");
  // The stored interval counts when the update names none.
  assert.match(reasonOf(website, { type: "dns" }, "nano"), /Minimum for your plan: 5 minutes/);
  assert.match(reasonOf(website, { type: "dns", checkFrequency: 1 }, "nano"), /Minimum for your plan: 5 minutes/);
  assert.equal(reasonOf(website, { type: "dns" }, "pro"), "");
});

test("an existing DNS check keeps its interval, and a new interval must fit the plan", () => {
  const dns = { type: "dns", checkFrequency: 1 } as const;
  for (const tier of ["free", "indie", "nano", "pro"] as const) {
    assert.equal(refuseCheckUpdate(dns, { type: "dns" }, tier), null);
    assert.equal(refuseCheckUpdate(dns, { type: "dns", checkFrequency: 1 }, tier), null);
    assert.equal(refuseCheckUpdate(dns, { type: "dns", checkFrequency: 10 }, tier), null);
  }
  assert.match(reasonOf(dns, { type: "dns", checkFrequency: 2 }, "free"), /too short/);
  assert.match(reasonOf(dns, { type: "dns", checkFrequency: 2 }, "nano"), /DNS check interval too short/);
  assert.match(reasonOf(dns, { type: "dns", checkFrequency: 0.5 }, "pro"), /DNS check interval too short/);
});

test("other types follow the plan's own floor, for changed intervals only", () => {
  const website = { type: "website", checkFrequency: 1 } as const;
  assert.equal(refuseCheckUpdate(website, { type: "website", checkFrequency: 1 }, "free"), null);
  assert.match(reasonOf(website, { type: "website", checkFrequency: 2 }, "free"), /too short/);
  assert.equal(refuseCheckUpdate(website, { type: "website", checkFrequency: 0.5 }, "nano"), null);
  for (const checkFrequency of [null, "5", NaN]) {
    assert.match(reasonOf(website, { type: "website", checkFrequency }, "pro"), /number of minutes/);
  }
});

// ── The handlers, on one stored check ───────────────────────────────────────

let tier: Tier;
let stored: Record<string, unknown>;

const checkRef = {
  get: async () => ({ exists: true, id: "c1", ref: checkRef as unknown, data: () => ({ ...stored }) }),
  update: async (data: Record<string, unknown>) => { Object.assign(stored, data); },
};
const enabledCount = { where: () => enabledCount, count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }) };
const stats = {
  checkCount: 1, maxOrderIndex: 0, lastCheckAddedAt: 0,
  checksAddedLastMinute: 0, checksAddedLastHour: 0, checksAddedLastDay: 0,
  lastMinuteWindowStart: 0, lastHourWindowStart: 0, lastDayWindowStart: 0, urlHashes: {},
};
const firestore = {
  collection: (name: string) => ({
    ...enabledCount,
    doc: () => (name === "checks" ? checkRef : { get: async () => ({ exists: true, data: () => stats }), set: async () => undefined }),
    add: async () => ({}),
  }),
  runTransaction: (run: (tx: unknown) => unknown) => run({
    get: (ref: { get: () => unknown }) => ref.get(),
    getAll: (...refs: Array<{ get: () => unknown }>) => Promise.all(refs.map((ref) => ref.get())),
    update: (ref: typeof checkRef, data: Record<string, unknown>) => ref.update(data),
    set: () => undefined,
  }),
};
Object.assign(init, { firestore, getUserTierLive: async () => tier, getUserTier: async () => tier, getUserTierDetailed: async () => ({ tier, failedOpen: false, confirmed: true }) });
Object.assign(teamAccess, { resolveAccountId: async () => "owner" });

beforeEach(() => {
  tier = "free";
  stored = {
    userId: "owner", type: "dns", url: "acme-shop.dev", name: "Shop DNS", checkFrequency: 5,
    disabled: false, checkRegion: "vps-eu-1", checkRegionOverride: "vps-eu-1",
    dnsMonitoring: { recordTypes: ["MX"] },
  };
});

const call = (fn: unknown, data: Record<string, unknown>) =>
  Promise.resolve((fn as { run: (request: never) => unknown })
    .run({ data: { id: "c1", ...data }, auth: { uid: "caller" } } as never));

test("free: an existing DNS check can be renamed and edited, whatever its interval", async () => {
  stored.checkFrequency = 1;
  // The app sends the whole form back.
  await call(updateCheck, {
    name: "Renamed", url: "acme-shop.dev", type: "dns", checkFrequency: 1,
    downConfirmationAttempts: 6, severity: 2, checkRegionOverride: "vps-eu-1",
  });
  assert.deepEqual(
    [stored.name, stored.type, stored.checkFrequency, stored.severity, stored.nextCheckAt],
    ["Renamed", "dns", 1, 2, undefined],
  );
  await call(updateCheck, { checkFrequency: 10 });
  assert.equal(stored.checkFrequency, 10);
  assert.deepEqual(stored.dnsMonitoring, { recordTypes: ["MX"] });
});

test("free: another type can't become DNS, and nothing is written", async () => {
  Object.assign(stored, { type: "website", url: "https://acme-shop.dev" });
  const before = { ...stored };
  await assert.rejects(call(updateCheck, { type: "dns", url: "acme-shop.dev" }), {
    code: "permission-denied", message: "DNS monitoring requires a paid plan.",
  });
  assert.deepEqual(stored, before);
});

test("paid: switching to DNS saves the record types with the empty state a new check gets", async () => {
  tier = "indie";
  Object.assign(stored, { type: "website", url: "https://acme-shop.dev", dnsMonitoring: { recordTypes: ["A"], baseline: { A: {} } } });
  await assert.rejects(call(updateCheck, { type: "dns", url: "acme-shop.dev", dnsRecordTypes: ["nope"] }), /valid DNS record type/);
  assert.equal(stored.type, "website");
  await call(updateCheck, { type: "dns", url: "acme-shop.dev", dnsRecordTypes: ["TXT", "MX", "nope"] });
  assert.deepEqual(stored.dnsMonitoring, {
    recordTypes: ["MX", "TXT"], baseline: {}, lastResult: {}, changes: [], autoAccept: false, autoAcceptConsecutiveCount: 0,
  });
  assert.equal(stored.nextCheckAt !== undefined, true);
});

test("leaving DNS drops the old records, and an edit that stays DNS keeps them", async () => {
  await call(updateCheck, { type: "dns", name: "Same type" });
  assert.deepEqual(stored.dnsMonitoring, { recordTypes: ["MX"] });
  await call(updateCheck, { type: "website", url: "https://acme-shop.dev" });
  assert.ok(FieldValue.delete().isEqual(stored.dnsMonitoring as unknown as FieldValue));
});

test("nano: a DNS interval below 5 minutes is refused", async () => {
  tier = "nano";
  await assert.rejects(call(updateCheck, { checkFrequency: 0.5 }), /DNS check interval too short/);
  assert.equal(stored.checkFrequency, 5);
});

test("free: a DNS check that is off can be switched on again", async () => {
  stored.disabled = true;
  await call(toggleCheckStatus, { disabled: false });
  assert.deepEqual([stored.disabled, stored.type, stored.checkFrequency], [false, "dns", 5]);
});
