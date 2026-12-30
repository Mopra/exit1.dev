// "Check now" on a heartbeat: the callable itself, against an in-memory
// Firestore. The runner's answer is faked, and no history row leaves the test.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk } from "./fake-clerk";

process.env.VPS_MANUAL_CHECK_SECRET = "test";
installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const bigquery = require("../bigquery") as Record<string, unknown>;
const { manualCheck } = require("../checks") as typeof import("../checks");
const { heartbeatNoVerdict } = require("../heartbeat-policy") as typeof import("../heartbeat-policy");
/* eslint-enable @typescript-eslint/no-require-imports */

const rows: unknown[] = [];
bigquery.insertCheckHistory = async (row: unknown) => { rows.push(row); };
bigquery.flushBigQueryInserts = async () => undefined;

const db = new FakeFirestore();
db.install(firestore);

let runner: () => Response;
globalThis.fetch = (async (url: string) => {
  if (String(url).endsWith("/api/manual-check")) return runner();
  throw new Error(`unexpected request to ${url}`);
}) as typeof fetch;

let n = 0;
let user = "";
beforeEach(() => {
  db.reset();
  rows.length = 0;
  user = `user_mc${++n}`;
  db.put("users", user, { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: Date.now() });
});

async function checkNow(status: string) {
  const check = {
    userId: user, type: "heartbeat", name: "Job", url: "heartbeat://x", checkFrequency: 60, status,
    consecutiveFailures: 0, lastPingAt: null, checkRegion: "vps-eu-1",
  };
  db.put("checks", "hb", check);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (manualCheck as any).run({ data: { checkId: "hb" }, auth: { uid: user, token: {} }, rawRequest: { headers: {} } });
  return { status: result.status as string, stored: db.peek("checks", "hb"), before: check };
}

for (const status of ["unknown", "online"]) {
  test(`no ping yet, stored as ${status}: it stays that, with no row and no write`, async () => {
    runner = () => Response.json(heartbeatNoVerdict("No heartbeat ping received yet"));
    const r = await checkNow(status);
    assert.equal(r.status, status);
    assert.deepEqual(r.stored, r.before);
    assert.equal(rows.length, 0);
  });
}

test("the runner does not answer: nothing is judged, and no address is probed", async () => {
  runner = () => new Response("bad gateway", { status: 502 });
  const r = await checkNow("online");
  assert.equal(r.status, "online");
  assert.deepEqual(r.stored, r.before);
  assert.equal(rows.length, 0);
});

test("a real verdict of the runner still counts", async () => {
  runner = () => Response.json({ status: "online", detailedStatus: "UP", responseTime: 0, statusCode: 0 });
  assert.equal((await checkNow("unknown")).status, "online");
  assert.equal(rows.length, 1);
});
