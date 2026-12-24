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

// The real processOneCheck and triggerAlert on a check that owes an alert,
// against a loopback server. See isOwedUpTooOld in alert-retry-flags.ts.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");
setPeerSettingsFromListener(false);

let checkReads = 0;
const db = firestore as unknown as Record<string, unknown>;
const docRef = () => ({
  id: "x",
  get: async () => { checkReads++; return { exists: true, data: () => ({}) }; },
  update: async () => undefined,
  set: async () => undefined,
  collection: () => ({ doc: docRef }),
});
db.collection = () => ({ doc: docRef });
db.doc = docRef;

const server = http.createServer((req, res) => {
  res.statusCode = req.url?.startsWith("/down") ? 503 : 200;
  res.end("x");
});
let port = 0;
test.before(() => new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => {
    port = (server.address() as { port: number }).port;
    resolve();
  });
}));
test.after(() => server.close());
beforeEach(() => { checkReads = 0; });

const MIN = 60_000;
const WEEKS = 20 * 24 * 60 * MIN;
let nextId = 0;

const makeCheck = (site: "up" | "down", over: Record<string, unknown>): Website => ({
  id: `owed_${nextId++}`, userId: "u", name: "Site", url: `http://127.0.0.1:${port}/${site}`, type: "website", userTier: "pro",
  checkRegion: "vps-eu-1", checkFrequency: 5, expectedStatusCodes: [200], lastChecked: Date.now() - 5 * MIN,
  ...(site === "up"
    ? { status: "online", detailedStatus: "UP", consecutiveFailures: 0, lastStatusCode: 200 }
    : { status: "offline", detailedStatus: "DOWN", consecutiveFailures: 50, lastStatusCode: 503, lastFailureTime: Date.now() - WEEKS }),
  ...over,
} as unknown as Website);

/** One run. `tries` counts alerts that got as far as the channels. */
async function probe(check: Website) {
  let tries = 0;
  const settings = { email: null, sms: null, get webhooks() { tries++; return []; } };
  await processOneCheck(check, {
    getEffectiveTierForUser: async () => "pro",
    getUserSettings: async () => settings,
    enqueueHistoryRecord: async () => undefined,
    throttleCache: new Set(), budgetCache: new Map(), emailMonthlyBudgetCache: new Map(),
    smsThrottleCache: new Set(), smsBudgetCache: new Map(), smsMonthlyBudgetCache: new Map(),
    region: "vps-eu-1", deployModeDisabledAt: 0,
  } as unknown as ProcessOneCheckContext);
  Object.assign(check, statusUpdateBuffer.get(check.id));
  statusUpdateBuffer.delete(check.id);
  return tries;
}
const owed = (check: Website) =>
  [check.pendingUpEmail, check.pendingUpSms, check.pendingUpWebhooks].some((flag) => flag === true);

const FLAGS = ["pendingUpEmail", "pendingUpSms", "pendingUpWebhooks"];

test("an old owed UP is dropped on every channel, with no send and no read", async () => {
  for (const flag of FLAGS) {
    const check = makeCheck("up", { [flag]: true, pendingUpSince: Date.now() - WEEKS });
    assert.equal(await probe(check), 0, flag);
    assert.equal(owed(check), false, flag);
    assert.equal(check.pendingUpSince, null, flag);
    assert.equal(checkReads, 0, flag);
  }
});

test("an owed UP from 10 minutes ago is sent on every channel", async () => {
  for (const flag of FLAGS) {
    const check = makeCheck("up", { [flag]: true, pendingUpSince: Date.now() - 10 * MIN });
    assert.equal(await probe(check), 1, flag);
    assert.equal(owed(check), false, flag);
  }
});

test("a flag without a time: the last status change decides, and without that it is dropped", async () => {
  assert.equal(await probe(makeCheck("up", { pendingUpSms: true, lastStatusChange: Date.now() - 10 * MIN })), 1);
  for (const over of [{ lastStatusChange: Date.now() - WEEKS }, {}]) {
    const check = makeCheck("up", { pendingUpEmail: true, pendingUpSms: true, ...over });
    assert.equal(await probe(check), 0);
    assert.equal(owed(check), false);
  }
});

test("an owed DOWN is still tried after weeks, as long as the check is down", async () => {
  const check = makeCheck("down", { pendingDownEmail: true, pendingDownSince: Date.now() - WEEKS, lastStatusChange: Date.now() - WEEKS });
  assert.equal(await probe(check), 1);
});

test("a recovery that owes an old DOWN still sends that DOWN and the UP", async () => {
  const check = makeCheck("up", {
    status: "offline", detailedStatus: "DOWN", consecutiveFailures: 5,
    pendingDownEmail: true, pendingDownSince: Date.now() - WEEKS, pendingUpSince: Date.now() - WEEKS, lastStatusChange: Date.now() - WEEKS,
  });
  assert.equal(await probe(check), 2);
});
