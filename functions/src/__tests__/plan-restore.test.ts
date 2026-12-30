// What a cut-back takes, and what comes back with the plan. Runs the real
// enforcement against an in-memory Firestore.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk } from "./fake-clerk";
import { recordCut, restoreCheck, restorePage } from "../plan-cut-policy";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { applyTierChange, backfillCheckUserTier } = require("../plan-enforcement") as typeof import("../plan-enforcement");
const { PlanChangedError } = require("../plan-batches") as typeof import("../plan-batches");
const { revokeApiKey } = require("../api-keys") as typeof import("../api-keys");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);
const USER = "user_1";

const setTier = (tier: string) => db.put("users", USER, { ...db.peek("users", USER), tier });
const cutTo = async (tier: "free" | "indie" | "nano") => { setTier(tier); await applyTierChange(USER, tier); };
const backOn = async (tier: "indie" | "nano" | "pro") => { setTier(tier); await backfillCheckUserTier(USER, tier); };
const check = (id: string) => db.peek("checks", id)!;
const edit = (id: string, fields: object) => db.put("checks", id, { ...check(id), ...fields });
const running = () => db.ids("checks").filter((id) => check(id).disabled === false).length;

beforeEach(() => {
  db.reset();
  setTier("pro");
  for (let i = 0; i < 60; i++) {
    db.put("checks", `c${i}`, {
      userId: USER, disabled: false, checkFrequency: 0.25, createdAt: i, userTier: "pro",
      checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1", status: "offline", pendingDownEmail: true, pendingUpSms: true,
    });
  }
  for (let i = 0; i < 8; i++) {
    db.put("webhooks", `w${i}`, { userId: USER, enabled: true, createdAt: i, updatedAt: 1 });
    db.put("status_pages", `p${i}`, { userId: USER, enabled: true, createdAt: i, updatedAt: 1 });
  }
  db.put("smsSettings", USER, { userId: USER, enabled: true, updatedAt: 1 });
});

const enabledIn = (collection: string) => db.ids(collection).filter((id) => db.peek(collection, id)?.enabled === true).length;

test("Pro to Free and back: speed, region, paused monitors, webhooks, pages and SMS are as they were", async () => {
  await cutTo("free");
  assert.equal(running(), 50);
  assert.deepEqual([check("c59").checkFrequency, check("c59").checkRegion], [5, "vps-eu-1"]);
  assert.ok(enabledIn("webhooks") < 8 && enabledIn("status_pages") < 8);
  assert.equal(db.peek("smsSettings", USER)?.enabled, false);
  await backOn("pro");
  assert.equal(running(), 60);
  for (const id of ["c0", "c59"]) {
    assert.deepEqual([check(id).checkFrequency, check(id).checkRegion, check(id).planCut], [0.25, "vps-us-1", null]);
  }
  assert.deepEqual([enabledIn("webhooks"), enabledIn("status_pages"), enabledIn("smsSettings")], [8, 8, 1]);
  assert.equal(db.peek("users", USER)?.planCutTier, null);
});

test("a resumed monitor starts as 'unknown' with no alert owed; one that only got faster keeps its state", async () => {
  await cutTo("free");
  await backOn("pro");
  const { status, pendingDownEmail, pendingUpSms, disabledAt, disabledReason, consecutiveFailures } = check("c0");
  assert.deepEqual([status, pendingDownEmail, pendingUpSms, disabledAt, disabledReason, consecutiveFailures],
    ["unknown", false, false, null, null, 0]);
  assert.deepEqual([check("c59").status, check("c59").pendingDownEmail], ["offline", true]);
});

test("the runners are told about every monitor that changed, both ways", async () => {
  const told = () => new Set(db.ids("check_edits").map((id) => db.peek("check_edits", id)?.checkId).filter(Boolean)).size;
  await cutTo("free");
  assert.equal(told(), 60);
  db.data.delete("check_edits");
  await backOn("pro");
  assert.equal(told(), 60);
});

test("what the user changed in between stays theirs", async () => {
  await cutTo("free");
  edit("c59", { checkFrequency: 10 });
  edit("c58", { checkRegionOverride: "vps-eu-1" });
  edit("c57", { disabled: true, disabledAt: 5, disabledReason: "Manually disabled by user" });
  edit("c0", { disabled: false, disabledAt: null, disabledReason: null });
  edit("c0", { disabled: true, disabledAt: 7, disabledReason: "plan_downgrade" });
  db.put("webhooks", "w0", { ...db.peek("webhooks", "w0"), updatedAt: Date.now() + 1000 });
  await backOn("pro");
  assert.equal(check("c59").checkFrequency, 10);
  assert.equal(check("c58").checkRegion, "vps-eu-1");
  assert.equal(check("c57").disabled, true);
  assert.equal(check("c0").disabled, true);
  assert.equal(db.peek("webhooks", "w0")?.enabled, false);
  assert.equal(check("c1").disabled, false);
});

