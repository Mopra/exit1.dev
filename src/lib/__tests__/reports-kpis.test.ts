import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { AccountReport } from "../../api/account-report";
import type { CheckReport } from "../../api/types";
import { fiftyMonitors, manyMonitors, oddMonitors, oneMonitor, sixMonitors } from "../reports/__fixtures__/reports.ts";
import { buildKpis, buildTrend, kpiNote, kpiNumbers, liveKpis, liveNote, liveTrend, trendWords, type Kpi } from "../reports/kpis.ts";
import { buildReportModel } from "../reports/model.ts";
import { bornMs } from "../reports/spans.ts";
import { roughly } from "../reports/words.ts";
import { uptimeText } from "../reports-ribbon.ts";
import { axisOf, panelOf, placeOf, scaleOf, tipOf, xOf } from "../trend-chart.ts";
import { type AbsoluteSpan, DAY, HOUR, makeCheck, makeReport, MIN, randomAccount, text, utc, ZONES, type ModelOptions } from "./reports-kit.ts";

// The real code behind the old page, not a copy. Node needs the endings that functions/src leaves out.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".")) return next(`${specifier}.ts`, context);
      throw error;
    }
  },
});
interface OldReport { uptimePercentage: number | null; outages: unknown[]; mtbiMs: number | null; totals: { downMs: number } }
const policy = "../../../functions/src/report-policy.ts";
const { buildReport } = (await import(policy)) as { buildReport: (input: unknown) => OldReport };

/** Spans as the rows of check_sla_daily that the old page read. Time before the monitor existed has no data. */
function oldReport(report: AccountReport, checkId: string, born: number, fromMs: number, toMs: number): OldReport {
  const names = { d: "down", m: "maintenance", b: "blocked", n: "no_data" };
  const rows = [];
  for (let start = Math.floor(report.historyStartMs / DAY) * DAY; start < report.dataThroughMs; start += DAY) {
    const coveredToMs = Math.min(start + DAY, report.dataThroughMs);
    const segments = (report.checks[checkId]?.spans ?? [])
      .map(([s, a, b]) => ({ state: names[s], startMs: Math.max(start, a + report.historyStartMs), endMs: Math.min(coveredToMs, b + report.historyStartMs) }))
      .filter((s) => s.endMs > s.startMs);
    rows.push({ checkId, day: new Date(start).toISOString().slice(0, 10), coveredToMs, segments });
  }
  return buildReport({ window: { startMs: Math.max(fromMs, born), endMs: toMs, limitedBy: null }, timeZone: "UTC", nowMs: report.dataThroughMs, rows: report.checks[checkId] ? rows : [], points: [] });
}

const sum = (list: readonly number[]): number => list.reduce((a, b) => a + b, 0);
const near = (a: number, b: number, where: string): void => assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)), `${where}: ${a} is not ${b}`);
const of = (kpis: Kpi[], key: Kpi["key"]): Kpi => kpis.find((k) => k.key === key)!;

test("random accounts: the numbers equal the rows, the headline and the chart", () => {
  let said = 0;
  let fair = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const [zone, at] = ZONES[seed % ZONES.length];
    const { report, checks } = randomAccount(seed, zone, utc(at), 20 + (seed * 7) % 120);
    const period = ([{ days: 7 }, { days: 30 }, { days: 90 }, { from: report.days[3], to: report.days[12] }, { from: report.days[9], to: report.days[9] }] as const)[seed % 5];
    const m = buildReportModel({ report, checks, period, scope: { kind: "all" }, nowMs: report.dataThroughMs });
    const where = `seed ${seed}, ${zone}`;
    const k = kpiNumbers(m, report);
    const kpis = buildKpis(m, report);
    near(k.downMs, sum(m.rows.map((r) => r.downMs)), where);
    assert.equal(k.incidents, sum(m.events.map((e) => e.outages.length)), where);
    if (m.rows.length === 1 && m.rows[0].uptime !== null) assert.equal(of(kpis, "uptime").value, uptimeText(m.rows[0]), where);

    const cut = m.rows.some((r) => r.downAtLeast || r.uncounted === "down");
    const headline = text(m.sub);
    if (headline.includes("All down time added up is ")) {
      said++;
      const d = of(kpis, "downtime");
      assert.ok(headline.includes(`All down time added up is ${roughly(k.downMs, cut)}`), where);
      assert.equal(`${d.prefix} ${d.value}`.trim(), roughly(k.downMs, cut), where);
    }
    if (!m.previous) assert.ok(kpis.filter((x) => x.key !== "response").every((x) => x.change === null), `${where}: no fair comparison`);
    else fair++;
    if (headline.includes("about the same as")) assert.match(of(kpis, "downtime").change!.text, /same/i, where);

    const { points } = buildTrend(m, report);
    near(sum(points.map((p) => p.downMs ?? 0)), k.downMs, `${where}, chart`);
    assert.equal(sum(points.map((p) => p.incidents ?? 0)), k.incidents, `${where}, chart`);
    for (const p of points) assert.ok(p.incidents !== null || (p.downMs === null && p.uptime === null), where);
  }
  assert.ok(said > 50 && fair > 20, `too few cases: ${said}, ${fair}`);
});

