import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { flushStatusUpdates, statusUpdateBuffer } from "../status-buffer";
import { maintenanceHoldsAlerts } from "../maintenance-flag";
import type { Website } from "../types";

// The run that ends a maintenance window clears the flag and probes in one go.
// The alert path re-reads the check doc, which still had the flag, so what
// that probe found was dropped for good: a site down before the window and
// back up inside it never got its UP alert.
//
// Heartbeat checks run the real processOneCheck without any network.

const MIN = 60_000;

/** The stored check docs, and how writes to them behave. */
const docs = new Map<string, Record<string, unknown>>();
let writes: "ok" | "fail" | "hang" = "ok";

const db = firestore as unknown as Record<string, unknown>;
const commit = async (apply: () => void) => {
  if (writes === "hang") await new Promise(() => undefined);
  if (writes === "fail") throw new Error("UNAVAILABLE");
  apply();
};
const docRef = (id: string) => ({
  id,
  get: async () => ({ exists: docs.has(id), data: () => ({ ...docs.get(id) }) }),
  update: (data: object) => commit(() => { Object.assign(docs.get(id) ?? {}, data); }),
  set: async () => undefined, // maintenance logs
  collection: () => ({ doc: () => docRef("log") }),
});
db.collection = () => ({ doc: docRef });
db.batch = () => {
  const updates: Array<() => void> = [];
  return {
    update: (ref: { id: string }, data: object) => { updates.push(() => Object.assign(docs.get(ref.id) ?? {}, data)); },
    commit: () => commit(() => updates.forEach((apply) => apply())),
  };
};

let nextId = 0;
beforeEach(() => {
  writes = "ok";
  docs.clear();
  statusUpdateBuffer.clear();
});

/** A check whose window ended a moment ago, in memory and in Firestore. */
function endedWindow(over: Partial<Website>, stored: Record<string, unknown> = {}): Website {
  const now = Date.now();
  const check = {
    id: `chk_${nextId++}`, userId: "user_1", name: "Job", url: "", type: "heartbeat", userTier: "pro",
    checkRegion: "vps-eu-1", checkFrequency: 1440, status: "online", consecutiveFailures: 0,
    lastChecked: now - 60 * MIN, lastPingAt: now - MIN,
    maintenanceMode: true, maintenanceStartedAt: now - 60 * MIN, maintenanceExpiresAt: now - 1,
    ...over,
  } as unknown as Website;
  docs.set(check.id, { ...check, ...stored });
  return check;
}

/** Runs the check. `alerts` counts alerts that got as far as choosing recipients. */
async function run(check: Website): Promise<{ status: string; alerts: number }> {
  let alerts = 0;
  const settings = { email: null, sms: null, get webhooks() { alerts++; return []; } };
  const ctx = {
    getEffectiveTierForUser: async () => "pro",
    getUserSettings: async () => settings,
    enqueueHistoryRecord: async () => undefined,
    throttleCache: new Set(), budgetCache: new Map(), emailMonthlyBudgetCache: new Map(),
    smsThrottleCache: new Set(), smsBudgetCache: new Map(), smsMonthlyBudgetCache: new Map(),
    region: "vps-eu-1", deployModeDisabledAt: 0,
  } as unknown as ProcessOneCheckContext;
  const result = await processOneCheck(check, ctx);
  return { status: result.status, alerts };
}

const DOWN = { lastPingAt: Date.now() - 48 * 60 * MIN };

test("down before the window, up inside it: the run that ends the window sends the UP", async () => {
  const check = endedWindow({ status: "offline", consecutiveFailures: 5 });
  assert.deepEqual(await run(check), { status: "online", alerts: 1 });
  await flushStatusUpdates();
  assert.equal(docs.get(check.id)?.maintenanceMode, false);
});

test("the UP does not wait for Firestore: writes that fail or hang do not hold it back", async () => {
  writes = "fail";
  assert.deepEqual(await run(endedWindow({ status: "offline", consecutiveFailures: 5 })), { status: "online", alerts: 1 });

  // Under load another flush is often under way, begun before this update.
  writes = "hang";
  statusUpdateBuffer.set("other", { status: "online", lastChecked: 1, updatedAt: 1 });
  void flushStatusUpdates();
  assert.deepEqual(await run(endedWindow({ status: "offline", consecutiveFailures: 5 })), { status: "online", alerts: 1 });
});

test("a DOWN found right after the window is sent once it is confirmed", async () => {
  const check = endedWindow({ ...DOWN, downConfirmationAttempts: 1 });
  assert.deepEqual(await run(check), { status: "offline", alerts: 1 });
});

test("failures from before the window do not confirm a DOWN after it", async () => {
  const check = endedWindow({ ...DOWN, consecutiveFailures: 2, lastFailureTime: Date.now() - 61 * MIN });
  assert.deepEqual(await run(check), { status: "online", alerts: 0 });
  const update = statusUpdateBuffer.get(check.id);
  assert.equal(update?.consecutiveFailures, 1, "the first failure of a new streak");
  assert.ok(Number(update?.nextCheckAt) - Date.now() <= 30_000, "rechecked soon, not at the next interval");
});

test("a check that was down all along keeps its streak and sends no second DOWN", async () => {
  const check = endedWindow({ ...DOWN, status: "offline", consecutiveFailures: 5, lastFailureTime: Date.now() - 90 * MIN });
  assert.deepEqual(await run(check), { status: "offline", alerts: 0 });
  assert.equal(statusUpdateBuffer.get(check.id)?.consecutiveFailures, 6);
});

test("maintenance the owner started again in the meantime still holds the alert back", async () => {
  const check = endedWindow({ status: "offline" }, { maintenanceExpiresAt: Date.now() + 30 * MIN });
  assert.equal((await run(check)).alerts, 0);
});

test("maintenanceHoldsAlerts goes by the end time when there is one", () => {
  const now = 1_000_000;
  assert.equal(maintenanceHoldsAlerts({ maintenanceMode: true, maintenanceExpiresAt: now + 1 }, now), true);
  assert.equal(maintenanceHoldsAlerts({ maintenanceMode: true, maintenanceExpiresAt: now }, now), false);
  assert.equal(maintenanceHoldsAlerts({ maintenanceMode: true, maintenanceExpiresAt: null }, now), true, "no end time");
  assert.equal(maintenanceHoldsAlerts({ maintenanceMode: true, maintenanceExpiresAt: 0 }, now), true);
  assert.equal(maintenanceHoldsAlerts({ maintenanceMode: false, maintenanceExpiresAt: now + 1 }, now), false);
  assert.equal(maintenanceHoldsAlerts({}, now), false);
});