test("a smaller plan gives back what it allows, and a later Pro the rest", async () => {
  for (let i = 60; i < 130; i++) db.put("checks", `c${i}`, { userId: USER, disabled: false, checkFrequency: 0.25, createdAt: i, checkRegion: "vps-us-1" });
  await cutTo("free");
  await backOn("indie");
  assert.equal(running(), 100);
  assert.deepEqual([check("c129").checkFrequency, check("c129").checkRegion], [1, "vps-eu-1"]);
  assert.equal(check("c29").disabled, true, "the oldest wait");
  assert.equal(db.peek("smsSettings", USER)?.enabled, false);
  assert.equal(db.peek("users", USER)?.planCutTier, "indie");
  await backOn("pro");
  assert.equal(running(), 130);
  assert.deepEqual([check("c129").checkFrequency, check("c129").checkRegion], [0.25, "vps-us-1"]);
  assert.equal(db.peek("smsSettings", USER)?.enabled, true);
});

test("cut twice (Nano, then Free): Pro brings back the first values", async () => {
  await cutTo("nano");
  assert.equal(check("c59").checkFrequency, 0.5);
  await cutTo("free");
  await backOn("pro");
  assert.equal(check("c59").checkFrequency, 0.25);
});

test("half cut to Free, then Nano bought: brought to Nano, not left on Free", async () => {
  await cutTo("free");
  await cutTo("nano");
  assert.deepEqual([running(), check("c59").checkFrequency, check("c59").checkRegion], [60, 0.5, "vps-us-1"]);
});

test("a cut that is repeated records nothing new", async () => {
  await cutTo("free");
  await cutTo("free");
  await backOn("pro");
  assert.deepEqual([running(), check("c59").checkFrequency], [60, 0.25]);
});

test("a cut-back stops when a better plan is stored, and never starts while one is", async () => {
  setTier("free");
  db.beforeNextCommitTo("checks", async () => setTier("pro"));
  await assert.rejects(applyTierChange(USER, "free"), PlanChangedError);
  assert.equal(running(), 60);
  await assert.rejects(applyTierChange(USER, "free"), PlanChangedError);
});

test("a restore stops when the plan is gone again", async () => {
  await cutTo("free");
  setTier("pro");
  await backfillCheckUserTier(USER, "nano").then(() => assert.fail("must stop"), (e) => assert.ok(e instanceof PlanChangedError));
  assert.equal(running(), 50);
});

test("heartbeat: an old ping is forgotten, a fresh one is not", () => {
  const paused = { type: "heartbeat", disabled: true, disabledReason: "plan_downgrade", disabledAt: 1000, planCut: { pausedAt: 1000 } };
  const limits = { minCheckIntervalMinutes: 1, regionChoice: true };
  const hour = 3_600_000;
  assert.equal(restoreCheck({ ...paused, lastPingAt: 900 }, limits, true, 2 * hour)?.updates.lastPingAt, null);
  assert.ok(!("lastPingAt" in restoreCheck({ ...paused, lastPingAt: 900 }, limits, true, 5000)!.updates), "a short pause");
  assert.ok(!("lastPingAt" in restoreCheck({ ...paused, lastPingAt: 2 * hour - 100 }, limits, true, 2 * hour)!.updates));
});

test("heartbeat: the interval stays slow, everything else comes back", async () => {
  edit("c0", { type: "heartbeat" });
  await cutTo("free");
  assert.equal(check("c0").checkFrequency, 5);
  await backOn("pro");
  assert.deepEqual([check("c0").checkFrequency, check("c0").disabled, check("c0").checkRegion, check("c0").planCut],
    [5, false, "vps-us-1", null]);
});

const LOOKS = { layout: "custom", customLayout: { rows: [1] }, branding: { logoUrl: "https://example.com/logo.png" } };
const page = (id: string) => db.peek("status_pages", id)!;
const looksOf = (id: string) => ({ layout: page(id).layout, customLayout: page(id).customLayout, branding: page(id).branding });

test("status pages: branding and custom layout go with the plan and come back with it", async () => {
  db.put("status_pages", "p7", { ...page("p7"), ...LOOKS });
  await cutTo("free");
  await cutTo("free");
  assert.deepEqual(looksOf("p7"), { layout: "grid-2", customLayout: null, branding: null });
  await backOn("pro");
  assert.deepEqual(looksOf("p7"), LOOKS);
  assert.equal(page("p7").planCut, null);
});