test("one monitor: the definitions of the old page", () => {
  let compared = 0;
  let carried = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const [zone, at] = ZONES[seed % ZONES.length];
    const { report, checks } = randomAccount(seed, zone, utc(at), 62);
    const m = buildReportModel({ report, checks: checks.slice(0, 1), period: { days: 30 }, scope: { kind: "all" }, nowMs: report.dataThroughMs });
    const [row] = m.rows;
    const old = oldReport(report, row.check.id, bornMs(report, row.check), m.period.fromMs, m.period.toMs);
    const k = kpiNumbers(m, report);
    const where = `seed ${seed}`;
    near(k.downMs, old.totals.downMs, where);
    if (old.uptimePercentage === null) assert.equal(k.uptime, null, where);
    else near(k.uptime! * 100, old.uptimePercentage, where);
    assert.equal(k.incidents, old.outages.length, where);
    if (row.carried) carried++;
    if (old.mtbiMs === null) assert.equal(k.mtbiMs, null, where);
    else {
      near(k.mtbiMs!, old.mtbiMs, where);
      compared++;
    }
  }
  assert.ok(compared > 50 && carried > 3, `too few cases: ${compared}, ${carried}`);
});

const THROUGH = utc("2026-12-31 14:00");
const build = (o: Omit<ModelOptions, "through">) => {
  const report = makeReport({ through: THROUGH, ...o });
  const checks = Object.keys(o.spans).map((id) => makeCheck(id, o.more?.[id]));
  const m = buildReportModel({ report, checks, period: o.period ?? { days: 30 }, scope: { kind: "all" }, nowMs: THROUGH + 15 * MIN });
  return { report, model: m, kpis: buildKpis(m, report) };
};
const down = (at: string, ms: number): AbsoluteSpan => ["d", utc(at), utc(at) + ms];

test("a group: time is added up, and MTBI is per monitor", () => {
  const { model: m, report, kpis } = build({ spans: { a: [down("2026-12-10", 2 * HOUR)], b: [down("2026-12-12", HOUR), down("2026-12-20", HOUR)] } });
  const each = m.period.toMs - m.period.fromMs;
  const k = kpiNumbers(m, report);
  assert.equal(k.uptime, (2 * each - 4 * HOUR) / (2 * each));
  assert.equal(k.mtbiMs, (2 * each) / 3);
  assert.deepEqual([of(kpis, "incidents").value, of(kpis, "downtime").value], ["3", "4 h"]);
  assert.equal(of(kpis, "mtbi").value, `${Math.round((2 * each) / 3 / DAY)} days`);
});

test("no fair number is a dash, with the reason", () => {
  const unmeasured = build({ spans: { a: null } }).kpis;
  for (const k of unmeasured) assert.equal(k.value, "-", k.key);
  assert.match(of(unmeasured, "uptime").help, /measured nothing/);
  const clean = build({ spans: { a: [] } }).kpis;
  assert.deepEqual([of(clean, "incidents").value, of(clean, "downtime").value, of(clean, "mtbi").value, of(clean, "response").value], ["0", "0 min", "-", "-"]);
  const dns = (ids: string[]) => build({ spans: Object.fromEntries(ids.map((id) => [id, []])), more: Object.fromEntries(ids.map((id) => [id, { type: "dns" as const }])) }).kpis;
  assert.equal(of(dns(["a"]), "uptime").value, "100%", "one DNS check shows its uptime, as on the old page");
  assert.match(of(dns(["a", "b"]), "uptime").help, /DNS/);
  const now = build({ spans: { a: [] }, more: { a: { status: "offline" } } }).kpis;
  assert.deepEqual([of(now, "incidents").value, of(now, "downtime").value], ["-", "-"]);
});

test("an outage we did not see end only has a lower limit", () => {
  const { kpis } = build({ spans: { a: [["d", THROUGH - 2 * HOUR, THROUGH]] }, more: { a: { status: "offline" } } });
  const d = of(kpis, "downtime");
  assert.deepEqual([d.prefix, d.value], ["at least", "2 h"]);
});

test("against the days before", () => {
  const { kpis } = build({ spans: { a: [down("2026-12-10", 2 * HOUR), down("2026-11-10", HOUR), down("2026-11-12", HOUR)] } });
  assert.match(of(kpis, "downtime").change!.text, /^Same as before$/);
  const fewer = of(kpis, "incidents").change!;
  assert.deepEqual([fewer.text, fewer.way, fewer.tone, fewer.spoken], ["from 2", "down", "good", "down from 2 in the 30 days before"]);
});

