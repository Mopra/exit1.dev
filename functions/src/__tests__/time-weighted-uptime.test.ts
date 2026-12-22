import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";

import { firestore } from "../init";
import { renderBadgeSvg } from "../badge-svg";
import { UptimeCache } from "../public-api-uptime";
import { buildRollupSelectSql } from "../sla-rollup-sql";
import { badge } from "../badge";
import { flushBadgeViews } from "../badge-analytics";
import { buildHeartbeatDays, getCachedHeartbeat, getCachedUptimeMap, toUptimeEntries } from "../status-pages";
import { getDailyTimeWeightedUptime, getLast30DaysUptime, getTimeWeightedUptime } from "../time-weighted-uptime";
import {
  buildDailyUptimeSql,
  buildRawUptimeSql,
  buildUptimeTotalsSql,
  measuredUptimeMap,
  rawUptimeParams,
  splitRawUptimeByDay,
  toTimeWeightedUptime,
  unknownUptime,
  uptimePercentage,
  UPTIME_RETRY_TTL_MS,
  uptimeTableParams,
  uptimeWindowStart,
} from "../time-weighted-uptime-sql";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Row = Record<string, unknown>;
type Query = { query: string; params: { ids: string[]; userId: string; [key: string]: unknown } };

const isRaw = (q: Query) => q.query.includes("check_history_new");
const row = (id: string, ms: Row): Row => ({ website_id: id, up_ms: 0, down_ms: 0, maintenance_ms: 0, blocked_ms: 0, no_data_ms: 0, ...ms });

// Stand-ins for the network: BigQuery answers from `answer`, Firestore knows
// one daily check, "slow".
let queries: Query[] = [];
let answer: (q: Query) => Row[] = () => [];
const realQuery = BigQuery.prototype.query;
const realGetAll = firestore.getAll;

beforeEach(() => {
  queries = [];
  answer = () => [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (BigQuery.prototype as any).query = async (q: Query) => { queries.push(q); return [answer(q)]; };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (firestore as any).getAll = async (...args: Array<{ id?: string }>) =>
    args.filter((a) => a.id).map((ref) => ({ id: ref.id, get: () => (ref.id === "slow" ? 1440 : 5) }));
});
afterEach(() => {
  BigQuery.prototype.query = realQuery;
  firestore.getAll = realGetAll;
});

const since30d = () => Date.now() - 30 * DAY;

test("a short outage counts for the time it lasted", () => {
  // 5 minutes down in 30 days. Counted as rows it was 5 failures against 720
  // hourly rows, which read as 99.3%.
  const pct = uptimePercentage(30 * DAY - 5 * MIN, 5 * MIN)!;
  assert.ok(Math.abs(pct - 99.98843) < 0.0001, String(pct));
});

test("maintenance, blocked and no-data time stay out of the percentage", () => {
  const r = toTimeWeightedUptime(row("a", { up_ms: 9 * HOUR, down_ms: HOUR, maintenance_ms: 5 * HOUR, blocked_ms: 6 * HOUR, no_data_ms: 3 * HOUR }));
  assert.deepEqual(r, {
    websiteId: "a", uptimePercentage: 90, upMs: 9 * HOUR, downMs: HOUR,
    maintenanceMs: 5 * HOUR, blockedMs: 6 * HOUR, noDataMs: 3 * HOUR,
  });
});

test("nothing measured is unknown, all down is 0", () => {
  assert.equal(uptimePercentage(0, 0), null);
  assert.equal(toTimeWeightedUptime(row("a", { maintenance_ms: DAY, blocked_ms: DAY, no_data_ms: DAY })).uptimePercentage, null);
  assert.equal(toTimeWeightedUptime(row("a", { down_ms: DAY })).uptimePercentage, 0);
});

for (const [name, sql] of [["totals", buildUptimeTotalsSql()], ["daily", buildDailyUptimeSql()]]) test(`the ${name} query is scoped to the owner and bounded on both sides`, () => {
  assert.match(sql, /user_id = @userId/);
  assert.match(sql, /day >= @firstDay/);
  assert.match(sql, /day <= @lastDay/);
  const { params } = uptimeTableParams(["a"], "u1", Date.parse("2026-11-20T15:00:00Z"), Date.parse("2026-12-20T15:00:00Z"));
  assert.equal(params.userId, "u1");
  assert.equal(params.firstDay.value, "2026-11-20");
  assert.equal(params.lastDay.value, "2026-12-20");
});

test("the raw fallback runs the SLA classifier itself, for one owner's checks", () => {
  const sql = buildRawUptimeSql();
  assert.ok(sql.includes(buildRollupSelectSql()));
  assert.match(sql, /WHERE website_id IN UNNEST\(@ids\)\s+AND user_id = @userId$/);
  const { params, types } = rawUptimeParams(["a"], "u1", Date.parse("2026-12-19T05:00:00Z"), Date.parse("2026-12-20T15:00:00Z"), []);
  assert.equal(params.dayStart.toISOString(), "2026-12-19T00:00:00.000Z");
  assert.equal(params.cut.toISOString(), "2026-12-20T15:00:00.000Z");
  assert.deepEqual(Object.keys(types).sort(), Object.keys(params).sort());
});

test("checks in the table are answered without a raw scan, 50 ids per query", async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `c${i}`);
  answer = (q) => q.params.ids.map((id) => row(id, { up_ms: DAY }));
  const { uptime: res, incomplete } = await getTimeWeightedUptime(ids, "chunks", since30d());
  assert.deepEqual(queries.map((q) => q.params.ids.length), [50, 50, 20]);
  assert.ok(queries.every((q) => !isRaw(q) && q.params.userId === "chunks"));
  assert.equal(res.size, 120);
  assert.equal(incomplete.size, 0);
  assert.equal(res.get("c119")?.uptimePercentage, 100);
});