test("status pages: what the user chose since stays", () => {
  const cut = { layout: "grid-2", customLayout: null, branding: null, planCut: LOOKS };
  assert.deepEqual(restorePage({ ...cut, layout: "list" }), { branding: LOOKS.branding, planCut: null });
  assert.deepEqual(restorePage({ ...cut, branding: { font: "x" } }),
    { layout: "custom", customLayout: LOOKS.customLayout, planCut: null });
  assert.equal(restorePage({ layout: "grid-2" }), null);
});

test("no record, or one we cannot read, changes nothing on the monitor", () => {
  const limits = { minCheckIntervalMinutes: 0.25, regionChoice: true };
  assert.equal(restoreCheck({ checkFrequency: 5 }, limits, true, 1), null);
  const junk = { checkFrequency: 5, disabled: true, disabledAt: 1, planCut: { speed: 3, region: "x", pausedAt: "1" } };
  assert.deepEqual(restoreCheck(junk, limits, true, 1), { updates: { planCut: null }, left: false });
  assert.deepEqual(recordCut({ checkFrequency: 1 }, { speed: { from: 1, to: 5 } }), { speed: { from: 1, to: 5 } });
});

// ── API keys ────────────────────────────────────────────────────────────────

const key = (id: string) => db.peek("apiKeys", id)!;
const keysOn = () => db.ids("apiKeys").filter((id) => key(id).enabled === true).sort();
const fiveKeys = () => { for (let i = 0; i < 5; i++) db.put("apiKeys", `k${i}`, { userId: USER, enabled: true, createdAt: i }); };
const revoke = (id: string) => (revokeApiKey as unknown as { run(r: unknown): Promise<unknown> }).run({ auth: { uid: USER }, data: { id } });

test("API keys: the ones the cut-back switched off work again when the plan is back", async () => {
  fiveKeys();
  await cutTo("free");
  assert.deepEqual(keysOn(), ["k4"]);
  await backOn("pro");
  assert.deepEqual(keysOn(), ["k0", "k1", "k2", "k3", "k4"]);
  assert.deepEqual([key("k0").disabledReason, key("k0").planPausedAt], [null, null]);
  assert.equal(db.peek("users", USER)?.planCutTier, null);
});

test("API keys: a key the user revoked, or that went with a team member, stays off", async () => {
  fiveKeys();
  db.put("apiKeys", "old", { userId: USER, enabled: false, createdAt: 0 });
  await cutTo("free");
  await revoke("k0");
  await revoke("k4");
  db.put("apiKeys", "k1", { ...key("k1"), disabledReason: "team_member_removed" });
  // Switched off by a cut-back before there was a record: we cannot tell it from a revoked one.
  db.put("apiKeys", "k2", { userId: USER, enabled: false, disabledReason: "plan_downgrade", createdAt: 2 });
  await backOn("pro");
  assert.deepEqual(keysOn(), ["k3"]);
  assert.deepEqual([key("k0").disabledReason, key("k4").disabledReason], ["revoked", "revoked"]);
  await backOn("pro");
  assert.deepEqual(keysOn(), ["k3"]);
});

test("API keys: a key revoked while the restore runs stays off", async () => {
  fiveKeys();
  await cutTo("free");
  // The restore has picked its keys; the user revokes one before they are written.
  db.beforeNextCommitTo("apiKeys", () => revoke("k0"));
  await backOn("pro");
  assert.deepEqual(keysOn(), ["k1", "k2", "k3", "k4"]);
  assert.deepEqual([key("k0").enabled, key("k0").disabledReason], [false, "revoked"]);
});

test("API keys: a smaller plan gives back as many as it allows, newest first", async () => {
  fiveKeys();
  await cutTo("free");
  await backOn("indie");
  assert.deepEqual(keysOn(), ["k2", "k3", "k4"]);
  assert.equal(db.peek("users", USER)?.planCutTier, "indie");
  await backOn("pro");
  assert.deepEqual(keysOn(), ["k0", "k1", "k2", "k3", "k4"]);
});

test("API keys: Pro to Nano and back", async () => {
  for (let i = 0; i < 12; i++) db.put("apiKeys", `k${i}`, { userId: USER, enabled: true, createdAt: i });
  await cutTo("nano");
  assert.equal(keysOn().length, 10);
  await backOn("pro");
  assert.equal(keysOn().length, 12);
});

