import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { AccountReport } from "../../api/account-report";
import { manyMonitors, oneMonitor, sixMonitors } from "../reports/__fixtures__/reports.ts";
import { buildReportModel } from "../reports/model.ts";
import { bornMs } from "../reports/spans.ts";
import { uptimeLines } from "../report-summary.ts";
import { downTimeWords, uptimeText } from "../reports-ribbon.ts";
import { type AbsoluteSpan, DAY, HOUR, makeReport, MIN, model, randomAccount, utc, ZONES } from "./reports-kit.ts";

// The real counting of the client reports, not a copy. functions/src writes its
// imports without an extension, which plain node needs.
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
interface SlaRow { checkId: string; day: string; coveredToMs: number; segments: { state: string; startMs: number; endMs: number }[] }
type Aggregate = (rows: Map<string, SlaRow>, startMs: number, endMs: number, o: { countBlockedAsDown: boolean; createdAtMs: number; dataThroughMs: number }) => { upMs: number; downMs: number };
const slaMath = "../../../functions/src/sla-math.ts";
const { aggregateCheck } = (await import(slaMath)) as { aggregateCheck: Aggregate };

/** One monitor's spans as rows of check_sla_daily: one per UTC day. */
function slaRows(report: AccountReport, checkId: string): Map<string, SlaRow> {
  const rows = new Map<string, SlaRow>();
  const spans = report.checks[checkId]?.spans;
  if (!spans) return rows;
  const names = { d: "down", m: "maintenance", b: "blocked", n: "no_data" };
  for (let start = Math.floor(report.historyStartMs / DAY) * DAY; start < report.dataThroughMs; start += DAY) {
    const coveredToMs = Math.min(start + DAY, report.dataThroughMs);
    const segments = spans
      .map(([s, a, b]) => ({ state: names[s], startMs: Math.max(start, a + report.historyStartMs), endMs: Math.min(coveredToMs, b + report.historyStartMs) }))
      .filter((s) => s.endMs > s.startMs);
    const day = new Date(start).toISOString().slice(0, 10);
    rows.set(day, { checkId, day, coveredToMs, segments });
  }
  return rows;
}

test("random accounts: the same uptime as the client reports count", () => {
  let withDown = 0;
  let nothing = 0;
  let young = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const [zone, at] = ZONES[seed % ZONES.length];
    const through = utc(at);
    const { report, checks } = randomAccount(seed, zone, through, 20 + (seed * 7) % 120);
    const period = ([{ days: 7 }, { days: 30 }, { days: 90 }, { from: report.days[3], to: report.days[12] }] as const)[seed % 4];
    const m = buildReportModel({ report, checks, period, scope: { kind: "all" }, nowMs: through });
    for (const r of m.rows) {
      const where = `seed ${seed}, ${zone}, ${r.check.id}`;
      const { upMs, downMs } = aggregateCheck(slaRows(report, r.check.id), m.period.fromMs, m.period.toMs,
        { countBlockedAsDown: false, createdAtMs: bornMs(report, r.check), dataThroughMs: report.dataThroughMs });
      if (upMs + downMs === 0) {
        nothing++;
        assert.deepEqual([r.uptime, uptimeText(r)], [null, null], where);
        continue;
      }
      assert.ok(Math.abs(r.uptime! - upMs / (upMs + downMs)) < 1e-12, where);
      assert.equal(uptimeText(r) === "100%", downMs === 0, where);
      if (downMs) withDown++;
      if (bornMs(report, r.check) > m.period.fromMs) young++;
    }
  }
  assert.ok(withDown > 200 && nothing > 20 && young > 50, `too few cases: ${[withDown, nothing, young].join(", ")}`);
});

const THROUGH = utc("2026-12-31 14:10");
const one = (spans: AbsoluteSpan[] | null, more = {}) => model({ through: THROUGH, spans: { a: spans }, more: { a: more } }).rows[0];
const at = (day: string, ms: number, state: AbsoluteSpan[0] = "d"): AbsoluteSpan => [state, utc(day), utc(day) + ms];

