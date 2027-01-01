// The daily facts in the answer: what started each outage, held alarms, speed.
import test from "node:test";
import assert from "node:assert/strict";

import { buildAccountReport, readRange, toReportHistory, type ReportScope } from "../account-report-policy";
import { buildAccountReportSql, toReportRow } from "../account-report-sql";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(`${iso}Z`);
const dayOf = (iso: string) => at(`${iso}T00:00`) / DAY;

const THROUGH = at("2026-12-30T14:10");
const scope = (extra: Partial<ReportScope> = {}): ReportScope =>
  ({ history: "short", endDay: null, dataThroughMs: THROUGH, nowMs: THROUGH, planDays: 1095, ...extra });

type Row = Record<string, unknown>;
/** A row as BigQuery answers the joined query: up all the time, except for these outages. */
const row = (downs: Array<[string, string]>, facts: Row = {}): Row => ({
  website_id: "c1", first_day: dayOf("2026-06-01"), last_day: dayOf("2026-12-30"), days_with_rows: [], partial_days: [],
  segments: downs.map(([a, b]) => ({ state: "down", start_ms: at(a), end_ms: at(b) })),
  outages: null, held: null, speed: null, ...facts,
});
const outage = (start: string, extra: Row = {}): Row => ({
  start_ms: at(start), first_failure_ms: null, error: "read ECONNRESET", status_code: 0, region: "vps-eu-1", peer_region: null, peer_status: null,
  peer_checked_ms: null, alert_sent: null, ips: [], org: null, cdn: null, ...extra,
});
const answer = (rows: Row[], s = scope(), timeZone = "UTC") =>
  buildAccountReport(toReportHistory(rows.map(toReportRow), readRange(s)!, THROUGH), s, timeZone);

test("the joined query is bounded by account and day in both tables", () => {
  const sql = buildAccountReportSql({ facts: true });
  for (const bound of ["user_id = @userId", "day >= @firstDay", "day <= @lastDay"]) assert.equal(sql.split(bound).length, 3, bound);
  assert.ok(!buildAccountReportSql({ facts: false }).includes("facts"));
});

test("an outage gets its facts, and the error text stays behind", () => {
  const r = answer([row([["2026-12-10T10:00", "2026-12-10T11:00"]], {
    outages: [outage("2026-12-10T10:00", {
      first_failure_ms: at("2026-12-10T09:58"), error: "HTTP 503: <h1>Internal host db7.corp</h1>", status_code: 503,
      peer_region: "vps-us-1", peer_status: "offline", peer_checked_ms: at("2026-12-10T09:59"), alert_sent: false, ips: ["203.0.113.7"], org: "Example Hosting", cdn: "cloudflare",
    })],
  })], scope(), "Europe/Copenhagen");
  const start = at("2026-12-10T10:00") - r.historyStartMs;
  assert.deepEqual(r.checks.c1.outages, [{
    start, firstFailure: start - 2 * MIN, cause: "gateway", statusCode: 503, region: "vps-eu-1",
    peer: { region: "vps-us-1", agreed: true, at: start - MIN }, alertSent: false, ips: ["203.0.113.7"], org: "Example Hosting", cdn: "cloudflare",
  }]);
  assert.equal(r.checks.c1.spans[0][1], start);
  assert.equal(r.factsThroughMs, THROUGH);
  assert.doesNotMatch(JSON.stringify(r), /db7|HTTP 503/);
});

test("what is not known is null, and an unclear second region was not asked", () => {
  const r = answer([row([["2026-12-10T10:00", "2026-12-10T11:00"]], { outages: [outage("2026-12-10T10:00", { error: null, status_code: -1, region: null, peer_region: "vps-us-1", peer_status: "unknown" })] })]);
  const { start, ...rest } = r.checks.c1.outages![0];
  assert.equal(start, at("2026-12-10T10:00") - r.historyStartMs);
  assert.deepEqual(rest, { firstFailure: null, cause: "other", statusCode: null, region: null, peer: null, alertSent: null, ips: [], org: null, cdn: null });
});

test("a second region that got an answer did not agree", () => {
  const r = answer([row([["2026-12-10T10:00", "2026-12-10T11:00"]], { outages: [outage("2026-12-10T10:00", { peer_region: "vps-us-1", peer_status: "online" })] })]);
  assert.deepEqual(r.checks.c1.outages![0].peer, { region: "vps-us-1", agreed: false, at: null });
});

test("no facts is a missing field, never an empty list", () => {
  const r = answer([row([["2026-12-10T10:00", "2026-12-10T11:00"]])]);
  assert.deepEqual(Object.keys(r.checks.c1), ["spans"]);
  // One outage of two without facts: the other keeps its own.
  const half = answer([row([["2026-12-10T10:00", "2026-12-10T11:00"], ["2026-12-11T10:00", "2026-12-11T11:00"]], { outages: [outage("2026-12-11T10:00")] })]);
  assert.deepEqual(half.checks.c1.outages!.map((o) => o.start), [half.checks.c1.spans[1][1]]);
});