test("a day without data is a gap, and a single day is told by the hour", () => {
  const spans: AbsoluteSpan[] = [["n", utc("2026-12-20"), utc("2026-12-22")], down("2026-12-25 10:30", 45 * MIN)];
  const days = build({ spans: { a: spans } });
  const gap = buildTrend(days.model, days.report).points.filter((p) => p.incidents === null);
  assert.deepEqual(gap.map((p) => [p.title, p.downMs, p.uptime, trendWords(p)]), [["Sunday 20 December", null, null, ["Not measured"]], ["Monday 21 December", null, null, ["Not measured"]]]);
  const day = build({ spans: { a: spans }, period: { from: "2026-12-25", to: "2026-12-25" } });
  const trend = buildTrend(day.model, day.report);
  assert.equal(trend.unit, "hour");
  assert.deepEqual(trend.points.filter((p) => p.downMs).map((p) => [p.title, p.incidents, p.downMs]), [["25 Dec, 10:00 to 11:00", 1, 30 * MIN], ["25 Dec, 11:00 to 12:00", 0, 15 * MIN]]);
  const today = build({ spans: { a: [] }, period: { from: "2026-12-31", to: "2026-12-31" } });
  assert.equal(buildTrend(today.model, today.report).points.filter((p) => p.when === "later" && p.incidents === null).length, 10);
});

test("a day that only carries an outage, and a DNS check that was down, explain themselves", () => {
  const long = build({ spans: { a: [down("2026-12-20 12:00", 48 * HOUR)] } });
  const words = buildTrend(long.model, long.report).points.filter((p) => p.downMs).map((p) => trendWords(p)[0]);
  assert.deepEqual(words, ["1 incident", "no new incident, still down from before", "no new incident, still down from before"]);
  const mixed = build({ spans: { a: [], b: [down("2026-12-20 12:00", HOUR)] }, more: { b: { type: "dns" } } });
  const trend = buildTrend(mixed.model, mixed.report);
  assert.equal(trend.dnsLeftOut, 1);
  assert.deepEqual(trendWords(trend.points.find((p) => p.downMs)!), ["1 incident", "down 1 h", "100% up without DNS checks"]);
  assert.ok(trendWords(trend.points[0]).includes("100% up"));
});

test("response time only with facts", () => {
  for (const make of [oneMonitor, sixMonitors, fiftyMonitors, oddMonitors]) {
    const plain = make();
    assert.equal(buildTrend(plain.model, plain.report).hasResponse, false);
    assert.equal(of(buildKpis(plain.model, plain.report), "response").value, "-");
    const rich = make({ r2: true });
    assert.equal(buildTrend(rich.model, rich.report).hasResponse, true);
    assert.notEqual(of(buildKpis(rich.model, rich.report), "response").value, "-");
  }
});

const slice = (startMs: number, more = {}) => ({ day: new Date(startMs).toISOString().slice(0, 10), startMs, endMs: startMs + HOUR, upMs: HOUR, downMs: 0, outages: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0, avgResponseMs: 200, responseSamples: 10, ...more });
const answer = (more: Partial<CheckReport> = {}): CheckReport => ({
  timeZone: "UTC", startMs: THROUGH - 3 * HOUR, endMs: THROUGH, dataStartMs: THROUGH - 3 * HOUR,
  totals: { upMs: 2 * HOUR - 15 * MIN, downMs: 15 * MIN, maintenanceMs: 0, blockedMs: 0, noDataMs: HOUR }, uptimePercentage: 87.5,
  outages: [{ startMs: THROUGH - HOUR, endMs: THROUGH - 45 * MIN, ongoing: false }], mtbiMs: 2 * HOUR, response: { avgMs: 240, minMs: null, maxMs: null, samples: 1, skippedDays: 0 }, limitedBy: null, checks: { total: 0, online: 0, offline: 0 }, unit: "hour",
  slices: [slice(THROUGH - 3 * HOUR), slice(THROUGH - 2 * HOUR, { upMs: 0, avgResponseMs: null, responseSamples: 0 }), slice(THROUGH - HOUR, { upMs: 45 * MIN, downMs: 15 * MIN, outages: 1 })], ...more,
});