test("a check newer than the last rollup is measured from raw history", async () => {
  answer = (q) => (isRaw(q)
    ? [row("new", { up_ms: 3 * HOUR, down_ms: HOUR }), row("slow", { up_ms: HOUR })]
    : [row("old", { up_ms: DAY })]);
  const { uptime: res } = await getTimeWeightedUptime(["old", "new", "slow"], "fallback", since30d());
  assert.equal(res.get("old")?.uptimePercentage, 100);
  assert.equal(res.get("new")?.uptimePercentage, 75);

  const raw = queries.filter(isRaw);
  assert.equal(raw.length, 1);
  assert.deepEqual(raw[0].params.ids, ["new", "slow"]);
  // Only yesterday and today (UTC), and the longer carry of the daily check.
  assert.equal((raw[0].params.dayStart as Date).getTime(), Math.floor(Date.now() / DAY) * DAY - DAY);
  assert.deepEqual(raw[0].params.carry, [{ website_id: "slow", carry_ms: 2 * DAY }]);
});

test("a check without any history is unknown and not scanned for again", async () => {
  const first = await getTimeWeightedUptime(["idle"], "idle-user", since30d());
  assert.deepEqual(first.uptime.get("idle"), unknownUptime("idle"));
  assert.equal(first.incomplete.size, 0);
  await getTimeWeightedUptime(["idle"], "idle-user", since30d());
  assert.equal(queries.filter(isRaw).length, 1);
  // The memory is per owner.
  await getTimeWeightedUptime(["idle"], "other-user", since30d());
  assert.equal(queries.filter(isRaw).length, 2);
});

test("a failed fallback keeps the known checks, marks the others incomplete and is tried again", async () => {
  answer = (q) => {
    if (isRaw(q)) throw new Error("bq");
    return [row("old", { up_ms: DAY })];
  };
  const { uptime: res, incomplete } = await getTimeWeightedUptime(["old", "new"], "flaky", since30d());
  assert.equal(res.get("old")?.uptimePercentage, 100);
  assert.equal(res.get("new")?.uptimePercentage, null);
  assert.deepEqual([...incomplete], ["new"]);
  await getTimeWeightedUptime(["old", "new"], "flaky", since30d());
  assert.equal(queries.filter(isRaw).length, 2);
});

