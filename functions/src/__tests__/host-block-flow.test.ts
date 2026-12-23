import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "http";

process.env.VPS_MANUAL_CHECK_SECRET = "test";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { KNOWN_BLOCKING_HOSTS } from "../host-block";
import { setPeerSettingsFromListener } from "../peer-settings";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import { statusUpdateBuffer } from "../status-buffer";
import type { Website } from "../types";

// The real processOneCheck against a loopback server that answers 200, 403 or
// a reset. Only the peer region's answer and Firestore are faked.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");
setPeerSettingsFromListener(true);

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

type Answer = 200 | 403 | "reset";
let site: Answer = 200;
let peerAnswer: Record<string, unknown> = {};
const PEER_RESET = { status: "offline", responseTime: 220, statusCode: 0, error: "read ECONNRESET" };
const PEER_OK = { status: "online", responseTime: 300, statusCode: 200 };

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: RequestInit) =>
  String(url).endsWith("/api/peer-confirm")
    ? new Response(JSON.stringify(peerAnswer), { status: 200 })
    : realFetch(url, init)) as typeof fetch;

const server = http.createServer((_req, res) => {
  if (site === "reset") return;
  res.statusCode = site;
  res.end("x");
});
// Below HTTP, because a reset over http:// is retried over https://.
server.on("connection", (socket) => {
  if (site === "reset") socket.prependOnceListener("data", () => socket.resetAndDestroy());
});
let port = 0;
test.before(() => new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => {
    port = (server.address() as { port: number }).port;
    resolve();
  });
}));
test.after(() => server.close());

const list = KNOWN_BLOCKING_HOSTS as Record<string, string>;
let nextId = 0;
beforeEach(() => {
  site = 200;
  delete list["127.0.0.1"];
  statusUpdateBuffer.clear();
});

const makeCheck = (): Website => ({
  id: `hb_${nextId++}`, userId: "u", name: "Site", url: `http://127.0.0.1:${port}`, type: "website", userTier: "pro",
  checkRegion: "vps-eu-1", checkFrequency: 5, status: "online", detailedStatus: "UP", consecutiveFailures: 0,
  expectedStatusCodes: [200], lastChecked: Date.now() - 5 * 60_000,
  sslCertificate: { valid: true, lastChecked: Date.now() },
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

test("listed host, 403 then resets in both regions: stays online, no alert, history says why", async () => {
  list["127.0.0.1"] = "blocker.test";
  const check = makeCheck();
  peerAnswer = PEER_RESET;
  site = 403;
  const first = await probe(check);
  assert.equal(first.status, "online");
  assert.match(String(first.row.error), /^Probe blocked: blocker\.test .*HTTP 403/);
  assert.equal(first.row.confirmed, false);

  site = "reset";
  for (let i = 0; i < 4; i++) {
    const r = await probe(check);
    assert.equal(r.status, "online");
    assert.equal(r.alerts, 0);
    assert.match(String(r.row.error), /connection reset/);
    assert.equal(r.update?.consecutiveFailures, 0);
    assert.ok(Number(r.update?.nextCheckAt) - Date.now() > 60_000, "no quick recheck into a block");
  }

  site = 200;
  const after = await probe(check);
  assert.deepEqual([after.status, after.alerts], ["online", 0]);
});

test("a check that was really down stays down through a block, then recovers with one alert", async () => {
  list["127.0.0.1"] = "blocker.test";
  const check = { ...makeCheck(), status: "offline", consecutiveFailures: 5 } as Website;
  peerAnswer = PEER_RESET;
  site = 403;
  assert.deepEqual([(await probe(check)).status, check.status], ["offline", "offline"]);
  site = 200;
  const up = await probe(check);
  assert.deepEqual([up.status, up.alerts], ["online", 1]);
});

test("unlisted host, same pattern: DOWN on the third failure with one alert, as before", async () => {
  const check = makeCheck();
  peerAnswer = PEER_RESET;
  site = 403;
  assert.equal((await probe(check)).status, "online");
  site = "reset";
  assert.equal((await probe(check)).status, "online");
  const third = await probe(check);
  assert.deepEqual([third.status, third.alerts], ["offline", 1]);
  assert.equal(third.row.error, "read ECONNRESET");
});

test("listed host, peer times out: a timeout still counts, DOWN on the third", async () => {
  list["127.0.0.1"] = "blocker.test";
  const check = makeCheck();
  peerAnswer = { status: "offline", responseTime: 30000, statusCode: -1, error: "CONNECT timeout after 30000ms" };
  site = "reset";
  await probe(check);
  await probe(check);
  const third = await probe(check);
  assert.deepEqual([third.status, third.alerts], ["offline", 1]);
});

test("listed host, resets in one region only: the peer gate holds it, error text unchanged", async () => {
  list["127.0.0.1"] = "blocker.test";
  const check = makeCheck();
  peerAnswer = PEER_OK;
  site = "reset";
  for (let i = 0; i < 4; i++) {
    const r = await probe(check);
    assert.deepEqual([r.status, r.alerts], ["online", 0]);
    assert.equal(r.row.error, "read ECONNRESET");
  }
});
