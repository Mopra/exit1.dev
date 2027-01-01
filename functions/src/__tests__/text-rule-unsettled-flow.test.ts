import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "http";

process.env.VPS_MANUAL_CHECK_SECRET = "test";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { setPeerSettingsFromListener } from "../peer-settings";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import { statusUpdateBuffer } from "../status-buffer";
import { MAX_HELD_SLOW_READS } from "../unsettled-rule-policy";
import type { Website } from "../types";

// The real processOneCheck against a loopback server. Only Firestore is faked:
// what an answer we stopped reading does to the status, the alerts and lastError.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");
setPeerSettingsFromListener(false);

const db = firestore as unknown as Record<string, unknown>;
const docRef = () => ({
  id: "x",
  get: async () => ({ exists: true, data: () => ({ status: "online" }) }),
  update: async () => undefined,
  set: async () => undefined,
  collection: () => ({ doc: docRef }),
});
db.collection = () => ({ doc: docRef });
db.doc = docRef;

const LONG = "x".repeat(1_200_000);
const SHORT = "<html>no such text</html>";
let body = LONG;
let statusCode = 200;
let delayMs = 0;
/** Sends 20 KB and then drips, so a probe with 1 second in total never gets all of it. */
let slow = false;

let peerAnswer: Record<string, unknown> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: RequestInit) =>
  String(url).endsWith("/api/peer-confirm")
    ? new Response(JSON.stringify(peerAnswer), { status: 200 })
    : realFetch(url, init)) as typeof fetch;

const server = http.createServer((_req, res) => {
  res.statusCode = statusCode;
  if (slow) {
    res.write("x".repeat(20_000));
    const drip = setInterval(() => res.write("x"), 30);
    res.on("close", () => clearInterval(drip));
    return;
  }
  setTimeout(() => res.end(body), delayMs);
});
let port = 0;
test.before(() => new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => {
    port = (server.address() as { port: number }).port;
    resolve();
  });
}));
test.after(() => server.close());

let nextId = 0;
beforeEach(() => {
  body = LONG;
  statusCode = 200;
  delayMs = 0;
  slow = false;
  setPeerSettingsFromListener(false);
  statusUpdateBuffer.clear();
});

const makeCheck = (over: Partial<Website> = {}): Website => ({
  id: `tr_${nextId++}`, userId: "u", name: "Site", url: `http://127.0.0.1:${port}`, type: "website", userTier: "pro",
  checkRegion: "vps-eu-1", checkFrequency: 5, status: "online", detailedStatus: "UP", consecutiveFailures: 0,
  lastChecked: Date.now() - 5 * 60_000, responseValidation: { containsText: ["footer"] },
  sslCertificate: { valid: true, lastChecked: Date.now() },
  ...over,
}) as unknown as Website;

/** Probes `check` and carries its new state over, as the VPS schedule does. */
async function probe(check: Website) {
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
  const update = statusUpdateBuffer.get(check.id);
  Object.assign(check, update);
  return { status: result.status, alerts, row: rows[0], update };
}

test("unsettled, probe after probe: online, no alert, no failure counted, lastError stays null", async () => {
  const check = makeCheck();
  for (let i = 0; i < 4; i++) {
    const r = await probe(check);
    assert.deepEqual([r.status, r.alerts, r.update?.consecutiveFailures], ["online", 0, 0]);
    assert.equal(check.lastError ?? null, null);
    // The note is in the log entry only, and the row counts as up.
    if (i === 0) {
      assert.match(String(r.row.error), /text rule could not be checked/);
      assert.deepEqual([r.row.status, r.row.confirmed], ["online", true]);
    }
  }
});

test("a check that is down comes up on an unsettled answer: one alert, lastError cleared", async () => {
  const check = makeCheck({ status: "offline", consecutiveFailures: 5, lastError: "HTTP 500" } as Partial<Website>);
  const up = await probe(check);
  assert.deepEqual([up.status, up.alerts], ["online", 1]);
  assert.equal(up.update?.lastError, null);
  assert.equal(check.consecutiveFailures, 0);
  const next = await probe(check);
  assert.deepEqual([next.status, next.alerts], ["online", 0]);
});

test("after unsettled answers a whole page without the text, and a bad status, still go down", async () => {
  for (const fail of [() => { body = SHORT; }, () => { statusCode = 500; }]) {
    body = LONG;
    statusCode = 200;
    const check = makeCheck();
    await probe(check);
    fail();
    let last = await probe(check);
    for (let i = 0; i < 5 && last.status !== "offline"; i++) last = await probe(check);
    assert.deepEqual([last.status, last.alerts], ["offline", 1]);
    assert.match(String(check.lastError), /did not contain expected text|HTTP 500/);
  }
});