test("a failed table read marks every check incomplete and starts no raw scan", async () => {
  answer = () => { throw new Error("bq"); };
  const { uptime, incomplete } = await getTimeWeightedUptime(["a", "b"], "down", since30d());
  assert.deepEqual([...uptime.values()], [unknownUptime("a"), unknownUptime("b")]);
  assert.deepEqual([...incomplete], ["a", "b"]);
  assert.equal(queries.length, 1);
});

const measured = (id: string, upMs: number, downMs: number) => toTimeWeightedUptime(row(id, { up_ms: upMs, down_ms: downMs }));

test("status pages leave unknown checks out and never round downtime up to 100", () => {
  const entries = toUptimeEntries([
    unknownUptime("unknown"),
    measured("alldown", 0, DAY),
    measured("blip", 30 * DAY, 30_000),
    measured("perfect", DAY, 0),
    measured("typical", 9_987, 13),
  ]);
  assert.deepEqual(entries, [
    { checkId: "alldown", uptimePercentage: 0 },
    { checkId: "blip", uptimePercentage: 99.99 },
    { checkId: "perfect", uptimePercentage: 100 },
    { checkId: "typical", uptimePercentage: 99.87 },
  ]);
});

test("the public API reports an unknown uptime30d as null and a real 0 as 0", async () => {
  const results = [unknownUptime("unknown"), measured("alldown", 0, DAY)];
  const fields = await new UptimeCache().lookup("u1", ["unknown", "alldown"], {
    fetch24h: async () => new Map(),
    fetch30d: async () => ({ uptime: measuredUptimeMap(results), incomplete: new Set() }),
  });
  assert.equal(fields.get("unknown")?.uptime30d, null);
  assert.equal(fields.get("alldown")?.uptime30d, 0);
});

test("a badge with a null uptime does not show a percentage", () => {
  const svg = renderBadgeSvg("uptime", { name: "Site", status: "online", uptimePercentage: null });
  assert.doesNotMatch(svg, /\d%/);
});

const D1 = Date.parse("2026-12-19T00:00:00Z");
const segment = (state: string, startMs: number, endMs: number) => ({ state, start_ms: startMs, end_ms: endMs });

test("a raw fallback row is split at UTC midnight, excluded time in neither figure", () => {
  const raw = row("new", {
    covered_to_ms: D1 + DAY + 6 * HOUR,
    segments: [
      segment("no_data", D1, D1 + 20 * HOUR),
      segment("maintenance", D1 + 21 * HOUR, D1 + 22 * HOUR),
      segment("down", D1 + DAY - HOUR, D1 + DAY + 2 * HOUR),
      segment("blocked", D1 + DAY + 3 * HOUR, D1 + DAY + 4 * HOUR),
    ],
  });
  assert.deepEqual([...splitRawUptimeByDay(raw, D1)], [
    ["2026-12-19", { upMs: 2 * HOUR, downMs: HOUR }],
    ["2026-12-20", { upMs: 3 * HOUR, downMs: 2 * HOUR }],
  ]);
  // Created today: yesterday has no observation and is left out.
  const today = row("new", { covered_to_ms: D1 + DAY + HOUR, segments: [segment("no_data", D1, D1 + DAY)] });
  assert.deepEqual([...splitRawUptimeByDay(today, D1).keys()], ["2026-12-20"]);
});

test("daily uptime reads the table once and falls back for new checks", async () => {
  const yesterday = Math.floor(Date.now() / DAY) * DAY - DAY;
  answer = (q) => (isRaw(q)
    ? [row("new", { up_ms: DAY, covered_to_ms: yesterday + DAY, segments: [] })]
    : [{ website_id: "old", day: "2026-12-01", up_ms: 23 * HOUR, down_ms: HOUR }]);
  const { days: res } = await getDailyTimeWeightedUptime(["old", "new", "gone"], "daily", Date.now() - 89 * DAY);
  assert.deepEqual(res.get("old")?.get("2026-12-01"), { upMs: 23 * HOUR, downMs: HOUR });
  assert.deepEqual([...res.get("new")!.values()], [{ upMs: DAY, downMs: 0 }]);
  assert.equal(res.has("gone"), false);
  assert.equal(queries.length, 2);
});

