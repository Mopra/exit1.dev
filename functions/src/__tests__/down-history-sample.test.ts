import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { SLA_DEFAULT_CARRY_MS } from "../sla-rollup-sql";
import { statusUpdateBuffer } from "../status-buffer";
import type { Website } from "../types";

// A long outage must leave a history row at least every few hours, or the
// uptime figures count the rest of it as "no data". The real processOneCheck;
// only Firestore and the clock are faked.
const db = firestore as unknown as Record<string, unknown>;
const docRef = () => ({
  id: "x",
  get: async () => ({ exists: true, data: () => ({}) }),
  update: async () => undefined,
  set: async () => undefined,
  collection: () => ({ doc: docRef }),
});
db.collection = () => ({ doc: docRef });
db.doc = docRef;

beforeEach(() => statusUpdateBuffer.clear());

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2027, 0, 1, 0, 30);

async function outage(check: Website, hours: number, mock: { timers: { setTime(ms: number): void } }) {
  const rows: Array<{ at: number; status: unknown; confirmed: unknown }> = [];
  const end = START + hours * HOUR;
  for (let now = START; now < end; now += 5 * MIN) {
    mock.timers.setTime(now);
    await processOneCheck(check, {
      getEffectiveTierForUser: async () => "pro",
      getUserSettings: async () => ({ email: null, sms: null, webhooks: [] }),
      enqueueHistoryRecord: async (row: Record<string, unknown>) => {
        rows.push({ at: now, status: row.status, confirmed: row.confirmed });
      },
      throttleCache: new Set(), budgetCache: new Map(), emailMonthlyBudgetCache: new Map(),
      smsThrottleCache: new Set(), smsBudgetCache: new Map(), smsMonthlyBudgetCache: new Map(),
      region: "vps-eu-1", deployModeDisabledAt: 0,
    } as unknown as ProcessOneCheckContext);
    Object.assign(check, statusUpdateBuffer.get(check.id));
    statusUpdateBuffer.delete(check.id);
  }
  const down = rows.filter((r) => r.status === "offline" && r.confirmed !== false);
  // The carry rule of the rollup: a row counts until the next one, 3 hours at most.
  const counted = down.reduce((sum, row, i) =>
    sum + Math.min((down[i + 1]?.at ?? end) - row.at, SLA_DEFAULT_CARRY_MS), 0);
  return { down, counted, outageMs: end - (down[0]?.at ?? end) };
}

const base = {
  userId: "u", name: "Job", userTier: "pro", checkRegion: "vps-eu-1", checkFrequency: 5, status: "online",
  detailedStatus: "UP", consecutiveFailures: 0, lastStatusCode: 0, lastChecked: START - 5 * MIN,
  lastHistoryAt: START - 20 * MIN, downConfirmationAttempts: 1,
};

test("heartbeat down for 12 hours: counted in full, with about one row an hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const check = { ...base, id: "hb_long", url: "heartbeat://x", type: "heartbeat", lastPingAt: START - 2 * HOUR } as unknown as Website;
  const r = await outage(check, 12, t.mock as never);
  assert.equal(r.counted, r.outageMs);
  assert.ok(r.down.length >= 12 && r.down.length <= 13, `${r.down.length} rows`);
});

test("a check the probe can not start on: counted in full too", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const check = { ...base, id: "nourl", url: "", type: "website" } as unknown as Website;
  const r = await outage(check, 12, t.mock as never);
  assert.equal(r.counted, r.outageMs);
  assert.ok(r.down.length >= 12 && r.down.length <= 13, `${r.down.length} rows`);
});
