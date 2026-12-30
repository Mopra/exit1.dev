import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "http";

process.env.VPS_MANUAL_CHECK_SECRET = "test";

import { firestore } from "../init";
import { processOneCheck, type ProcessOneCheckContext } from "../checks";
import { setPeerSettingsFromListener } from "../peer-settings";
import { ResumeTracker, lastSeenFrom, serverResume } from "../server-resume";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import { statusUpdateBuffer } from "../status-buffer";
import type { Website } from "../types";

// The real processOneCheck across a restart, against a loopback server that
// answers 200 under /up and 503 under /down. Only the peer region's answer
// and Firestore are faked. See server-resume.ts for the rules.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");
setPeerSettingsFromListener(true);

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

let peer: "agrees" | "online" | "restarting" = "agrees";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!String(url).endsWith("/api/peer-confirm")) return realFetch(url, init);
  if (peer === "restarting") return new Response("bad gateway", { status: 502 });
  return new Response(JSON.stringify({ status: peer === "online" ? "online" : "offline", responseTime: 9, statusCode: 503 }), { status: 200 });
}) as typeof fetch;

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

const MIN = 60_000;
const HOUR = 60 * MIN;
let deployModeDisabledAt = 0;
let nextId = 0;

beforeEach(() => {
  peer = "agrees";
  statusUpdateBuffer.clear();
});

type Site = "up" | "down";
const point = (check: Website, site: Site) => { check.url = `http://127.0.0.1:${port}/${site}`; };

function makeCheck(site: Site, over: Partial<Website> = {}): Website {
  return {
    id: `sr_${nextId++}`, userId: "u", name: "Site", url: `http://127.0.0.1:${port}/${site}`, type: "website", userTier: "pro",
    checkRegion: "vps-eu-1", checkFrequency: 5, status: "online", detailedStatus: "UP", consecutiveFailures: 0,
    expectedStatusCodes: [200], lastStatusCode: 200, lastChecked: Date.now() - 5 * MIN,
    ...over,
  } as unknown as Website;
}
const wasDown = (over: Partial<Website> = {}): Partial<Website> => ({
  status: "offline", detailedStatus: "DOWN", consecutiveFailures: 5, lastStatusCode: 503,
  lastFailureTime: Date.now() - 6 * HOUR, lastStatusChange: Date.now() - 6 * HOUR, ...over,
});

/** A new process that last ran a check `awayMs` ago, after a deploy pause that just ended. */
function restart(awayMs: number, deploy = true): void {
  Object.assign(serverResume, new ResumeTracker());
  serverResume.noteLastSeen(Date.now() - awayMs);
  statusUpdateBuffer.clear();
  if (deploy) deployModeDisabledAt = Date.now() - 1_000;
}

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
    region: "vps-eu-1", deployModeDisabledAt,
  } as unknown as ProcessOneCheckContext);
  const update = statusUpdateBuffer.get(check.id);
  Object.assign(check, update);
  statusUpdateBuffer.delete(check.id);
  return { status: result.status, alerts, row: rows[0], update };
}
/** Statuses and the number of alerts over `n` runs. */
async function probes(check: Website, n: number): Promise<[string[], number]> {
  const statuses: string[] = [];
  let alerts = 0;
  for (let i = 0; i < n; i++) {
    const r = await probe(check);
    statuses.push(r.status);
    alerts += r.alerts;
  }
  return [statuses, alerts];
}

test("came back during a deploy: one UP, not two", async () => {
  const check = makeCheck("up", wasDown());
  restart(2 * MIN);
  assert.deepEqual(await probes(check, 3), [["online", "online", "online"], 1]);
});

test("the same with only a pause and no restart", async () => {
  restart(MIN);
  const check = makeCheck("down", wasDown());
  assert.deepEqual(await probes(check, 1), [["offline"], 0]);
  deployModeDisabledAt = Date.now() + 1_000;
  point(check, "up");
  assert.deepEqual(await probes(check, 2), [["online", "online"], 1]);
});

test("a stale lastChecked, as after a crash or a move from the other region, changes nothing", async () => {
  const check = makeCheck("up", wasDown({ lastChecked: Date.now() - 20 * HOUR }));
  restart(MIN);
  assert.equal((await probe(check)).alerts, 1);
});

test("went down during a deploy: one DOWN, after the owner's own number of failures", async () => {
  const three = makeCheck("down");
  const single = makeCheck("down", { downConfirmationAttempts: 1 });
  restart(2 * MIN);
  assert.deepEqual(await probes(three, 4), [["online", "online", "offline", "offline"], 1]);
  assert.deepEqual(await probes(single, 2), [["offline", "offline"], 1]);
});

test("a hiccup right after a restart, with nobody to confirm it, is no DOWN", async () => {
  peer = "restarting";
  const check = makeCheck("down", { downConfirmationAttempts: 1 });
  restart(2 * MIN);
  const first = await probe(check);
  assert.deepEqual([first.status, first.alerts], ["online", 0]);
  assert.ok(Number(first.update?.nextCheckAt) - Date.now() <= 30_000, "looked at again soon");
  point(check, "up");
  assert.deepEqual(await probes(check, 2), [["online", "online"], 0]);

  const down = makeCheck("down", { downConfirmationAttempts: 1 });
  assert.deepEqual(await probes(down, 3), [["online", "offline", "offline"], 1], "a real one is 30 seconds later");
});

test("the other region sees the site online: no DOWN, however often", async () => {
  peer = "online";
  const check = makeCheck("down", { downConfirmationAttempts: 1 });
  restart(2 * MIN);
  assert.deepEqual(await probes(check, 4), [["online", "online", "online", "online"], 0]);
});