const summary = (dayMs: number, extra: Row = {}) => ({
  day: new Date(dayMs), hasIssues: false, totalChecks: 24, issueCount: 0, onlineChecks: 24, offlineChecks: 0, ...extra,
});

test("heartbeat days keep their counts, gain measured time, and keep days only the SLA table has", () => {
  const days = buildHeartbeatDays(
    [summary(D1, { hasIssues: true, issueCount: 5, totalChecks: 29, offlineChecks: 5 }), summary(D1 + DAY)],
    new Map([
      ["2026-12-19", { upMs: DAY - 5 * MIN, downMs: 5 * MIN }],
      ["2026-10-02", { upMs: DAY - HOUR, downMs: HOUR }],
      ["2026-10-01", { upMs: DAY, downMs: 0 }],
      // Paused all day: no bar, or it would grey the bar of its group.
      ["2026-10-03", { upMs: 0, downMs: 0 }],
    ]),
  );
  const none = { totalChecks: 0, issueCount: 0, onlineChecks: 0, offlineChecks: 0 };
  assert.deepEqual(days, [
    { day: Date.parse("2026-10-01"), status: "online", ...none, upMs: DAY, downMs: 0 },
    { day: Date.parse("2026-10-02"), status: "offline", ...none, upMs: DAY - HOUR, downMs: HOUR },
    { day: D1, status: "offline", totalChecks: 29, issueCount: 5, onlineChecks: 24, offlineChecks: 5, upMs: DAY - 5 * MIN, downMs: 5 * MIN },
    // No SLA row that day: the fields are absent, not 0.
    { day: D1 + DAY, status: "online", totalChecks: 24, issueCount: 0, onlineChecks: 24, offlineChecks: 0 },
  ]);
});

test("a day whose failures were never confirmed downtime is not red", () => {
  const failures = { hasIssues: true, issueCount: 5, offlineChecks: 5 };
  const status = (uptime?: { upMs: number; downMs: number }) =>
    buildHeartbeatDays([summary(D1, failures)], uptime && new Map([["2026-12-19", uptime]]))[0].status;
  assert.equal(status({ upMs: DAY - HOUR, downMs: 0 }), "online");
  assert.equal(status({ upMs: 0, downMs: 0 }), "unknown");
  assert.equal(status({ upMs: DAY - HOUR, downMs: HOUR }), "offline");
  // Without SLA data the day stays as it was.
  assert.equal(status(), "offline");
});

test("a window of N days starts at UTC midnight and includes today", () => {
  const now = Date.parse("2026-12-20T23:59:59Z");
  assert.equal(new Date(uptimeWindowStart(30, now)).toISOString(), "2026-11-21T00:00:00.000Z");
  assert.equal(new Date(uptimeWindowStart(1, now)).toISOString(), "2026-12-20T00:00:00.000Z");
});

type CacheWrite = Record<string, { data: unknown[]; expiresAt: number }>;
type PageCache = Parameters<typeof getCachedHeartbeat>[3];
const isSla = (q: Query) => q.query.includes("check_sla_daily") || q.query.includes("@rollupVersion");

/** Runs fn with Firestore cache writes captured and the summary table offline. */
async function withStatusPageStubs(fn: (writes: CacheWrite[]) => Promise<void>, checkDoc?: Row) {
  const writes: CacheWrite[] = [];
  const realCollection = firestore.collection;
  const realDataset = BigQuery.prototype.dataset;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (firestore as any).collection = () => ({
    doc: (id: string) => ({
      id,
      set: async (v: CacheWrite) => { writes.push(v); },
      get: async () => ({ exists: !!checkDoc, data: () => checkDoc }),
    }),
  });
  // The summary table's schema check; it falls back to the stubbed history query.
  BigQuery.prototype.dataset = () => { throw new Error("offline"); };
  try {
    await fn(writes);
  } finally {
    firestore.collection = realCollection;
    BigQuery.prototype.dataset = realDataset;
  }
}

