import test from "node:test";
import assert from "node:assert/strict";
import type { CheckReport, ReportTotals } from "../../api/types";
import { metricsRange, reportCacheKey, rollingDates, rollingSummary, rollingWords } from "../report-rolling.ts";
import { HOUR, MIN, utc } from "./reports-kit.ts";

const END = utc("2027-01-02 14:10");
const START = END - 24 * HOUR;
const totals = (more: Partial<ReportTotals> = {}): ReportTotals => ({ upMs: 24 * HOUR, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0, ...more });
const report = (more: Partial<CheckReport> = {}): CheckReport => ({
  timeZone: "UTC", startMs: START, endMs: END, limitedBy: null, dataStartMs: START, totals: totals(), uptimePercentage: 100, outages: [], mtbiMs: null,
  response: { avgMs: 200, minMs: 100, maxMs: 300, samples: 9, skippedDays: 0 }, checks: { total: 9, online: 9, offline: 0 }, unit: "hour", slices: [], ...more,
});
const say = (more: Partial<CheckReport> = {}) => {
  const { headline, sub } = rollingWords("Acme", 24, report(more), END + MIN);
  return [headline, sub].filter(Boolean).join(" ");
};

test("hours end now, days are whole local days", () => {
  assert.deepEqual(metricsRange({ hours: 1 }, END), { start: END - HOUR, end: END });
  const midnight = (day: string) => new Date(`${day}T00:00:00`).getTime();
  assert.deepEqual(metricsRange({ from: "2026-10-22", to: "2026-10-28" }, END), { start: midnight("2026-10-22"), end: midnight("2026-10-29") }, "over a clock change");
  assert.deepEqual(metricsRange({ from: "2026-12-01", to: "2026-12-01" }, END), { start: midnight("2026-12-01"), end: midnight("2026-12-02") });
});

test("the same question within five minutes has the same cache key", () => {
  const slot = Math.floor(END / (5 * MIN)) * 5 * MIN;
  const key = (at: number) => reportCacheKey(at - HOUR, at, "UTC");
  assert.equal(key(slot), key(slot + 4 * MIN));
  assert.notEqual(key(slot), key(slot + 5 * MIN));
  assert.notEqual(reportCacheKey(0, slot, "UTC"), reportCacheKey(0, slot, "Asia/Tokyo"));
});

test("up all the time, and up as far as we know", () => {
  assert.equal(say(), "Acme was up for all of the last 24 hours.");
  assert.equal(say({ totals: totals({ upMs: 20 * HOUR, noDataMs: 4 * HOUR }) }), "Acme was up whenever we measured it in the last 24 hours. We could measure 20 h of the last 24 hours.");
  assert.equal(rollingWords("Acme", 1, report(), END).headline, "Acme was up for all of the last hour.");
});

test("outages, also one that began earlier", () => {
  const one = { startMs: END - 2 * HOUR, endMs: END - 2 * HOUR + 12 * MIN, ongoing: false };
  const early = { startMs: START, endMs: START + 12 * MIN, ongoing: false };
  const down = totals({ upMs: 24 * HOUR - 12 * MIN, downMs: 12 * MIN });
  assert.equal(say({ totals: down, outages: [one] }), "Acme was down for about 12 min in the last 24 hours, in 1 outage.");
  assert.equal(say({ totals: down, outages: [early] }), "Acme was down for about 12 min in the last 24 hours, in 1 outage, which began earlier.");
  assert.equal(say({ totals: down, outages: [early, one] }), "Acme was down for about 12 min in the last 24 hours, in 2 outages, the first of which began earlier.");
  assert.equal(say({ totals: down, outages: [{ startMs: END - 12 * MIN, endMs: END, ongoing: true }] }), "Acme is down right now. It was down for about 12 min in the last 24 hours, in 1 outage.");
});

test("nothing measured is never up", () => {
  const none = (more: Partial<ReportTotals>) => say({ totals: totals({ upMs: 0, ...more }), uptimePercentage: null });
  assert.equal(none({ noDataMs: 24 * HOUR }), "We cannot say if Acme was up in the last 24 hours. No checks came in.");
  assert.match(none({ blockedMs: 24 * HOUR }), /Our checks were blocked\.$/);
  assert.match(none({ maintenanceMs: 24 * HOUR }), /It was in maintenance\.$/);
});

test("dates and the copied text", () => {
  assert.equal(rollingDates(report()), "1 Jan, 14:10 to 2 Jan, 14:10");
  assert.equal(rollingDates(report({ startMs: END - HOUR })), "2 Jan, 13:10 to 14:10");
  assert.equal(rollingSummary(rollingWords("Acme", 24, report(), END), report()), "Acme was up for all of the last 24 hours.\nUptime: 100%\n1 Jan, 14:10 to 2 Jan, 14:10");
});

test("a monitor added within these hours is only spoken for since then", () => {
  const added = (at: string, more: Partial<CheckReport> = {}) => {
    const ms = utc(at);
    return say({ limitedBy: "created", startMs: ms - 2 * MIN, dataStartMs: ms, totals: totals({ upMs: END - ms, noDataMs: 2 * MIN }), ...more });
  };
  assert.equal(added("2027-01-02 12:10"), "Acme has been up since we started watching it at 12:10.");
  assert.equal(added("2027-01-01 22:10"), "Acme has been up since we started watching it on 1 Jan at 22:10.");
  const from = utc("2027-01-02 12:10");
  const down = { totals: totals({ upMs: 108 * MIN, downMs: 12 * MIN, noDataMs: 2 * MIN }), outages: [{ startMs: from, endMs: from + 12 * MIN, ongoing: false }] };
  assert.equal(added("2027-01-02 12:10", down), "Acme was down for about 12 min since we started watching it at 12:10, in 1 outage.");
  assert.equal(
    added("2027-01-02 12:10", { totals: totals({ upMs: HOUR, noDataMs: HOUR + 2 * MIN }) }),
    "Acme was up whenever we measured it since we started watching it at 12:10. We could measure 1 h of that time.",
  );
});

test("down right now is only said of a fresh answer", () => {
  const ongoing = report({ totals: totals({ upMs: 23 * HOUR, downMs: HOUR }), outages: [{ startMs: END - HOUR, endMs: END, ongoing: true }] });
  const head = (age: number) => rollingWords("Acme", 24, ongoing, END + age).headline;
  assert.equal(head(5 * MIN), "Acme is down right now.");
  assert.equal(head(6 * MIN), "Acme was down at 14:10.");
  assert.equal(head(10 * HOUR), "Acme was down on 2 Jan at 14:10.");
});

test("switched off is said when that is why nothing was measured", () => {
  const off = (more: Partial<ReportTotals>, outages: CheckReport["outages"] = []) => {
    const { headline, sub } = rollingWords("Acme", 24, report({ totals: totals(more), outages }), END, true);
    return [headline, sub].filter(Boolean).join(" ");
  };
  assert.equal(off({ upMs: 0, noDataMs: 24 * HOUR }), "Acme is switched off, so we did not check it in the last 24 hours.");
  assert.match(off({ upMs: 0, blockedMs: 24 * HOUR }), /Our checks were blocked\.$/);
  assert.equal(off({ upMs: 20 * HOUR, noDataMs: 4 * HOUR }), "Acme was up whenever we measured it in the last 24 hours. We could measure 20 h of the last 24 hours. It is switched off now.");
  assert.match(off({ upMs: 23 * HOUR, downMs: HOUR }, [{ startMs: END - HOUR, endMs: END, ongoing: true }]), /^Acme was down at 14:10\./, "never down right now");
});