test("facts without a down span that starts there are left out, also for one that runs in from before", () => {
  const runsIn = row([["2026-10-29T20:00", "2026-10-30T02:00"]], { outages: [outage("2026-10-29T20:00"), outage("2026-12-10T10:00"), outage("2026-12-30T14:12")] });
  const s = scope({ planDays: 60 });
  assert.equal("outages" in answer([runsIn], s).checks.c1, false);
  // A first failure before the first day stays, as a negative time.
  const early = answer([row([["2026-10-31T00:01", "2026-10-31T00:30"]], { outages: [outage("2026-10-31T00:01", { first_failure_ms: at("2026-10-30T23:59") })] })], s);
  assert.deepEqual([early.checks.c1.outages![0].start, early.checks.c1.outages![0].firstFailure], [MIN, -MIN]);
});

test("held alarms: sorted, once each, none from before the first day or after the data", () => {
  const held = ["2026-12-20T10:00", "2026-10-31T00:00", "2026-10-30T23:59", "2026-12-20T10:00", "2026-12-30T14:10"].map(at);
  const r = answer([row([], { held })], scope({ planDays: 60 }));
  assert.equal(r.historyStartMs, at("2026-10-31T00:00"));
  assert.deepEqual(r.checks.c1.held, [0, at("2026-12-20T10:00") - r.historyStartMs]);
});

// ── Speed ───────────────────────────────────────────────────────────────────

const speedText = (days: string[], entry = "200,300,60") => days.map((d) => `${dayOf(d)},${entry}`).join(";");
const daysBack = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => new Date(THROUGH - (from + i) * DAY).toISOString().slice(0, 10));

test("speed: one entry per UTC day, null for a gap, never 0", () => {
  const r = answer([row([], { speed: `${dayOf("2026-12-30")},120,,;${dayOf("2026-12-28")},0,1,` })]);
  const speed = r.checks.c1.speed!;
  assert.equal(speed.firstUtcDay, r.days[0]);
  assert.deepEqual([speed.typicalMs.length, speed.slowMs.length], [62, 62]);
  assert.deepEqual(speed.typicalMs.slice(-3), [1, null, 120]);
  assert.deepEqual(speed.slowMs.slice(-3), [1, null, null]);
  assert.deepEqual(speed.firstByte, { d7: null, d30: null, d90: null });
});

test("speed: the first entry is the UTC day whose noon is in the first local day", () => {
  for (const [zone, first] of [["Europe/Copenhagen", 0], ["Pacific/Kiritimati", 0], ["Etc/GMT+12", 1], ["America/Los_Angeles", 0]] as const) {
    const r = answer([row([], { speed: speedText(daysBack(0, 70)) })], scope(), zone);
    const { firstUtcDay, typicalMs } = r.checks.c1.speed!;
    const noon = at(`${firstUtcDay}T12:00`);
    assert.ok(noon >= r.dayStartsMs[0] && noon - DAY < r.dayStartsMs[0], `${zone} ${firstUtcDay} ${first}`);
    assert.equal(at(`${firstUtcDay}T00:00`) + (typicalMs.length - 1) * DAY, at("2026-12-30T00:00"), zone);
  }
});

test("speed: the share of the first byte is a median, and never reaches past the plan", () => {
  const long = scope({ history: "long" });
  const speed = [speedText(daysBack(0, 6), "200,300,60"), speedText(daysBack(7, 29), "200,300,40"), speedText(daysBack(30, 89), "200,300,20")].join(";");
  assert.deepEqual(answer([row([], { speed })], long).checks.c1.speed!.firstByte, { d7: 0.6, d30: 0.4, d90: 0.2 });
  // A longer answer from the cache, read after a downgrade.
  const history = toReportHistory([toReportRow(row([], { speed }))], readRange(long)!, THROUGH);
  const free = buildAccountReport(history, { ...long, planDays: 60 }, "UTC").checks.c1.speed!;
  assert.equal(free.typicalMs.length, 61);
  assert.deepEqual(free.firstByte, { d7: 0.6, d30: 0.4, d90: null });
  // Three measured days are too few.
  assert.equal(answer([row([], { speed: speedText(daysBack(0, 2)) })], long).checks.c1.speed!.firstByte.d7, null);
});

test("speed from before the first day alone is no speed", () => {
  assert.equal("speed" in answer([row([], { speed: speedText(["2026-10-30"]) })], scope({ planDays: 60 })).checks.c1, false);
});
