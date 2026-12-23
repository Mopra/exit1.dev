import test from "node:test";
import assert from "node:assert/strict";

import { WAF_BLOCK_ERROR_PREFIXES, isWafBlockError, type PublicDay } from "../public-monitor-blocked";
import { PUBLIC_BLOCKED_PERIODS } from "../public-monitor-blocked-periods";
import {
  buildPublicSummarySql,
  buildPublicUptimeSql,
  measureKey,
  mergeUptimeScan,
  outageReadStart,
  pageOutageWindow,
  publicHistoryStart,
  publicSummaryParams,
  publicUptime,
  publicUptimeParams,
  readPublicUptimeRows,
  storedMeasurement,
  uptimeScanStart,
  uptimeSince,
  type MeasuredDay,
} from "../public-monitor-uptime";
import { buildRollupSelectSql, SLA_HISTORY_TABLE } from "../sla-rollup-sql";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const D1 = Date.UTC(2026, 11, 1);
const D2 = D1 + DAY;

const bar = (day: number, status: PublicDay["status"] = "online"): PublicDay => ({
  day, status, uptimePercentage: null, totalChecks: status === "unknown" ? 0 : 24, responseMs: null,
});
const measured = (day: number, upMs: number, downMs: number, status?: PublicDay["status"]): MeasuredDay => ({
  bar: bar(day, status), time: { upMs, downMs },
});

test("both history reads of the classifier go through the 4xx rule and keep their bounds", () => {
  const sql = buildPublicUptimeSql();
  const wrapped = sql.match(/IF\(status_code BETWEEN 400 AND 499 OR EXISTS\([^,]+?\), @refusedError, error\) AS error/g) ?? [];
  assert.equal(wrapped.length, 2);
  // Those two plus the refused-probe count: no read is left unwrapped.
  assert.equal(sql.split(SLA_HISTORY_TABLE).length - 1, 3);
  assert.equal((sql.match(/user_id = @userId AND website_id IN UNNEST\(@ids\)/g) ?? []).length, 3);
  assert.match(sql, /timestamp >= @dayStart AND timestamp < @cut/);
  assert.match(sql, /TIMESTAMP_SUB\(@dayStart, INTERVAL 2 DAY\) AND timestamp < @dayStart/);
});

test("the text given to a 4xx row is one the classifier reads as blocked", () => {
  const { params, types } = publicUptimeParams(["a"], "u", D1 + HOUR, D2 + HOUR, []);
  assert.equal(isWafBlockError(params.refusedError), true);
  assert.deepEqual(params.wafPrefixes, [...WAF_BLOCK_ERROR_PREFIXES]);
  assert.equal(types.refusedError, "STRING");
  assert.equal(params.dayStart.getTime(), D1);
  assert.equal(params.cut.getTime(), D2 + HOUR);
});

test("listed periods reach both classifier reads and the refused count, as parameters", () => {
  const sql = buildPublicUptimeSql();
  const uses = sql.match(/UNNEST\(@blockedPeriods\) b\s+WHERE b\.check_id = website_id AND UNIX_MILLIS\(timestamp\) BETWEEN b\.start_ms AND b\.end_ms/g) ?? [];
  assert.equal(uses.length, 3);
  const { params, types } = publicUptimeParams(["a"], "u", D1, D2, []);
  assert.deepEqual(
    params.blockedPeriods,
    PUBLIC_BLOCKED_PERIODS.map((p) => ({ check_id: p.checkId, start_ms: p.startMs, end_ms: p.endMs })),
  );
  assert.deepEqual(types.blockedPeriods, [{ check_id: "STRING", start_ms: "INT64", end_ms: "INT64" }]);
  for (const p of PUBLIC_BLOCKED_PERIODS) assert.equal(sql.includes(p.checkId), false);
  // Customers' figures come from the bare classifier, which never sees the list.
  assert.equal(buildRollupSelectSql().includes("blockedPeriods"), false);
});

test("rows split into days: down is down, blocked time and refused probes are kept apart", () => {
  const days = readPublicUptimeRows([{
    website_id: "a",
    covered_to_ms: D2 + 2 * HOUR,
    segments: [
      { state: "down", start_ms: D2 - HOUR, end_ms: D2 + HOUR / 2 },
      { state: "blocked", start_ms: D2 + HOUR, end_ms: D2 + 2 * HOUR },
    ],
    refused: [{ day: "2026-12-02", n: 12 }],
  }], D1);
  assert.deepEqual(days.get(measureKey("a", "2026-12-01")), { upMs: 23 * HOUR, downMs: HOUR, refused: 0 });
  assert.deepEqual(days.get(measureKey("a", "2026-12-02")), { upMs: HOUR / 2, downMs: HOUR / 2, refused: 12 });
});

test("uptime is rounded down and only a true 100 reads 100", () => {
  assert.equal(publicUptime(DAY, 0), 100);
  assert.equal(publicUptime(90 * DAY, 1000), 99.99);
  assert.equal(publicUptime(0, 0), null);
  assert.equal(publicUptime(0, HOUR), 0);
});

test("a period weighs time, skips grey bars and is null when nothing was measured", () => {
  const days = [measured(D1, 12 * HOUR, 12 * HOUR), measured(D2, 23 * HOUR, HOUR)];
  assert.equal(uptimeSince(days, D1), 72.91);
  assert.equal(uptimeSince(days, D1 + 1), 95.83);
  assert.equal(uptimeSince([measured(D1, 0, HOUR, "unknown"), measured(D2, HOUR, 0)], D1), 100);
  assert.equal(uptimeSince([measured(D1, 0, 0)], D1), null);
  assert.equal(uptimeSince([], D1), null);
});

