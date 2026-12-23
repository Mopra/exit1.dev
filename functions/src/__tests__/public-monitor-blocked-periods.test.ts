import test from "node:test";
import assert from "node:assert/strict";

import { buildPublicDay } from "../public-monitor-blocked";
import {
  BLOCKED_PERIOD_END_TOLERANCE_MS,
  PUBLIC_BLOCKED_PERIODS,
  isBlockedOutage,
  visibleOutages,
} from "../public-monitor-blocked-periods";

const MIN = 60 * 1000;
const at = (s: string) => Date.parse(`2026-${s}Z`);
const outage = (from: string, to: string | null) => ({ startedAt: at(from), endedAt: to && at(to) } as { startedAt: number; endedAt: number | null });

const CLERK = "NdHbf2Uq3nyt8I9oozlk";
const FATHOM = "Re1d0AtStzFZutOBqQxQ";
const APP_TERRAFORM = "4lEsFXTuhKWBfg5oUMlH";

test("the list holds 16 checks once each, with periods that start before they end", () => {
  assert.equal(PUBLIC_BLOCKED_PERIODS.length, 16);
  assert.equal(new Set(PUBLIC_BLOCKED_PERIODS.map((p) => p.checkId)).size, 16);
  for (const p of PUBLIC_BLOCKED_PERIODS) assert.ok(p.startMs < p.endMs && p.reason);
  assert.equal(PUBLIC_BLOCKED_PERIODS.some((p) => p.checkId === APP_TERRAFORM), false);
});

test("the recorded outages of the listed periods are hidden", () => {
  assert.equal(isBlockedOutage(CLERK, outage("11-12T05:10:03", "11-12T19:03:36")), true);
  // The latest recovery probe of the batch, 5 minutes after the period.
  assert.equal(isBlockedOutage("pOg6tV8BlXhXjRp2ycjZ", outage("11-12T05:10:21", "11-12T19:05:38")), true);
  assert.equal(isBlockedOutage(FATHOM, outage("11-11T22:13:29", "11-14T00:41:03")), true);
});

test("a real outage outside the period, or on another check, stays", () => {
  assert.equal(isBlockedOutage(CLERK, outage("12-01T05:10:00", "12-01T06:00:00")), false);
  assert.equal(isBlockedOutage(CLERK, outage("11-12T03:00:00", "11-12T04:00:00")), false);
  assert.equal(isBlockedOutage(APP_TERRAFORM, outage("11-12T05:10:00", "11-12T19:00:00")), false);
});

test("an outage that began before the period, runs well past it or is still open stays", () => {
  assert.equal(isBlockedOutage(CLERK, outage("11-12T05:04:59", "11-12T19:00:00")), false);
  assert.equal(isBlockedOutage(CLERK, outage("11-12T18:00:00", "11-12T21:00:00")), false);
  assert.equal(isBlockedOutage(CLERK, outage("11-12T05:10:00", null)), false);
});

test("the tolerance at the end is exact", () => {
  const p = { checkId: "a", startMs: 0, endMs: 60 * MIN, reason: "x" };
  const last = p.endMs + BLOCKED_PERIOD_END_TOLERANCE_MS;
  assert.equal(isBlockedOutage("a", { startedAt: 0, endedAt: last }, [p]), true);
  assert.equal(isBlockedOutage("a", { startedAt: 0, endedAt: last + 1 }, [p]), false);
});

test("filtering keeps the other outages, in order, and does not touch the stored list", () => {
  const real1 = outage("12-05T17:27:00", "12-05T19:32:00");
  const real2 = outage("11-01T10:00:00", "11-01T11:00:00");
  const stored = [real1, outage("11-12T05:10:03", "11-12T19:03:36"), real2];
  assert.deepEqual(visibleOutages(CLERK, stored), [real1, real2]);
  assert.equal(stored.length, 3);
  assert.deepEqual(visibleOutages(APP_TERRAFORM, stored), stored);
});

test("a fully refused day is grey, a partly refused one shows what was measured", () => {
  const day = at("11-12T00:00:00");
  const full = buildPublicDay(day, { totalChecks: 288, offlineChecks: 288, hasIssues: true }, null, 288, { upMs: 0, downMs: 0, uptimePercentage: null });
  assert.equal(full.status, "unknown");
  assert.equal(full.uptimePercentage, null);
  const part = buildPublicDay(day, { totalChecks: 180, offlineChecks: 168, hasIssues: true }, 90, 168, { upMs: 10, downMs: 0, uptimePercentage: 100 });
  assert.equal(part.status, "online");
  assert.equal(part.totalChecks, 12);
});