const utcToday = () => Math.floor(Date.now() / DAY) * DAY;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const ttlOf = (entry: { expiresAt: number }) => entry.expiresAt - Date.now();

test("a failed SLA read still returns the bars, cached for a minute; a page without SLA data for the hour", async () => {
  let slaFails = true;
  answer = (q) => {
    if (isSla(q)) {
      if (slaFails) throw new Error("bq");
      return [];
    }
    return [{ website_id: "a", day: { value: isoDay(utcToday()) }, total_checks: 10, issue_count: 0, has_issues: false }];
  };
  await withStatusPageStubs(async (writes) => {
    const failed = await getCachedHeartbeat("page", ["a"], "hb", null, "a");
    assert.equal(failed.entries[0].days.length, 1);
    assert.equal(failed.entries[0].days[0].status, "online");
    assert.ok(ttlOf(writes[0].heartbeat) <= UPTIME_RETRY_TTL_MS);
    // Within that minute the failing query is not repeated.
    let before = queries.length;
    await getCachedHeartbeat("page", ["a"], "hb", writes[0] as PageCache, "a");
    assert.equal(queries.length, before);

    slaFails = false;
    const empty = await getCachedHeartbeat("page", ["a"], "hb", null, "a");
    assert.equal("upMs" in empty.entries[0].days[0], false);
    assert.ok(ttlOf(writes[1].heartbeat) > 50 * MIN);
    before = queries.length;
    await getCachedHeartbeat("page", ["a"], "hb", writes[1] as PageCache, "a");
    assert.equal(queries.length, before);
  });
});

test("status page uptime is cached for a minute when a check could not be looked up", async () => {
  let rawFails = true;
  answer = (q) => {
    if (!isRaw(q)) return [row("old", { up_ms: DAY })];
    if (rawFails) throw new Error("bq");
    return [row("new", { up_ms: HOUR })];
  };
  await withStatusPageStubs(async (writes) => {
    assert.deepEqual([...await getCachedUptimeMap("page", ["old", "new"], "upt", null)], [["old", 100]]);
    assert.ok(ttlOf(writes[0].uptime) <= UPTIME_RETRY_TTL_MS);
    rawFails = false;
    assert.deepEqual([...await getCachedUptimeMap("page", ["old", "new"], "upt", null)], [["old", 100], ["new", 100]]);
    assert.ok(ttlOf(writes[1].uptime) > 50 * MIN);
  });
});

/** check_sla_daily for one check: every day fully up, except the downtime per day given. */
function slaTable(id: string, downByDaysAgo: Record<number, number>) {
  const rows = Array.from({ length: 95 }, (_, ago) => {
    const down = downByDaysAgo[ago] ?? 0;
    return { website_id: id, day: isoDay(utcToday() - ago * DAY), up_ms: DAY - down, down_ms: down };
  });
  return (q: Query): Row[] => {
    if (!q.query.includes("check_sla_daily")) return [];
    const { firstDay, lastDay } = q.params as unknown as Record<string, { value: string }>;
    const hit = rows.filter((r) => r.day >= firstDay.value && r.day <= lastDay.value);
    if (!q.query.includes("GROUP BY")) return hit;
    return [row(id, { up_ms: hit.reduce((n, r) => n + r.up_ms, 0), down_ms: hit.reduce((n, r) => n + r.down_ms, 0) })];
  };
}

async function requestUptimeBadge(checkId: string): Promise<{ svg: string; cacheControl: string }> {
  const headers: Record<string, string> = {};
  let svg = "";
  const res = {
    set(name: string, value: string) { headers[name] = value; return res; },
    setHeader(name: string, value: string) { headers[name] = value; return res; },
    getHeader() { return undefined; },
    header() { return res; },
    on() { return res; },
    status() { return res; },
    send(body: string) { svg = body; return res; },
    end() { return res; },
  };
  const req = { method: "GET", path: `/v1/badge/${checkId}`, query: { type: "uptime" }, headers: {}, ip: "1.1.1.1", socket: {}, get: () => undefined, header: () => undefined };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (badge as any)(req, res);
  // Empty the analytics buffer into the stubbed BigQuery, so its timer never
  // sends test views to the real table.
  await flushBadgeViews();
  return { svg, cacheControl: headers["Cache-Control"] };
}

