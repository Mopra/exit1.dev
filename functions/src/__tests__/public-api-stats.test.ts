// GET /v1/public/checks/:id/stats?ranges= through the real handler: how far back
// each plan's uptime reaches, and what the cache may serve. BigQuery and
// Firestore are stubbed; every closed day in check_sla_daily is fully up.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BigQuery } from "@google-cloud/bigquery";

import { firestore } from "../init";
import { publicApi } from "../public-api";
import { buildRollupSelectSql } from "../sla-rollup-sql";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

type Row = Record<string, unknown>;
type Query = { query: string; params: Record<string, unknown> };
type Stats = { data?: Record<string, { totalDurationMs: number; uptimePercentage: number }>; error?: string };

const realNow = Date.now;
const real = { query: BigQuery.prototype.query, dataset: BigQuery.prototype.dataset, getAll: firestore.getAll, doc: firestore.doc, collection: firestore.collection };
let offset = 0;
let queries: Query[] = [];
/** Plan per user; "down" makes the lookup fail. */
let tiers: Record<string, string> = {};

const midnight = () => Math.floor(Date.now() / DAY) * DAY;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const keyOf = (user: string) => `ek_live_${createHash("sha256").update(user).digest("hex")}`;
const hashOf = (user: string) => createHash("sha256").update(keyOf(user)).digest("hex");
const snap = (id: string, data: Row | undefined) => ({ id, exists: !!data, data: () => data, get: (f: string) => data?.[f] });

beforeEach(() => {
  offset = 0;
  queries = [];
  tiers = {};
  Date.now = () => realNow() + offset;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fs = firestore as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (BigQuery.prototype as any).query = async (q: Query) => {
    queries.push(q);
    if (q.query.includes("check_sla_daily`")) {
      const { firstDay, lastDay } = q.params as Record<string, { value: string }>;
      return [Array.from({ length: 400 }, (_, i) => midnight() - (i + 1) * DAY)
        .filter((d) => isoDay(d) >= firstDay.value && isoDay(d) <= lastDay.value)
        .map((d) => ({ website_id: "x", day: isoDay(d), covered_to_ms: d + DAY, segments: [] }))];
    }
    if (q.query.includes(buildRollupSelectSql())) {
      return [[{ website_id: "x", covered_to_ms: (q.params.cut as Date).getTime(), segments: [] }]];
    }
    return [[{}]];
  };
  BigQuery.prototype.dataset = () => { throw new Error("offline"); };
  fs.getAll = async () => [];
  fs.doc = () => ({ get: async () => snap("sla_rollup", { completeThrough: isoDay(midnight() - DAY) }) });
  fs.collection = (name: string) => ({
    // apiKeys: the hash names the user.
    where: (_field: string, _op: string, hash: string) => ({
      limit: () => ({
        get: async () => {
          const user = Object.keys(tiers).find((u) => hashOf(u) === hash);
          const docs = user ? [snap(`key-${user}`, { userId: user, enabled: true, scopes: ["checks:read"] })] : [];
          return { empty: docs.length === 0, docs };
        },
      }),
    }),
    doc: (id: string) => ({
      update: async () => undefined,
      get: async () => {
        if (name === "checks") return snap(id, { userId: id.replace("check-", "") });
        if (tiers[id] === "down") throw new Error("firestore down");
        return snap(id, { tier: tiers[id], tierUpdatedAt: Date.now() });
      },
    }),
  });
});
afterEach(() => {
  Date.now = realNow;
  BigQuery.prototype.query = real.query;
  BigQuery.prototype.dataset = real.dataset;
  firestore.getAll = real.getAll;
  firestore.doc = real.doc;
  firestore.collection = real.collection;
});

async function getStats(user: string, query: Record<string, string>): Promise<{ status: number; body: Stats }> {
  let status = 200;
  let body: Stats = {};
  const res = {
    set() { return res; },
    setHeader() { return res; },
    getHeader() { return undefined; },
    header() { return res; },
    on() { return res; },
    status(code: number) { status = code; return res; },
    json(value: Stats) { body = value; return res; },
    send() { return res; },
    end() { return res; },
  };
  const headers: Record<string, string> = { "x-api-key": keyOf(user) };
  const header = (name: string) => headers[name.toLowerCase()];
  const req = { method: "GET", path: `/v1/public/checks/check-${user}/stats`, query, headers, ip: "1.1.1.1", socket: {}, get: header, header };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (publicApi as any)(req, res);
  return { status, body };
}

