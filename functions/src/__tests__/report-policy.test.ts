// The numbers behind the Reports page. Pure: no BigQuery, no Firestore.
import test from "node:test";
import assert from "node:assert/strict";
import { impureRequires } from "./pure-imports";
import { planHistoryFloorMs } from "../history-retention";
import type { SlaDailyRow, SlaSegment } from "../sla-math";
import {
  buildReport,
  legacyReportFields,
  MAX_REREAD_DAYS,
  planResponseRead,
  rawResponsePoint,
  reportUnit,
  resolveReportWindow,
  sliceBounds,
  splitSummaryDays,
  utcDaysIn,
  type ReportWindow,
  type ResponsePoint,
} from "../report-policy";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(`${iso}Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

const NOW = at("2026-12-20T15:00");
const win = (from: string, to: string): ReportWindow => ({ startMs: at(from), endMs: at(to), limitedBy: null });
const seg = (state: SlaSegment["state"], from: string, to: string): SlaSegment => ({ state, startMs: at(from), endMs: at(to) });

/** A fully watched UTC day, except for the segments given. */
const row = (day: string, segments: SlaSegment[] = []): SlaDailyRow =>
  ({ checkId: "c", day, coveredToMs: at(`${day}T00:00`) + DAY, segments });
const rowsFor = (from: string, to: string, segments: Record<string, SlaSegment[]> = {}) =>
  utcDaysIn(at(from), at(to)).map((day) => row(day, segments[day]));

const report = (window: ReportWindow, rows: SlaDailyRow[], points: ResponsePoint[] = [], timeZone = "UTC") =>
  buildReport({ window, timeZone, nowMs: NOW, rows, points });

const answers = (day: string, avgMs: number | null, samples: number): ResponsePoint => ({
  startMs: at(`${day}T00:00`), totalChecks: samples, onlineChecks: samples, offlineChecks: 0, samples, avgMs, minMs: avgMs, maxMs: avgMs,
});

test("the rules import no database, no HTTP and no functions runtime", () => {
  // The BigQuery package is there for its date() value only, through the SLA SQL.
  assert.deepEqual(impureRequires("report-policy").filter((name) => name !== "@google-cloud/bigquery"), []);
});

// ── Range and plan ──────────────────────────────────────────────────────────

const resolve = (days: number, tier: "free" | "indie" | "nano" | "pro", createdAtMs: number | null = null, failedOpen = false) =>
  resolveReportWindow({
    startDate: NOW - days * DAY, endDate: NOW, nowMs: NOW, createdAtMs,
    planFloorMs: planHistoryFloorMs({ tier, failedOpen }, NOW),
  });

test("each plan reads as far back as it is sold, and no further", () => {
  for (const [tier, days] of [["free", 60], ["indie", 90], ["nano", 365], ["pro", 1095]] as const) {
    assert.deepEqual(resolve(days, tier), { startMs: NOW - days * DAY, endMs: NOW, limitedBy: null }, `${tier} gets all of its days`);
    const beyond = resolve(days + 30, tier);
    assert.equal(iso(beyond.startMs), iso(NOW - days * DAY - 15 * HOUR), `${tier} is cut at the start of its oldest day`);
    assert.equal(beyond.limitedBy, "plan");
  }
});

test("a failed plan lookup does not hide paid history", () => {
  assert.equal(resolve(1000, "free", null, true).limitedBy, null);
});

test("a range from before the plan or the check is empty, not inverted", () => {
  const old = { startDate: NOW - 200 * DAY, endDate: NOW - 190 * DAY, nowMs: NOW };
  const plan = resolveReportWindow({ ...old, planFloorMs: NOW - 60 * DAY, createdAtMs: null });
  assert.equal(plan.endMs, plan.startMs);
  assert.equal(plan.limitedBy, "plan");
  const created = resolveReportWindow({ ...old, planFloorMs: NOW - 1095 * DAY, createdAtMs: NOW - 5 * DAY });
  assert.equal(created.endMs, created.startMs);
  assert.equal(created.limitedBy, "created");
  const r = report(plan, []);
  assert.deepEqual([r.uptimePercentage, r.dataStartMs, r.slices.length, r.outages.length], [null, null, 0, 0]);
});

test("a range never ends after now", () => {
  assert.equal(resolveReportWindow({ startDate: NOW - DAY, endDate: NOW + DAY, nowMs: NOW, planFloorMs: 0, createdAtMs: null }).endMs, NOW);
});

// ── Uptime and outages ──────────────────────────────────────────────────────

test("60 and 90 days count outages from the whole range", () => {
  const rows = rowsFor("2026-09-21T00:00", "2026-12-20T15:00", {
    "2026-10-01": [seg("down", "2026-10-01T10:00", "2026-10-01T12:00")],
    "2026-11-01": [seg("down", "2026-11-01T10:00", "2026-11-01T11:00")],
    "2026-12-10": [seg("down", "2026-12-10T10:00", "2026-12-10T10:30")],
  });
  const of = (days: number) => report({ startMs: NOW - days * DAY, endMs: NOW, limitedBy: null }, rows);
  assert.deepEqual([30, 60, 90].map((d) => of(d).outages.length), [1, 2, 3]);
  assert.deepEqual([30, 60, 90].map((d) => of(d).totals.downMs / MIN), [30, 90, 210]);
  assert.equal(of(90).uptimePercentage, 100 * (1 - 3.5 / (90 * 24)));
  assert.equal(of(90).mtbiMs, 30 * DAY);
  assert.equal(of(90).slices.reduce((n, s) => n + s.outages, 0), 3);
  assert.equal(of(90).slices.reduce((n, s) => n + s.downMs, 0), of(90).totals.downMs);
});

test("blocked, maintenance and missing time are neither up nor down", () => {
  const r = report(win("2026-12-10T00:00", "2026-12-13T00:00"), [
    row("2026-12-10", [seg("blocked", "2026-12-10T00:00", "2026-12-10T12:00"), seg("down", "2026-12-10T12:00", "2026-12-10T13:12")]),
    row("2026-12-11", [seg("maintenance", "2026-12-11T00:00", "2026-12-12T00:00")]),
    // 2026-12-12 has no row: the check was paused.
  ]);
  assert.deepEqual(
    [r.totals.upMs, r.totals.downMs, r.totals.blockedMs, r.totals.maintenanceMs, r.totals.noDataMs].map((ms) => ms / HOUR),
    [10.8, 1.2, 12, 24, 24],
  );
  assert.equal(r.uptimePercentage, 90);
  assert.equal(r.outages.length, 1);
  // Measured time per outage, not the whole range.
  assert.equal(r.mtbiMs, 12 * HOUR);
});

test("nothing measured is null, distinct from down", () => {
  const range = win("2026-12-10T00:00", "2026-12-12T00:00");
  const empty = report(range, []);
  assert.deepEqual([empty.uptimePercentage, empty.mtbiMs, empty.response.avgMs, empty.dataStartMs], [null, null, null, null]);
  const blocked = report(range, rowsFor("2026-12-10T00:00", "2026-12-12T00:00", {
    "2026-12-10": [seg("blocked", "2026-12-10T00:00", "2026-12-11T00:00")],
    "2026-12-11": [seg("blocked", "2026-12-11T00:00", "2026-12-12T00:00")],
  }));
  assert.equal(blocked.uptimePercentage, null);
  assert.equal(blocked.dataStartMs, range.startMs);
  const down = report(range, rowsFor("2026-12-10T00:00", "2026-12-12T00:00", {
    "2026-12-10": [seg("down", "2026-12-10T00:00", "2026-12-11T00:00")],
    "2026-12-11": [seg("down", "2026-12-11T00:00", "2026-12-12T00:00")],
  }));
  assert.equal(down.uptimePercentage, 0);
  assert.equal(down.outages.length, 1, "one outage over midnight is one outage");
});

test("data that starts inside the range says since when, and a later gap does not move it", () => {
  const r = report(win("2026-12-01T00:00", "2026-12-10T00:00"), [
    row("2026-12-04", [seg("no_data", "2026-12-04T00:00", "2026-12-04T09:30")]),
    row("2026-12-05"),
    row("2026-12-08"),
    row("2026-12-09"),
  ]);
  assert.equal(iso(r.dataStartMs!), "2026-12-04T09:30");
  assert.equal(r.uptimePercentage, 100);
  assert.deepEqual(r.slices.map((s) => s.upMs / HOUR), [0, 0, 0, 14.5, 24, 0, 0, 24, 24]);
});

test("an outage is ongoing only when it reaches now", () => {
  const rows = [{ ...row("2026-12-20", [seg("down", "2026-12-20T14:00", "2026-12-20T15:00")]), coveredToMs: NOW }];
  assert.equal(report(win("2026-12-20T00:00", "2026-12-20T15:00"), rows).outages[0].ongoing, true);
  assert.equal(report(win("2026-12-20T00:00", "2026-12-20T14:30"), rows).outages[0].ongoing, false);
});

// ── Days and hours ──────────────────────────────────────────────────────────

const days = (window: ReportWindow, timeZone: string) =>
  sliceBounds(window, "day", timeZone).map((s) => [s.day, (s.fullEndMs - s.fullStartMs) / HOUR]);

test("three picked days are three days, west and east of UTC", () => {
  for (const [timeZone, from, to] of [
    ["America/Los_Angeles", "2026-12-29T08:00", "2027-01-01T08:00"],
    ["UTC", "2026-12-29T00:00", "2027-01-01T00:00"],
    ["Europe/Copenhagen", "2026-12-28T23:00", "2026-12-31T23:00"],
    ["Pacific/Auckland", "2026-12-28T11:00", "2026-12-31T11:00"],
    ["Asia/Kolkata", "2026-12-28T18:30", "2026-12-31T18:30"],
  ]) {
    assert.deepEqual(days(win(from, to), timeZone), [["2026-12-29", 24], ["2026-12-30", 24], ["2026-12-31", 24]], timeZone);
  }
});

test("the days the clocks change are 23 and 25 hours, and nothing is counted twice", () => {
  const spring = win("2026-03-27T23:00", "2026-03-30T22:00");
  assert.deepEqual(days(spring, "Europe/Copenhagen"), [["2026-03-28", 24], ["2026-03-29", 23], ["2026-03-30", 24]]);
  const autumn = win("2026-10-31T07:00", "2026-11-03T08:00");
  assert.deepEqual(days(autumn, "America/Los_Angeles"), [["2026-10-31", 24], ["2026-11-01", 25], ["2026-11-02", 24]]);
  const r = report(autumn, rowsFor("2026-10-31T00:00", "2026-11-04T00:00"), [], "America/Los_Angeles");
  assert.deepEqual(r.slices.map((s) => s.upMs / HOUR), [24, 25, 24]);
  assert.equal(r.totals.upMs, 73 * HOUR);
});

test("an outage over a month end is split between the local days", () => {
  const r = report(win("2026-11-28T23:00", "2026-12-02T23:00"), rowsFor("2026-11-28T00:00", "2026-12-03T00:00", {
    // 22:00 to 01:00 in Copenhagen.
    "2026-11-30": [seg("down", "2026-11-30T21:00", "2026-12-01T00:00")],
  }), [], "Europe/Copenhagen");
  assert.deepEqual(r.slices.map((s) => [s.day, s.downMs / HOUR, s.outages]), [
    ["2026-11-29", 0, 0], ["2026-11-30", 2, 1], ["2026-12-01", 1, 0], ["2026-12-02", 0, 0],
  ]);
});

test("a short range is cut into local hours, also in a half hour zone", () => {
  const range = win("2026-12-20T03:10", "2026-12-20T05:40");
  assert.equal(reportUnit(range), "hour");
  assert.deepEqual(
    sliceBounds(range, "hour", "Asia/Kolkata").map((s) => iso(s.fullStartMs)),
    ["2026-12-20T02:30", "2026-12-20T03:30", "2026-12-20T04:30", "2026-12-20T05:30"],
  );
  const r = report(range, [row("2026-12-20")]);
  assert.deepEqual(r.slices.map((s) => s.upMs / MIN), [50, 60, 40]);
});

// ── Response time ───────────────────────────────────────────────────────────

test("a summary is trusted only for a day without failures", () => {
  const { points, reread } = splitSummaryDays([
    { day: "2026-12-02", total_checks: 40, online_checks: 20, offline_checks: 18, avg_response_time: 15_000, min_response_time: 90, max_response_time: 30_000 },
    { day: "2026-12-01", total_checks: 24, online_checks: 24, offline_checks: 0, avg_response_time: 200, min_response_time: 100, max_response_time: 300 },
    { day: "2026-12-03", total_checks: 50, online_checks: 0, offline_checks: 50, avg_response_time: 30_000 },
    { day: "2026-12-04", total_checks: 24, online_checks: 24, offline_checks: 0, avg_response_time: null },
  ]);
  assert.deepEqual(points.map((p) => p.avgMs), [null, 200, null, null]);
  assert.deepEqual(reread, ["2026-12-02"], "a day without one answer has nothing to read");

  const range = win("2026-12-01T00:00", "2026-12-05T00:00");
  const rows = rowsFor("2026-12-01T00:00", "2026-12-05T00:00");
  const r = report(range, rows, points);
  assert.deepEqual([r.response.avgMs, r.response.minMs, r.response.maxMs, r.response.skippedDays], [200, 100, 300, 1]);

  // Read again: 20 answers of 100 ms instead of the 15 s average.
  const read = { anchorMs: at("2026-12-02T00:00"), slotMs: DAY, startMs: 0, endMs: 0, days: reread };
  const fresh = rawResponsePoint({ slot: 0, total_checks: 40, online_checks: 20, offline_checks: 18, samples: 20, avg_response_time: 100, min_response_time: 90, max_response_time: 120 }, read);
  const fixed = report(range, rows, [points[1], fresh]);
  assert.equal(fixed.response.avgMs, (24 * 200 + 20 * 100) / 44);
  assert.equal(fixed.response.skippedDays, 0);
  assert.deepEqual(fixed.checks, { total: 64, online: 44, offline: 18 });
});

test("only the newest days with failures are read again", () => {
  const all = utcDaysIn(at("2026-01-01T00:00"), at("2026-12-01T00:00"));
  const { reread } = splitSummaryDays(all.map((day) => ({ day, total_checks: 2, online_checks: 1, avg_response_time: 5 })));
  assert.deepEqual(reread, all.slice(-MAX_REREAD_DAYS));
});

test("every UTC day's response time lands in one local day", () => {
  const points = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01"].map((day, i) => answers(day, 100 * (i + 1), 10));
  // A finished range: the UTC day after it is not pulled in.
  const avg = (from: string, to: string, timeZone: string) =>
    buildReport({ window: win(from, to), timeZone, nowMs: at("2027-01-05T00:00"), rows: [], points }).slices.map((s) => s.avgResponseMs);
  assert.deepEqual(avg("2026-12-29T08:00", "2027-01-01T08:00", "America/Los_Angeles"), [200, 300, 400]);
  assert.deepEqual(avg("2026-12-28T23:00", "2026-12-31T23:00", "Europe/Copenhagen"), [200, 300, 400]);
  // 13 hours ahead: most of the 29th there is the 28th in UTC.
  assert.deepEqual(avg("2026-12-28T11:00", "2026-12-31T11:00", "Pacific/Auckland"), [100, 200, 300]);

  // An unfinished today: the newest UTC day has its middle after the last local day ends.
  const unfinished = (from: string, now: string, timeZone: string, samples: number[]) => {
    const r = buildReport({
      window: win(from, now), timeZone, nowMs: at(now), rows: [],
      points: utcDaysIn(at(from), at(now)).map((day, i) => answers(day, 100 * (i + 1), samples[i])),
    });
    assert.equal(r.response.samples, r.slices.reduce((n, s) => n + s.responseSamples, 0));
    return r.slices.map((s) => [s.day, s.avgResponseMs, s.responseSamples]);
  };
  // 20:00 on the 30th in Los Angeles, 04:00 on the 31st in UTC.
  assert.deepEqual(unfinished("2026-12-29T08:00", "2026-12-31T04:00", "America/Los_Angeles", [24, 30, 10]),
    [["2026-12-29", 100, 24], ["2026-12-30", 225, 40]]);
  // 22:00 on the 30th in Auckland, 09:00 on the 30th in UTC.
  assert.deepEqual(unfinished("2026-12-28T11:00", "2026-12-30T09:00", "Pacific/Auckland", [24, 30, 10]),
    [["2026-12-29", 100, 24], ["2026-12-30", 225, 40]]);
});

test("a UTC day that mostly lies outside the range is left out, unless the check began in it", () => {
  // The 28th in Copenhagen's picked 29th: one hour of it is inside.
  const points = [answers("2026-12-28", 900, 23), answers("2026-12-29", 100, 24), answers("2026-12-30", 100, 24)];
  const range = win("2026-12-28T23:00", "2026-12-30T23:00");
  assert.deepEqual(report(range, [], points, "Europe/Copenhagen").slices.map((s) => s.responseSamples), [24, 24]);
  const created = report({ ...range, limitedBy: "created" }, [], points, "Europe/Copenhagen");
  assert.deepEqual(created.slices.map((s) => s.responseSamples), [47, 24]);
  assert.equal(created.response.samples, 71);
});

test("summaries cover the closed days and raw history the open ones, without overlap", () => {
  const span = (s: { startMs: number; endMs: number } | null) => s && [iso(s.startMs), iso(s.endMs)];
  const open = planResponseRead({ startMs: NOW - 7 * DAY, endMs: NOW, limitedBy: null }, { startMs: at("2026-12-20T00:00"), endMs: NOW });
  assert.deepEqual(span(open.summaries), ["2026-12-13T00:00", "2026-12-20T00:00"]);
  assert.deepEqual(open.openDays, ["2026-12-20"]);
  const past = planResponseRead(win("2026-10-01T22:00", "2026-10-11T22:00"), null);
  assert.deepEqual(span(past.summaries), ["2026-10-01T00:00", "2026-10-11T22:00"]);
  assert.deepEqual(past.openDays, []);
});

// ── Older tabs ──────────────────────────────────────────────────────────────

test("tabs from before `report` get every old field, with the new numbers", () => {
  const r = report(win("2026-12-07T00:00", "2026-12-17T00:00"), rowsFor("2026-12-07T00:00", "2026-12-17T00:00", {
    "2026-12-08": [seg("blocked", "2026-12-08T00:00", "2026-12-09T00:00")],
    "2026-12-09": [seg("down", "2026-12-09T00:00", "2026-12-09T21:36")],
  }), [answers("2026-12-07", 200, 10)]);
  const old = legacyReportFields(r);
  assert.deepEqual(Object.keys(old), ["stats", "incidents", "responseTimeBuckets", "bucketSizeMs"]);
  assert.deepEqual(Object.keys(old.stats), [
    "totalChecks", "onlineChecks", "offlineChecks", "uptimePercentage", "totalDurationMs", "onlineDurationMs", "offlineDurationMs",
    "responseSampleCount", "avgResponseTime", "minResponseTime", "maxResponseTime",
  ]);
  // They print onlineDurationMs / totalDurationMs.
  assert.equal(old.stats.onlineDurationMs / old.stats.totalDurationMs, 0.9);
  assert.deepEqual(old.incidents, [{ startedAt: at("2026-12-09T00:00"), endedAt: at("2026-12-09T21:36") }]);
  assert.deepEqual(old.responseTimeBuckets, [{ bucketStart: at("2026-12-07T00:00"), avgResponseTime: 200, sampleCount: 10 }]);
  assert.equal(old.bucketSizeMs, DAY);
});

test("their weekly bars still start at multiples of seven days", () => {
  const r = report(win("2026-11-01T00:00", "2026-12-01T00:00"), [], utcDaysIn(at("2026-11-01T00:00"), at("2026-12-01T00:00")).map((d) => answers(d, 100, 1)));
  const old = legacyReportFields(r);
  assert.equal(old.bucketSizeMs, 7 * DAY);
  assert.ok(old.responseTimeBuckets.every((b) => b.bucketStart % (7 * DAY) === 0));
  assert.equal(old.responseTimeBuckets.reduce((n, b) => n + b.sampleCount, 0), 30);
});
