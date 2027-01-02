import test from "node:test";
import assert from "node:assert/strict";
import type { ReportModel, VerdictPart } from "../reports/model-types";
import { manyMonitors, reportFixtures } from "../reports/__fixtures__/reports.ts";
import { formatAbout } from "../reports/format.ts";
import { atLeast, roughly } from "../reports/words.ts";
import { buildReportModel } from "../reports/model.ts";
import { type AbsoluteSpan, DAY, HOUR, makeCheck, makeReport, MIN, randomAccount, text, utc, ZONES } from "./reports-kit.ts";

// ------------------------------------------------------------------ fixtures

test("facts of R2 travel with their outage", () => {
  const { sixR2: f } = reportFixtures;
  const m = buildReportModel({ report: f.report, checks: f.checks, nowMs: f.nowMs, period: { days: 30 }, scope: { kind: "all" } });
  assert.ok(m.rows.flatMap((r) => r.outages).every((o) => o.facts));
});

test("without R2 data, or with fields that hold nothing, the page is the one of R1", () => {
  const build = (f: typeof reportFixtures.one, report = f.report) => buildReportModel({ report, checks: f.checks, nowMs: f.nowMs, period: { days: 30 }, scope: { kind: "all" } });
  const pairs = [["one", "oneR2"], ["six", "sixR2"], ["fifty", "fiftyR2"], ["odd", "oddR2"]] as const;
  for (const [plain, rich] of pairs) {
    const r1 = build(reportFixtures[plain]);
    const noJob = { ...reportFixtures[rich].report };
    delete noJob.factsThroughMs;
    const same = (m: ReportModel) => JSON.parse(JSON.stringify(m, (k, v: unknown) => (k === "facts" ? undefined : v))) as unknown;
    assert.deepEqual(same(build(reportFixtures[rich], noJob)), same(r1), `${plain}: fields without factsThroughMs`);
    assert.deepEqual(build(reportFixtures[plain], { ...reportFixtures[plain].report, factsThroughMs: 1 }), r1, `${plain}: the job ran, but left nothing`);
  }
});

test("1,000 monitors in under 200 ms", () => {
  const f = manyMonitors(1000, { days: 90, r2: true });
  const run = (): number => {
    const start = performance.now();
    buildReportModel({ report: f.report, checks: f.checks, nowMs: f.nowMs, period: { days: 90 }, scope: { kind: "all" } });
    return performance.now() - start;
  };
  const times = [run(), run(), run(), run(), run()].sort((a, b) => a - b);
  assert.ok(times[2] < 200, `median ${times[2]} ms`);
});

test("the largest report allowed, 30,000 spans, and everybody down at once", () => {
  const start = utc("2026-12-10");
  const spans = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`m${i}`, Array.from({ length: 30 }, (_, k): AbsoluteSpan => ["d", start + k * 6 * HOUR + (i % 200) * 1000, start + k * 6 * HOUR + HOUR])]));
  const report = makeReport({ through: utc("2026-12-31 14:10"), spans });
  const t = performance.now();
  const m = buildReportModel({ report, checks: Object.keys(spans).map((id) => makeCheck(id)), period: { days: 30 }, scope: { kind: "all" }, nowMs: report.dataThroughMs });
  const ms = performance.now() - t;
  assert.equal(m.rows.reduce((s, r) => s + r.outages.length, 0), 30_000);
  assert.ok(ms < 2000, `${ms} ms`);
});

// ------------------------------------------------------------------ properties

const sum = (list: number[]): number => list.reduce((a, b) => a + b, 0);
const inMenu = (parts: VerdictPart[], text: string): boolean => parts.some((p) => p.text === text);