test("any down time at all keeps it under 100%", () => {
  assert.equal(uptimeText(one([])), "100%");
  assert.equal(uptimeText(one([at("2026-12-10", 1)])), "99.99%");
  assert.equal(uptimeText(one([at("2026-12-10", 3 * HOUR)])), "99.57%"); // 3 of 710 hours and 10 minutes
  assert.equal(uptimeText(one([["d", utc("2026-11-20"), THROUGH]])), "0.00%");
});

test("nothing measured shows nothing", () => {
  const start = utc("2026-12-01");
  for (const spans of [null, [["n", start, THROUGH]], [["b", start, THROUGH]], [["m", start, THROUGH]]] as (AbsoluteSpan[] | null)[]) {
    assert.deepEqual([one(spans).uptime, uptimeText(one(spans))], [null, null]);
  }
  assert.equal(one([], { type: "dns" }).uptime, null, "client reports give DNS checks no uptime either");
});

test("maintenance, blocked time and missing data are in neither number", () => {
  const gaps = [at("2026-12-05", DAY, "m"), at("2026-12-07", DAY, "b"), at("2026-12-09", DAY, "n")];
  assert.equal(one(gaps).uptime, 1);
  const lived = THROUGH - utc("2026-12-02");
  assert.equal(one([...gaps, at("2026-12-20", HOUR)]).uptime, 1 - HOUR / (lived - 3 * DAY));
});

test("a younger monitor is measured from the day it was added", () => {
  const born = THROUGH - 10 * HOUR;
  const r = one([["n", 0, born], ["d", born + HOUR, born + 2 * HOUR]], { createdAt: born });
  assert.equal(r.uptime, 0.9);
});

test("an outage over the edge counts in part, while its down time belongs to the days it started in", () => {
  const first = utc("2026-12-02");
  const r = one([["d", first - HOUR, first + HOUR]]);
  const report = makeReport({ through: THROUGH, spans: { a: [["d", first - HOUR, first + HOUR]] } });
  assert.deepEqual([r.downMs, r.uptime, downTimeWords(r, report).text], [0, 1 - HOUR / (THROUGH - first), "Counted before"]);
});

test("down since the last count is not called none", () => {
  const spans = { a: [] };
  const [r] = model({ through: THROUGH, spans, more: { a: { status: "offline", lastStatusChange: THROUGH + 5 * MIN } } }).rows;
  assert.equal(downTimeWords(r, makeReport({ through: THROUGH, spans })).text, "Not counted yet");
});

test("the copied text says it per monitor, never for all together", () => {
  assert.deepEqual(uptimeLines(oneMonitor().model), ["Uptime: 100%"]);
  const six = sixMonitors().model;
  const lines = uptimeLines(six);
  assert.equal(lines.length, 1 + six.rows.length);
  assert.equal(lines[0], "Uptime per monitor:");
  for (const r of six.rows) assert.ok(lines.some((l) => l.startsWith(`* ${r.check.name}: ${uptimeText(r)}`)));

  const many = uptimeLines(manyMonitors(1000).model);
  assert.ok(many.length <= 24, `${many.length} lines`);
  const shares = many.slice(1, 21).map((l) => Number(/: ([\d.]+)%/.exec(l)![1]));
  assert.deepEqual(shares, [...shares].sort((a, b) => a - b));
  assert.ok(many.some((l) => /^\* \d+ \w+ have 100%$/.test(l)), many.join("\n"));

  const quiet = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`q${i}`, [] as AbsoluteSpan[]]));
  const long = model({ through: THROUGH, spans: { ...quiet, c: [at("2026-12-02", 20 * DAY, "b")] } });
  assert.deepEqual(uptimeLines(long), ["Uptime per site:", "* 21 sites have 100%", "* 1 only partly measured, with no outage seen"]);

  const through = THROUGH;
  const mixed = model({ through, spans: { a: null, b: [], c: [at("2026-12-02", 20 * DAY, "b")] } });
  assert.deepEqual(uptimeLines(mixed).sort(), ["* No uptime for 1 site", "* b: 100%", "* c: 100%, 10 of 30 days measured", "Uptime per site:"]);
  assert.deepEqual(uptimeLines(model({ through, spans: { a: null, b: null } })), []);
});