test("the last hours of one monitor, from the older answer", () => {
  const kpis = liveKpis(answer());
  assert.deepEqual(kpis.map((k) => `${k.prefix} ${k.value}`.trim()), ["87.50%", "1", "about 15 min", "about 2 h", "240 ms"]);
  const { points, unit } = liveTrend(answer());
  assert.equal(unit, "hour");
  assert.deepEqual(points.map((p) => [p.incidents, p.downMs, p.uptime, p.responseMs]), [[0, 0, 1, 200], [null, null, null, null], [1, 15 * MIN, 0.75, 200]]);
  assert.equal(liveNote(answer()), "Not counted in uptime: 1 h without data.");
  const added = { limitedBy: "created" as const, startMs: THROUGH - 2 * HOUR, dataStartMs: THROUGH - 2 * HOUR, totals: { upMs: 2 * HOUR, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0 } };
  assert.match(liveNote(answer(added))!, /^Data starts \d+ \w{3}, \d\d:\d\d\.$/);
  const nothing = liveKpis(answer({ uptimePercentage: null, dataStartMs: null, mtbiMs: null, outages: [], response: { avgMs: null, minMs: null, maxMs: null, samples: 0, skippedDays: 0 } }));
  assert.ok(nothing.every((k) => k.value === "-"));
});

test("one monitor over days: the average and its line from the older answer, the rest from the model", () => {
  const { model: m, report } = build({ spans: { a: [["m", utc("2026-12-10"), utc("2026-12-10 01:00")]] } });
  const old = answer({ response: { avgMs: 310, minMs: null, maxMs: null, samples: 1, skippedDays: 2 }, slices: [{ ...slice(utc("2026-12-12")), endMs: utc("2026-12-13"), avgResponseMs: 310 }] });
  const response = of(buildKpis(m, report, undefined, old), "response");
  assert.deepEqual([response.label, response.value, response.help], ["Avg response", "310 ms", "Average of the successful checks, without 2 days that had failures."]);
  const trend = buildTrend(m, report, undefined, old);
  assert.deepEqual(trend.points.filter((p) => p.responseMs !== null).map((p) => [p.title, p.responseMs]), [["Saturday 12 December", 310]]);
  assert.equal(of(buildKpis(m, report), "uptime").value, "100%");
  assert.equal(kpiNote(m, report), "Not counted in uptime: 1 h maintenance.");
});

test("an average below 1 ms is never 0 ms, and no answers is no number", () => {
  const avg = (avgMs: number | null) => of(liveKpis(answer({ response: { ...answer().response, avgMs } })), "response").value;
  assert.deepEqual([0.3, 0.99, 1, 1.4, 0, null].map(avg), ["under 1 ms", "under 1 ms", "1 ms", "1 ms", "-", "-"]);
  const point = liveTrend(answer({ slices: [slice(THROUGH - HOUR, { avgResponseMs: 0.3 })] })).points[0];
  assert.equal(trendWords(point, "average").at(-1), "average answer under 1 ms");
});

test("the tooltip stands beside its point and inside the chart", () => {
  for (const width of [300, 308, 700, 1150]) for (const count of [1, 2, 7, 24, 30, 90]) {
    const a = axisOf(count, width, 56, 8);
    for (let i = 0; i < count; i++) {
      const tip = tipOf(a, i, width);
      assert.ok(tip.maxWidth >= 140 && tip.maxWidth <= width, `${width} ${count} ${i}: ${tip.maxWidth}`);
      if (tip.left !== undefined) assert.ok(tip.left >= xOf(a, i) && Math.abs(tip.left + tip.maxWidth - width) < 1e-6);
      else assert.ok(width - tip.right! <= xOf(a, i) && Math.abs(width - tip.right! - tip.maxWidth) < 1e-6);
    }
  }
});

test("the drawing: scales, gaps and the pointer", () => {
  assert.deepEqual(["99.9%", "100%"], [scaleOf("uptime", [0.9995, 1])].flatMap((s) => [s.label(s.low), s.label(s.high)]));
  assert.equal(scaleOf("incidents", [3]).high, 3);
  assert.equal(scaleOf("downtime", [42 * MIN]).high, HOUR);
  assert.ok(scaleOf("downtime", [5000 * DAY]).high >= 5000 * DAY);
  const { model: m, report } = build({ spans: { a: [["n", utc("2026-12-20"), utc("2026-12-22")], down("2026-12-25 10:30", MIN)] } });
  const { points } = buildTrend(m, report);
  const axis = axisOf(points.length, 600, 56, 8);
  points.forEach((_, i) => assert.equal(placeOf(axis, xOf(axis, i)), i));
  assert.equal(panelOf(points, "uptime", axis, 0, 58).line.split("M").length - 1, 2, "the line breaks at the gap");
  assert.equal(panelOf(points, "downtime", axis, 0, 58).bars.length, 1);
});

test("1,000 monitors over 90 days stay quick", () => {
  const f = manyMonitors(1000, { days: 90, r2: true });
  const t = performance.now();
  buildKpis(f.model, f.report);
  buildTrend(f.model, f.report);
  const ms = performance.now() - t;
  assert.ok(ms < 1000, `${ms} ms`);
});