test("over the response time limit the limit is the error, and the note is gone", async () => {
  delayMs = 60;
  const check = makeCheck({ responseTimeLimit: 10 } as Partial<Website>);
  let last = await probe(check);
  for (let i = 0; i < 5 && last.status !== "offline"; i++) last = await probe(check);
  assert.equal(last.status, "offline");
  assert.match(String(check.lastError), /^Response time \d+ms exceeded/);
});

/** Probes until the check is down, on a whole page without the text. */
async function takeDown(): Promise<Website> {
  const check = makeCheck({ checkFrequency: 0.025 });
  body = SHORT;
  for (let i = 0; i < 5 && check.status !== "offline"; i++) await probe(check);
  assert.equal(check.status, "offline");
  statusUpdateBuffer.clear();
  return check;
}

test("down for missing text, one slow read: still down, no alert, counters and error kept", async () => {
  const check = await takeDown();
  const before = { failures: check.consecutiveFailures, error: check.lastError };
  slow = true;
  const held = await probe(check);
  assert.deepEqual([held.status, held.alerts, held.row], ["offline", 0, undefined]);
  // Only timing fields, which never cause a Firestore write of their own.
  assert.deepEqual(Object.keys(held.update ?? {}).sort(), ["consecutiveSuccesses", "lastChecked", "nextCheckAt", "updatedAt"]);
  assert.deepEqual({ failures: check.consecutiveFailures, error: check.lastError }, before);
  slow = false;
  const again = await probe(check);
  assert.deepEqual([again.status, again.alerts], ["offline", 0]);
  body = "<html>footer</html>";
  const up = await probe(check);
  assert.deepEqual([up.status, up.alerts], ["online", 1]);
});

test("whole and slow reads in turn: the failures add up and the check goes down with one alert", async () => {
  const check = makeCheck({ checkFrequency: 0.025 });
  body = SHORT;
  const seen: string[] = [];
  let alerts = 0;
  for (let i = 0; i < 6; i++) {
    slow = i % 2 === 1;
    const r = await probe(check);
    seen.push(`${r.status} ${check.consecutiveFailures}`);
    alerts += r.alerts;
  }
  assert.deepEqual(seen, ["online 1", "online 1", "online 2", "online 2", "offline 3", "offline 3"]);
  assert.equal(alerts, 1);
});

test("a page that is slow for good does not stay down: held a few times, then one UP", async () => {
  const check = await takeDown();
  slow = true;
  for (let i = 0; i < MAX_HELD_SLOW_READS - 1; i++) assert.equal((await probe(check)).status, "offline");
  // One whole read starts the count again.
  slow = false;
  assert.equal((await probe(check)).status, "offline");
  slow = true;
  for (let i = 0; i < MAX_HELD_SLOW_READS; i++) {
    const r = await probe(check);
    assert.deepEqual([r.status, r.alerts], ["offline", 0]);
  }
  const up = await probe(check);
  assert.deepEqual([up.status, up.alerts, check.lastError], ["online", 1, null]);
  const next = await probe(check);
  assert.deepEqual([next.status, next.alerts], ["online", 0]);
});

test("down for another reason comes up on a slow read, and the cap brings up a check down on its rule", async () => {
  slow = true;
  const http500 = makeCheck({ checkFrequency: 0.025, status: "offline", detailedStatus: "DOWN", lastStatusCode: 500, consecutiveFailures: 5, lastError: "HTTP 500" } as Partial<Website>);
  const up = await probe(http500);
  assert.deepEqual([up.status, up.alerts], ["online", 1]);

  slow = false;
  const onRule = await takeDown();
  body = LONG;
  const capped = await probe(onRule);
  assert.deepEqual([capped.status, capped.alerts, onRule.lastError], ["online", 1, null]);
});

const PEER_ONLINE = { region: "vps-us-1", status: "online", responseTime: 300, statusCode: 200 };

test("a peer that could not settle the rule does not hold back a certain DOWN", async () => {
  setPeerSettingsFromListener(true);
  peerAnswer = { ...PEER_ONLINE, inconclusive: true };
  body = SHORT;
  const check = makeCheck();
  const results = [await probe(check), await probe(check), await probe(check)];
  assert.deepEqual(results.map((r) => r.status), ["online", "online", "offline"]);
  assert.equal(results[2].alerts, 1);
  // Reached, without an opinion.
  assert.deepEqual([results[2].row.peer_reachable, results[2].row.peer_status], [true, undefined]);
});

test("an old peer without the flag, and a peer that reached a site we could not, hold DOWN back as before", async () => {
  setPeerSettingsFromListener(true);
  for (const [answer, fail] of [
    [PEER_ONLINE, () => { body = SHORT; }],
    [{ ...PEER_ONLINE, inconclusive: true }, () => { statusCode = 500; }],
  ] as const) {
    peerAnswer = answer;
    body = LONG;
    statusCode = 200;
    fail();
    const check = makeCheck();
    for (let i = 0; i < 4; i++) {
      const r = await probe(check);
      assert.deepEqual([r.status, r.alerts, check.consecutiveFailures], ["online", 0, 0]);
    }
  }
});