test("failures from before a long pause do not confirm a DOWN, recent ones do", async () => {
  const old = makeCheck("down", { consecutiveFailures: 2, lastFailureTime: Date.now() - 20 * MIN });
  const recent = makeCheck("down", { consecutiveFailures: 2, lastFailureTime: Date.now() - 2 * MIN });
  restart(2 * MIN);
  assert.deepEqual(await probes(old, 3), [["online", "online", "offline"], 1]);
  assert.deepEqual(await probes(recent, 2), [["offline", "offline"], 1]);
});

test("off for six hours: a recovery is stored without an alert, the next change alerts again", async () => {
  const check = makeCheck("up", wasDown());
  restart(6 * HOUR, false);
  const first = await probe(check);
  assert.deepEqual([first.status, first.alerts, first.row.alert_sent], ["online", 0, false]);
  assert.equal(first.update?.status, "online");
  assert.deepEqual(await probes(check, 1), [["online"], 0]);
  point(check, "down");
  assert.deepEqual(await probes(check, 3), [["online", "online", "offline"], 1]);
  point(check, "up");
  assert.deepEqual(await probes(check, 2), [["online", "online"], 1]);
});

test("off for six hours: a site that is down now is told, once", async () => {
  const check = makeCheck("down");
  restart(6 * HOUR, false);
  assert.deepEqual(await probes(check, 4), [["online", "online", "offline", "offline"], 1]);
});

test("alerted before the restart: the stored status keeps it from being sent again", async () => {
  const down = makeCheck("down", wasDown({ lastFailureTime: Date.now() - 3 * MIN }));
  const up = makeCheck("up");
  restart(2 * MIN);
  assert.deepEqual(await probes(down, 3), [["offline", "offline", "offline"], 0]);
  assert.deepEqual(await probes(up, 3), [["online", "online", "online"], 0]);
});

test("a DOWN still owed from before the restart is sent, not dropped", async () => {
  const check = makeCheck("down", wasDown({ pendingDownWebhooks: true } as Partial<Website>));
  restart(2 * MIN);
  assert.equal((await probe(check)).alerts, 1);
  assert.equal((await probe(check)).alerts, 0);
});

test("new, edited and re-enabled checks", async () => {
  const created = makeCheck("down", { status: "unknown", lastChecked: 0, downConfirmationAttempts: 1 });
  const edited = makeCheck("up", wasDown({ lastChecked: 0 }));
  restart(2 * MIN);
  assert.equal((await probes(created, 2))[1], 0, "the first status of a check is no change");
  assert.equal((await probes(edited, 2))[1], 1);
});

test("maintenance that ended while we were away: UP is told, an old streak does not confirm a DOWN", async () => {
  const window = { maintenanceMode: true, maintenanceStartedAt: Date.now() - HOUR, maintenanceExpiresAt: Date.now() - MIN };
  const up = makeCheck("up", wasDown(window as Partial<Website>));
  const down = makeCheck("down", { ...window, consecutiveFailures: 2, lastFailureTime: Date.now() - HOUR } as Partial<Website>);
  restart(2 * MIN);
  assert.deepEqual(await probes(up, 2), [["online", "online"], 1]);
  assert.deepEqual(await probes(down, 3), [["online", "online", "offline"], 1]);
});

test("a heartbeat that was due while we were away gets one more interval", async () => {
  const heartbeat = (over: Partial<Website>) => makeCheck("up", {
    type: "heartbeat", url: "", checkFrequency: 60, downConfirmationAttempts: 1, immediateRecheckEnabled: false, ...over,
  } as Partial<Website>);
  const lost = heartbeat({ lastPingAt: Date.now() - 65 * MIN });
  const missed = heartbeat({ lastPingAt: Date.now() - 90 * MIN });
  restart(10 * MIN);
  const first = await probe(lost);
  assert.deepEqual([first.status, first.alerts], ["online", 0]);
  assert.ok(Number(first.update?.nextCheckAt) - Date.now() > 71 * MIN, "an interval and its grace period");
  lost.lastPingAt = Number(lost.lastPingAt) - 60 * MIN;
  assert.deepEqual(await probes(lost, 1), [["offline"], 1], "still no ping an interval later");
  assert.deepEqual(await probes(missed, 1), [["offline"], 1]);
});

test("a restart with thousands of checks and no change sends nothing", async () => {
  // The docs as a crash leaves them: lastChecked up to a day old, some streaks
  // half way, one in forty down.
  const checks = Array.from({ length: 3_000 }, (_, i) => {
    const lastChecked = Date.now() - (i % 100 === 0 ? 3 * MIN : (i % 1440) * MIN);
    if (i % 40 === 0) return makeCheck("down", wasDown({ lastChecked, downConfirmationAttempts: 1 + (i % 3) }));
    return makeCheck("up", { lastChecked, consecutiveFailures: i % 50 === 1 ? 2 : 0, lastFailureTime: i % 50 === 1 ? Date.now() - 9 * MIN : null });
  });
  const before = checks.map((c) => c.status);
  Object.assign(serverResume, new ResumeTracker());
  serverResume.noteLastSeen(lastSeenFrom(checks, Date.now()));
  deployModeDisabledAt = Date.now() - 1_000;
  let alerts = 0;
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < checks.length; i += 100) {
      const results = await Promise.all(checks.slice(i, i + 100).map(probe));
      alerts += results.reduce((sum, r) => sum + r.alerts, 0);
    }
  }
  assert.equal(alerts, 0);
  assert.deepEqual(checks.map((c) => c.status), before);
});
