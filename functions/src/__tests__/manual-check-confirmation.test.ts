// "Check now" and failures: one failure is no verdict. The callable itself,
// against an in-memory Firestore. The runner's answer is faked.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk } from "./fake-clerk";

process.env.VPS_MANUAL_CHECK_SECRET = "test";
installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const bigquery = require("../bigquery") as Record<string, unknown>;
const alerts = require("../alert") as Record<string, unknown>;
const sent: string[] = [];
let webhookIds: unknown[] = [];
alerts.triggerAlert = async (_check: unknown, from: string, to: string, _counters: unknown, context: { settings: { webhooks: { id?: string }[] } }) => {
  sent.push(`${from} to ${to}`);
  webhookIds = context.settings.webhooks.map((webhook) => webhook.id);
  return { delivered: true };
};
const { manualCheck } = require("../checks") as typeof import("../checks");
/* eslint-enable @typescript-eslint/no-require-imports */

const rows: Array<Record<string, unknown>> = [];
bigquery.insertCheckHistory = async (row: Record<string, unknown>) => { rows.push(row); };
bigquery.flushBigQueryInserts = async () => undefined;

const db = new FakeFirestore();
db.install(firestore);

let answer: Record<string, unknown> = {};
const asked: string[] = [];
globalThis.fetch = (async (url: string) => {
  if (!String(url).endsWith("/api/manual-check")) throw new Error(`unexpected request to ${url}`);
  asked.push(new URL(url).host);
  return Response.json(answer);
}) as typeof fetch;

let n = 0;
let user = "";
beforeEach(() => {
  db.reset();
  rows.length = sent.length = asked.length = 0;
  user = `user_cf${++n}`;
  db.put("users", user, { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: Date.now() });
});

const DOWN = { status: "offline", detailedStatus: "DOWN", responseTime: 40, statusCode: 500, error: "HTTP 500" };
const UP = { status: "online", detailedStatus: "UP", responseTime: 900, statusCode: 200 };

async function checkNow(over: Record<string, unknown> = {}) {
  const check = {
    userId: user, type: "website", name: "Site", url: "https://site.test", checkFrequency: 5, status: "online",
    consecutiveFailures: 0, checkRegion: "vps-eu-1", ...over,
  };
  db.put("checks", "c", check);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (manualCheck as any).run({ data: { checkId: "c" }, auth: { uid: user, token: {} }, rawRequest: { headers: {} } });
  return { result: result as Record<string, unknown>, stored: db.peek("checks", "c"), before: check };
}

for (const downConfirmationAttempts of [1, 5]) {
  test(`up, one failure, set to ${downConfirmationAttempts} failures: stays up, nobody is alerted`, async () => {
    answer = DOWN;
    const { result, stored, before } = await checkNow({ downConfirmationAttempts });
    assert.deepEqual([result.status, result.confirming, result.error], ["online", true, "HTTP 500"]);
    assert.deepEqual(stored, before);
    assert.deepEqual(sent, []);
    assert.deepEqual(rows.map((r) => [r.status, r.confirmed]), [["offline", false]]);
  });
}

test("a certificate read on a failing site is still stored", async () => {
  answer = { ...DOWN, sslCertificate: { valid: true, validFrom: 1, validTo: Date.now() + 9e9, daysUntilExpiry: 104 }, securityMetadataLastChecked: Date.now() };
  const { stored } = await checkNow();
  assert.equal(stored?.status, "online");
  assert.equal((stored?.sslCertificate as { valid: boolean }).valid, true);
});

test("already down and still failing: stays down, no second alert", async () => {
  answer = DOWN;
  const { result } = await checkNow({ status: "offline", consecutiveFailures: 4 });
  assert.equal(result.status, "offline");
  assert.deepEqual(sent, []);
  assert.equal(rows.length, 1);
});

test("down and it answers: up at once, with the alert", async () => {
  answer = UP;
  const { result, stored } = await checkNow({ status: "offline", consecutiveFailures: 4 });
  assert.deepEqual([result.status, stored?.status], ["online", "online"]);
  assert.deepEqual(sent, ["offline to online"]);
});

test("a webhook keeps its id, so the UP waits in the same queue as the DOWN from the runner", async () => {
  // A stored webhook has no id field of its own.
  db.put("webhooks", "w1", { userId: user, url: "https://hook.test", enabled: true, events: ["website_up"] });
  answer = { ...UP };
  await checkNow({ status: "offline", consecutiveFailures: 4 });
  assert.deepEqual(webhookIds, ["w1"]);
});

test("down for being slow and still slow: no false UP", async () => {
  answer = { ...UP };
  const { result } = await checkNow({ status: "offline", consecutiveFailures: 4, responseTimeLimit: 500 });
  assert.equal(result.status, "offline");
  assert.deepEqual(sent, []);
});

test("the check's own region is asked", async () => {
  answer = { ...UP };
  await checkNow({ checkRegion: "vps-us-1" });
  await checkNow({ checkRegion: "vps-eu-1" });
  await checkNow({ checkRegion: "us-central1" });
  assert.deepEqual(asked, ["live-us.exit1.dev", "vps.exit1.dev", "vps.exit1.dev"]);
});