test("random accounts: rows, events, day cells and the headline agree", () => {
  let joint = 0;
  let hidden = 0;
  let days23or25 = 0;
  let compared = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const [zone, at] = ZONES[seed % ZONES.length];
    const through = utc(at);
    const { report, checks } = randomAccount(seed, zone, through, 20 + (seed * 7) % 120);
    days23or25 += report.dayStartsMs.slice(1).filter((ms, i) => ms - report.dayStartsMs[i] !== DAY).length;
    const period = ([{ days: 7 }, { days: 30 }, { days: 90 }, { from: report.days[3], to: report.days[12] }] as const)[seed % 4];
    const all = buildReportModel({ report, checks, period, scope: { kind: "all" }, nowMs: through });
    const scopes = [{ kind: "all" }, { kind: "folder", path: "A" }, { kind: "folder", path: "B" }, { kind: "check", id: checks[0].id }] as const;
    for (const scope of scopes) {
      const m = scope.kind === "all" ? all : buildReportModel({ report, checks, period, scope, nowMs: through });
      const where = `seed ${seed}, ${zone}, ${JSON.stringify(scope)}`;
      const { fromMs, toMs, n } = m.period;
      if (m.previous) compared++;

      // Every outage is in exactly one event, and no event holds anything else.
      const inRows = m.rows.flatMap((r) => r.outages.map((o) => o.id)).sort();
      assert.deepEqual(m.events.flatMap((e) => e.outages.map((o) => o.id)).sort(), inRows, where);
      assert.equal(new Set(inRows).size, inRows.length, where);
      assert.deepEqual([...m.attention, ...m.middle, ...m.quiet].map((r) => r.check.id).sort(), m.rows.map((r) => r.check.id).sort(), where);

      for (const e of m.events) {
        assert.equal(new Set(e.outages.map((o) => o.checkId)).size, e.outages.length, where);
        const starts = e.outages.map((o) => o.startMs);
        assert.ok(Math.max(...starts) - Math.min(...starts) <= 5 * MIN, where);
        assert.equal(e.longestMs, Math.max(...e.outages.map((o) => Math.min(o.endMs, toMs) - Math.max(o.startMs, fromMs))), where);
        if (e.outages.length > 1) joint++;
        // A filter never changes what belongs together, as long as the period stays the same.
        if (e.hidden && all.period.from === m.period.from) {
          hidden++;
          const whole = all.events.find((x) => x.id === e.id)!;
          assert.equal(whole.outages.length, e.outages.length + e.hidden, where);
        }
      }

      const rowMs = sum(m.rows.map((r) => r.downMs));

      for (const r of m.rows) {
        assert.equal(r.cells.length, n, where);
        // One rule for the whole page: the down time inside the period. Days, row and uptime say the same.
        const spans = (report.checks[r.check.id]?.spans ?? []).filter((s) => s[0] === "d").map(([, a, b]) => [a + report.historyStartMs, b + report.historyStartMs]);
        const inside = sum(spans.map(([a, b]) => Math.max(0, Math.min(b, toMs) - Math.max(a, fromMs))));
        assert.equal(sum(r.cells.map((c) => c.downMs)), inside, where);
        assert.equal(r.downMs, inside, where);
        // Every outage it was down in, no matter where it began. The same rule as in the client reports.
        assert.equal(r.outages.length, spans.filter(([a, b]) => a < toMs && b > fromMs).length, where);
        if (r.uptime !== null) assert.equal(r.uptime < 1, r.downMs > 0, where);
        assert.equal(r.noOutage, r.status !== "down", where);
        if (r.noOutage) assert.equal(r.downMs, 0, where);
        if (m.period.toMs < report.dataThroughMs) assert.equal(r.current.days, 0, where);
        assert.equal(r.status === "clean" && r.cells.some((c) => c.state === "x"), false, where);
        assert.equal(r.measuredDays, r.cells.filter((c) => c.state !== "b" && c.state !== "o").length, where);
        assert.ok(r.best.days <= n && r.best.fromIndex >= m.period.from, where);
        assert.ok(r.current.days <= report.days.length, where);
        assert.equal(r.previousDownMs === null, m.previous === null, where);
      }

      // The words quote the same numbers.
      const parts = [...m.headline, ...m.sub];
      const line = text(parts);
      assert.doesNotMatch(line, /\b0 of\b|undefined|NaN| {2}|\u2013|\u2014|--|\b[Aa]ll [12] |\b1 (sites|monitors|outages|days)\b|None of 2\b/, `${where}: ${line}`);
      if (/All down time added up/.test(line)) assert.ok(inMenu(parts, formatAbout(rowMs)) || inMenu(parts, atLeast(rowMs)), where);
      if (m.solo && m.rows[0].outages.length && !/down for all of/.test(line)) assert.ok(inMenu(parts, roughly(rowMs, m.rows[0].downAtLeast)), `${where}: ${line}`);
      const cleanCount = m.rows.filter((r) => r.status === "clean").length;
      if (!m.solo && cleanCount) assert.match(line, cleanCount === m.rows.length ? /\b(All|Both) / : new RegExp(`\\b${cleanCount} of ${m.rows.length} `), where);
      if (/before(?! (this|these))/.test(line)) assert.ok(m.previous, `${where}: ${line}`);
    }
  }
  assert.ok(joint > 100 && hidden > 50 && days23or25 > 100 && compared > 50, `too few cases: ${[joint, hidden, days23or25, compared].join(", ")}`);
});