test("history is only scanned when the summaries moved, and only the open days", () => {
  const cut = D2 + 14 * HOUR;
  const cache = mergeUptimeScan(undefined, new Map(), D1, ["a", "b"], D1, cut);
  assert.equal(uptimeScanStart(undefined, ["a"], D1, cut), D1);
  assert.equal(uptimeScanStart(cache, ["a", "b"], D1, cut), null);
  assert.equal(uptimeScanStart(cache, ["a", "b"], D1, cut + 12 * HOUR), D2);
  // Cut one minute past 02:00: yesterday is settled. Before 02:00 it is not.
  assert.equal(uptimeScanStart({ ...cache, cutMs: D2 + 2 * HOUR + 60_000 }, ["a"], D1, cut), D2);
  assert.equal(uptimeScanStart({ ...cache, cutMs: D2 + HOUR }, ["a"], D1, cut), D1);
  // A new check, an earlier window or an older cut needs the whole window.
  assert.equal(uptimeScanStart(cache, ["a", "c"], D1, cut), D1);
  assert.equal(uptimeScanStart(cache, ["a"], D1 - DAY, cut), D1 - DAY);
  assert.equal(uptimeScanStart(cache, ["a"], D1, cut - HOUR), D1);
});

test("a scan replaces its own days, keeps older ones and drops days out of the window", () => {
  const m = (upMs: number) => ({ upMs, downMs: 0, refused: 0 });
  const cache = mergeUptimeScan(undefined, new Map([
    ["a|2026-11-30", m(1)], ["a|2026-12-01", m(2)], ["a|2026-12-02", m(3)],
  ]), D1 - DAY, ["a"], D1 - DAY, D2 + HOUR);
  const next = mergeUptimeScan(cache, new Map([["a|2026-12-03", m(5)]]), D2, ["a"], D1, D2 + DAY + HOUR);
  assert.deepEqual([...next.days], [["a|2026-12-01", m(2)], ["a|2026-12-03", m(5)]]);
});

test("a page keeps its stored figures when a run could not measure", () => {
  const stats = { uptime30d: 99.98 };
  const heartbeat = [bar(D1)];
  assert.deepEqual(storedMeasurement({ checkId: "a", stats, heartbeat, daysWithData: 1 }, "a"), { stats, heartbeat, daysWithData: 1 });
  assert.equal(storedMeasurement(undefined, "a"), null);
  assert.equal(storedMeasurement({ checkId: "a", status: "online" }, "a"), null);
});

test("a check that took over a slug does not inherit the old check's figures", () => {
  const page = { checkId: "old", stats: { uptime30d: 99.98 }, heartbeat: [bar(D1)], daysWithData: 1 };
  assert.equal(storedMeasurement(page, "new"), null);
  assert.equal(storedMeasurement({ ...page, checkId: undefined }, "new"), null);
});

test("bars start 60 days before today, however much the summary table keeps", () => {
  const now = D1 + 9 * HOUR;
  const first = D1 - 60 * DAY;
  assert.equal(publicHistoryStart(now), first);
  assert.equal(publicHistoryStart(D1), first);
  assert.equal(publicHistoryStart(D2 - 1), first);
  const params = publicSummaryParams(["a"], "u", now);
  assert.equal(params.startDate.getTime(), first);
  assert.equal(params.endDate.getTime(), now);
  assert.equal((D1 - first) / DAY + 1, 61);
  assert.match(buildPublicSummarySql(), /day >= DATE\(@startDate\)/);
});

test("the outage read never goes behind the oldest bar, except to an outage already shown as open", () => {
  const now = D1 + 9 * HOUR;
  const first = publicHistoryStart(now);
  const open = (startedAt: number) => ({ startedAt, ongoing: true });
  const closed = (startedAt: number) => ({ startedAt, ongoing: false });
  assert.equal(outageReadStart([], 3 * DAY, now), now - 3 * DAY);
  assert.equal(outageReadStart([], 90 * DAY, now), first);
  assert.equal(outageReadStart([closed(first - DAY)], 3 * DAY, now), now - 3 * DAY);
  assert.equal(outageReadStart([open(now - 9 * DAY)], 3 * DAY, now), now - 9 * DAY - 60_000);
  assert.equal(outageReadStart([open(first - 5 * DAY)], 3 * DAY, now), first - 5 * DAY - 60_000);
});

test("one page's old open outage does not bring up older outages on the others", () => {
  const now = D1 + 9 * HOUR;
  const first = publicHistoryStart(now);
  const mine = { startedAt: first - 5 * DAY, ongoing: true };
  const readStart = outageReadStart([mine], 3 * DAY, now);
  assert.equal(pageOutageWindow([mine], readStart, now), readStart);
  assert.equal(pageOutageWindow([], readStart, now), first);
  assert.equal(pageOutageWindow([{ startedAt: first - 9 * DAY, ongoing: false }], readStart, now), first);
  // The usual hourly read is far inside the bars, and every page uses all of it.
  assert.equal(pageOutageWindow([], now - 3 * DAY, now), now - 3 * DAY);
});