const daysMeasured = (body: Stats, range: string) => Math.round((body.data![range].totalDurationMs / DAY) * 100) / 100;

test("Free at 90d measures the 60 days the plan keeps", async () => {
  tiers = { free90: "free" };
  const { status, body } = await getStats("free90", { ranges: "90d,30d" });
  assert.equal(status, 200);
  assert.equal(daysMeasured(body, "90d"), 60);
  assert.equal(daysMeasured(body, "30d"), 30);
});

test("Free gets nothing from before its retention", async () => {
  tiers = { freeold: "free" };
  const { body } = await getStats("freeold", { ranges: "7d", to: new Date(Date.now() - 100 * DAY).toISOString() });
  assert.equal(daysMeasured(body, "7d"), 0);
});

for (const tier of ["indie", "nano", "pro"]) test(`${tier} has no limit, at 90d or with an old to`, async () => {
  tiers = { [`${tier}old`]: tier };
  assert.equal(daysMeasured((await getStats(`${tier}old`, { ranges: "90d" })).body, "90d"), 90);
  // Older than what Indie (90 days) keeps: on purpose, only Free is limited here.
  const { status, body } = await getStats(`${tier}old`, { ranges: "30d", to: new Date(Date.now() - 200 * DAY).toISOString() });
  assert.equal(status, 200);
  assert.equal(daysMeasured(body, "30d"), 30);
  assert.equal(body.data!["30d"].uptimePercentage, 100);
});

test("a failed plan lookup limits nothing and is no error", async () => {
  tiers = { unknown: "down" };
  assert.equal(daysMeasured((await getStats("unknown", { ranges: "90d" })).body, "90d"), 90);
  offset = 2 * MIN; // the Free rate limit applies: one call a minute
  const { status, body } = await getStats("unknown", { ranges: "7d", to: new Date(Date.now() - 100 * DAY).toISOString() });
  assert.equal(status, 200);
  assert.equal(daysMeasured(body, "7d"), 7);

  // Known to be Free after all: the full answer, still cached, is not served.
  tiers = { unknown: "free" };
  offset = 4 * MIN;
  assert.equal(daysMeasured((await getStats("unknown", { ranges: "90d" })).body, "90d"), 60);
});

test("a cached Free answer is not served once the upgrade is known", async () => {
  tiers = { upgrader: "free" };
  assert.equal(daysMeasured((await getStats("upgrader", { ranges: "90d" })).body, "90d"), 60);
  // Cached: the same answer without a query.
  offset = 2 * MIN;
  const before = queries.length;
  assert.equal(daysMeasured((await getStats("upgrader", { ranges: "90d" })).body, "90d"), 60);
  assert.equal(queries.length, before);

  tiers = { upgrader: "pro" };
  offset = 16 * MIN; // the plan itself is remembered for 15 minutes
  assert.equal(daysMeasured((await getStats("upgrader", { ranges: "90d" })).body, "90d"), 90);
});

test("a `to` in the future ends the window now, with and without ranges", async () => {
  tiers = { ahead: "pro" };
  const to = new Date(Date.now() + 30 * DAY).toISOString();
  assert.equal((await getStats("ahead", { to })).status, 200);
  const end = (queries.at(-1)!.params.endDate as Date).getTime();
  assert.ok(Math.abs(end - Date.now()) < 5_000, `window ends at ${new Date(end).toISOString()}`);

  const { body } = await getStats("ahead", { ranges: "7d", to });
  assert.equal(daysMeasured(body, "7d"), 7);

  // A past `to` stays as it is.
  const past = Date.now() - 2 * DAY;
  await getStats("ahead", { to: new Date(past).toISOString() });
  assert.equal((queries.at(-1)!.params.endDate as Date).getTime(), past);
});
