import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "http";

process.env.VPS_MANUAL_CHECK_SECRET = "test";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { setPeerSettingsFromListener } from "../peer-settings";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import { statusUpdateBuffer } from "../status-buffer";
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
const server = http.createServer((_req, res) => {
  res.statusCode = statusCode;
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