// ── Status pages ────────────────────────────────────────────────────────────

test("status pages: a page the customer edited while it was off comes back all the same", async () => {
  await cutTo("free");
  const off = db.ids("status_pages").filter((id) => page(id).enabled === false);
  assert.ok(off.length > 0);
  // The app has no switch to turn a page on, and every edit moves updatedAt.
  db.put("status_pages", off[0], { ...page(off[0]), name: "New name", updatedAt: Date.now() + 1000 });
  await backOn("pro");
  assert.equal(enabledIn("status_pages"), 8);
  assert.deepEqual([page(off[0]).name, page(off[0]).disabledReason, page(off[0]).planPausedAt], ["New name", null, null]);
});

test("status pages: one that was off before the cut-back stays off", async () => {
  db.put("status_pages", "p0", { ...page("p0"), enabled: false });
  await cutTo("free");
  await backOn("pro");
  assert.equal(page("p0").enabled, false);
  assert.equal(enabledIn("status_pages"), 7);
});

// ── Recurring maintenance and domain monitoring ─────────────────────────────

const WEEKLY = { daysOfWeek: [1], startTimeMinutes: 120, durationMinutes: 60, timezone: "UTC", reason: "Backups", createdAt: 5 };
// The in-memory Firestore keeps a dotted field as its own key. This writes it where the real one does.
const settle = (id: string) => {
  const { "domainExpiry.enabled": enabled, ...rest } = check(id);
  if (enabled !== undefined) db.put("checks", id, { ...rest, domainExpiry: { ...(rest.domainExpiry as object), enabled } });
};

test("a recurring maintenance schedule goes with the plan and comes back with it", async () => {
  edit("c59", { maintenanceRecurring: WEEKLY, maintenanceRecurringActiveUntil: 99 });
  await cutTo("free");
  assert.deepEqual([check("c59").maintenanceRecurring, check("c59").maintenanceRecurringActiveUntil], [null, null]);
  await cutTo("free");
  await backOn("indie");
  assert.equal(check("c59").maintenanceRecurring, null, "Indie has no maintenance mode");
  assert.equal(db.peek("users", USER)?.planCutTier, "indie");
  await backOn("nano");
  assert.deepEqual(check("c59").maintenanceRecurring, WEEKLY);
  await backOn("nano");
  assert.deepEqual(check("c59").maintenanceRecurring, WEEKLY);
});

test("a schedule the user made since wins over the recorded one", () => {
  const limits = { minCheckIntervalMinutes: 0.25, regionChoice: true, maintenanceMode: true, domainIntel: true };
  const theirs = { ...WEEKLY, reason: "Mine" };
  assert.deepEqual(restoreCheck({ maintenanceRecurring: theirs, planCut: { recurring: WEEKLY } }, limits, false, 1),
    { updates: { planCut: null }, left: false });
  assert.deepEqual(recordCut({ planCut: { recurring: WEEKLY } }, { speed: { from: 1, to: 5 } }),
    { recurring: WEEKLY, speed: { from: 1, to: 5 } });
});

test("domain monitoring goes with the plan and comes back with it", async () => {
  edit("c59", { domainExpiry: { enabled: true, domain: "example.com", nextCheckAt: 1 } });
  edit("c58", { domainExpiry: { enabled: false, domain: "example.org" } });
  await cutTo("free");
  assert.equal(check("c59")["domainExpiry.enabled"], false);
  settle("c59");
  await backOn("indie");
  assert.deepEqual([(check("c59").domainExpiry as { enabled: boolean }).enabled, check("c59")["domainExpiry.enabled"]], [false, undefined]);
  await backOn("nano");
  assert.equal(check("c59")["domainExpiry.enabled"], true);
  assert.equal((check("c59").planCut as { domainIntel?: boolean }).domainIntel, undefined);
  assert.equal(check("c58")["domainExpiry.enabled"], undefined, "off by the user's own choice");
});

test("domain monitoring the user removed or switched on meanwhile is left alone", () => {
  const limits = { minCheckIntervalMinutes: 0.25, regionChoice: true, maintenanceMode: true, domainIntel: true };
  for (const domainExpiry of [undefined, null, { enabled: true }]) {
    assert.deepEqual(restoreCheck({ domainExpiry, planCut: { domainIntel: true } }, limits, false, 1),
      { updates: { planCut: null }, left: false });
  }
  assert.deepEqual(restoreCheck({ domainExpiry: { enabled: false }, planCut: { domainIntel: true } }, limits, false, 1),
    { updates: { "domainExpiry.enabled": true, planCut: null }, left: false });
});
