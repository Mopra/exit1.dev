import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { ResumeTracker, serverResume } from "../server-resume";
import { statusUpdateBuffer } from "../status-buffer";
import type { Website } from "../types";

// The real processOneCheck on heartbeats. Only Firestore is faked.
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

const MIN = 60_000;
const HOUR = 60 * MIN;
let nextId = 0;

beforeEach(() => {
  statusUpdateBuffer.clear();
  Object.assign(serverResume, new ResumeTracker());
});

const hourly = (over: Partial<Website> = {}): Website => ({
  id: `hb_${nextId++}`, userId: "u", name: "Job", url: "heartbeat://x", type: "heartbeat", userTier: "pro",
  checkRegion: "vps-eu-1", checkFrequency: 60, status: "online", detailedStatus: "UP", consecutiveFailures: 0,
  lastStatusCode: 0, lastChecked: Date.now() - HOUR, ...over,
} as unknown as Website);

async function look(check: Website) {
  let alerts = 0;
  const rows: Array<Record<string, unknown>> = [];
  const settings = { email: null, sms: null, get webhooks() { alerts++; return []; } };
  const result = await processOneCheck(check, {
    getEffectiveTierForUser: async () => "pro",
    getUserSettings: async () => settings,
    enqueueHistoryRecord: async (row: Record<string, unknown>) => { rows.push(row); },
    throttleCache: new Set(), budgetCache: new Map(), emailMonthlyBudgetCache: new Map(),
    smsThrottleCache: new Set(), smsBudgetCache: new Map(), smsMonthlyBudgetCache: new Map(),
    region: "vps-eu-1", deployModeDisabledAt: 0,
  } as unknown as ProcessOneCheckContext);
  Object.assign(check, statusUpdateBuffer.get(check.id));
  statusUpdateBuffer.delete(check.id);
  return { status: result.status, alerts, rows };
}
const near = (actual: number | undefined, expected: number) =>
  assert.ok(Math.abs((actual ?? 0) - expected) < 5_000, `${actual} is not about ${expected}`);

test("on time: the next look is when the next ping is overdue", async () => {
  const lastPingAt = Date.now() - 50 * MIN;
  const check = hourly({ lastPingAt });
  assert.equal((await look(check)).status, "online");
  assert.equal(check.nextCheckAt, lastPingAt + 72 * MIN);
});

test("a little late, inside the grace period: still up, no failure counted", async () => {
  const check = hourly({ lastPingAt: Date.now() - 65 * MIN });
  assert.equal((await look(check)).status, "online");
  assert.equal(check.consecutiveFailures, 0);
});

test("late: confirmed with quick looks, then one DOWN alert and one row for it", async () => {
  const check = hourly({ lastPingAt: Date.now() - 73 * MIN });
  let alerts = 0;
  const statuses: string[] = [];
  const downRows: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await look(check);
    statuses.push(r.status);
    alerts += r.alerts;
    downRows.push(...r.rows.filter((row) => row.status === "offline"));
    if (i < 2) near(check.nextCheckAt, Date.now() + 30_000);
  }
  assert.deepEqual(statuses, ["online", "online", "offline"]);
  assert.equal(alerts, 1);
  assert.equal(downRows.length, 1);
  near(check.nextCheckAt, Date.now() + HOUR);
});

test("a ping after DOWN: one look gives UP and one alert", async () => {
  const check = hourly({ status: "offline", detailedStatus: "DOWN", consecutiveFailures: 5, lastPingAt: Date.now() });
  const r = await look(check);
  assert.deepEqual([r.status, r.alerts], ["online", 1]);
});

test("the first ping gives UP without an alert", async () => {
  const check = hourly({ status: "unknown", lastPingAt: Date.now() });
  const r = await look(check);
  assert.deepEqual([r.status, r.alerts], ["online", 0]);
});

test("right after a resume there is no last ping: nothing is judged", async () => {
  const check = hourly({ status: "unknown", lastPingAt: null, lastChecked: 0 });
  const r = await look(check);
  assert.deepEqual([r.status, r.alerts, r.rows.length], ["unknown", 0, 0]);
  near(check.nextCheckAt, Date.now() + HOUR);
});

test("away for three hours: the ping after that may come a little after its hour", async () => {
  // Away 0:05 to 3:07. The next ping comes at 4:10, the look must be later.
  serverResume.noteLastSeen(Date.now() - 182 * MIN);
  const check = hourly({ lastPingAt: Date.now() - 187 * MIN });
  await look(check);
  assert.ok(check.nextCheckAt! > Date.now() + 63 * MIN);
});

test("a daily job that stopped, and a deploy two hours after it was due: DOWN on time", async () => {
  serverResume.noteLastSeen(Date.now() - 2 * MIN);
  const lastPingAt = Date.now() - 26 * HOUR;
  const check = hourly({ checkFrequency: 1440, lastPingAt });
  await look(check);
  assert.equal(check.nextCheckAt, lastPingAt + 28.8 * HOUR);
});

for (const agoMin of [65, 75]) {
  test(`the ping was due while we were away (last one ${agoMin} minutes ago): one more interval`, async () => {
    serverResume.noteLastSeen(Date.now() - 20 * MIN);
    const check = hourly({ lastPingAt: Date.now() - agoMin * MIN });
    assert.equal((await look(check)).status, "online");
    assert.equal(check.consecutiveFailures, 0);
    near(check.nextCheckAt, Date.now() + 72 * MIN);
    check.lastPingAt = Date.now() - 73 * MIN;
    await look(check);
    assert.equal(check.consecutiveFailures, 1, "after that, late counts");
  });
}