test("badge, status page, uptime30d and the last 30 heartbeat days cover the same days", async () => {
  // 3 h down on the oldest day inside the window, a whole day down just before it.
  answer = slaTable("w1", { 29: 3 * HOUR, 30: DAY });
  const expected = uptimePercentage(30 * DAY - 3 * HOUR, 3 * HOUR)!; // 99.58333...
  await withStatusPageStubs(async () => {
    const { uptime } = await getLast30DaysUptime(["w1"], "agree");
    assert.equal(uptime.get("w1")?.uptimePercentage, expected);

    const page = await getCachedUptimeMap("page", ["w1"], "agree", null);
    assert.equal(page.get("w1"), 99.58);

    const { svg } = await requestUptimeBadge("w1");
    assert.match(svg, /99\.58%/);

    const { entries } = await getCachedHeartbeat("page", ["w1"], "agree", null, "w1");
    const last30 = entries[0].days.slice(-30);
    const sum = (key: "upMs" | "downMs") => last30.reduce((n, d) => n + (d[key] ?? 0), 0);
    assert.equal(uptimePercentage(sum("upMs"), sum("downMs")), expected);
    // Nothing older than a page shows: today and 60 days back.
    assert.equal(entries[0].days[0].day, utcToday() - 60 * DAY);
  }, { name: "Site", status: "online", userId: "agree" });
});

test("a status page shows today and 60 days back, however much the daily tables hold", async () => {
  const sla = slaTable("w3", { 61: DAY, 75: DAY });
  const summaries = Array.from({ length: 95 }, (_, ago) => ({
    website_id: "w3", day: { value: isoDay(utcToday() - ago * DAY) }, total_checks: 24, online_checks: 24, issue_count: ago > 60 ? 1 : 0, has_issues: ago > 60,
  }));
  answer = (q) => {
    if (!q.query.includes("check_daily_summaries")) return sla(q);
    const { startDate, endDate } = q.params as unknown as Record<string, Date>;
    return summaries.filter((r) => r.day.value >= isoDay(startDate.getTime()) && r.day.value <= isoDay(endDate.getTime()));
  };
  await withStatusPageStubs(async () => {
    // The summary table answers here; offline, its reader falls back to raw history.
    BigQuery.prototype.dataset = (() => ({ table: () => ({ exists: async () => [true], getMetadata: async () => [{}] }) })) as never;
    const { days } = (await getCachedHeartbeat("page", ["w3"], "long", null, "w3")).entries[0];
    assert.equal(days.length, 61);
    assert.equal(days[0].day, utcToday() - 60 * DAY);
    assert.ok(days.every((d) => d.status === "online"));
    const read = queries.find((q) => q.query.includes("check_daily_summaries"))!;
    assert.equal((read.params.startDate as Date).getTime(), utcToday() - 60 * DAY);
  });
});

test("a badge whose lookup failed is N/A for a minute at every cache, then for 5 minutes when it works", async () => {
  await withStatusPageStubs(async () => {
    answer = () => { throw new Error("bq"); };
    const failed = await requestUptimeBadge("w2");
    assert.match(failed.svg, /N\/A/);
    assert.equal(failed.cacheControl, "public, max-age=60, s-maxage=60");
    const before = queries.length;
    // Served from memory, still with the short max-age.
    assert.equal((await requestUptimeBadge("w2")).cacheControl, failed.cacheControl);
    assert.equal(queries.length, before);

    const realNow = Date.now;
    Date.now = () => realNow() + UPTIME_RETRY_TTL_MS + 1;
    try {
      answer = slaTable("w2", {});
      const healed = await requestUptimeBadge("w2");
      assert.match(healed.svg, /100%/);
      assert.equal(healed.cacheControl, "public, max-age=300, s-maxage=300");
    } finally {
      Date.now = realNow;
    }
  }, { name: "Site", status: "online", userId: "failing" });
});
