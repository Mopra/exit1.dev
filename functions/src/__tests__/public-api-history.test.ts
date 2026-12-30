import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveHistoryWindow,
  HISTORY_DEFAULT_WINDOW_DAYS,
  HISTORY_MAX_WINDOW_DAYS,
  HISTORY_SCAN_DAYS_PER_USER_DAILY,
  historyEntryView,
  historyQuotaExceededMessage,
} from "../public-api-history";
import { FixedWindowRateLimiter } from "../rate-limit";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 4);

test("history window: no from means the default window, never the whole table", () => {
  const w = resolveHistoryWindow({ retentionDays: 60, now: NOW });
  assert.ok(!("error" in w));
  if ("error" in w) return;
  assert.equal(w.to, NOW);
  assert.equal(w.from, NOW - HISTORY_DEFAULT_WINDOW_DAYS * DAY);
  assert.equal(w.days, HISTORY_DEFAULT_WINDOW_DAYS);
});

test("history window: from is clamped to the plan's retention", () => {
  const w = resolveHistoryWindow({ from: 1, retentionDays: 60, now: NOW });
  assert.ok(!("error" in w));
  if ("error" in w) return;
  assert.equal(w.from, NOW - 60 * DAY);
  assert.equal(w.days, 60);
  assert.equal(w.clamped, true);
});

test("history window: longer than the cap is clamped and says so, never refused", () => {
  const w = resolveHistoryWindow({ from: NOW - 200 * DAY, retentionDays: 1095, now: NOW });
  assert.ok(!("error" in w));
  if ("error" in w) return;
  assert.equal(w.from, NOW - HISTORY_MAX_WINDOW_DAYS * DAY);
  assert.equal(w.days, HISTORY_MAX_WINDOW_DAYS);
  assert.equal(w.clamped, true);
  // from=0 works on every plan, including those that keep more than the cap.
  for (const retentionDays of [60, 90, 365, 1095]) {
    const all = resolveHistoryWindow({ from: 0, retentionDays, now: NOW });
    assert.ok(!("error" in all) && all.clamped && all.days <= HISTORY_MAX_WINDOW_DAYS);
  }
  const ok = resolveHistoryWindow({ from: NOW - HISTORY_MAX_WINDOW_DAYS * DAY, retentionDays: 1095, now: NOW });
  assert.ok(!("error" in ok) && ok.clamped === false);
});

test("history window: an unknown plan skips the retention clamp but keeps the span cap", () => {
  const w = resolveHistoryWindow({ from: NOW - 80 * DAY, retentionDays: null, now: NOW });
  assert.ok(!("error" in w));
  if ("error" in w) return;
  assert.equal(w.from, NOW - 80 * DAY);
  assert.equal(w.clamped, false);
  const far = resolveHistoryWindow({ from: 0, retentionDays: null, now: NOW });
  assert.ok(!("error" in far) && far.days === HISTORY_MAX_WINDOW_DAYS && far.clamped);
  const oldTo = resolveHistoryWindow({ to: NOW - 300 * DAY, retentionDays: null, now: NOW });
  assert.ok(!("error" in oldTo));
});

test("history window: to bounds the default and odd inputs fail cleanly", () => {
  const to = NOW - 10 * DAY;
  const w = resolveHistoryWindow({ to, retentionDays: 365, now: NOW });
  assert.ok(!("error" in w));
  if ("error" in w) return;
  assert.equal(w.from, to - HISTORY_DEFAULT_WINDOW_DAYS * DAY);
  assert.ok("error" in resolveHistoryWindow({ from: NOW, to: NOW - DAY, retentionDays: 60, now: NOW }));
  assert.ok("error" in resolveHistoryWindow({ to: NOW - 90 * DAY, retentionDays: 60, now: NOW }));
  // A future `to` is treated as now.
  const future = resolveHistoryWindow({ to: NOW + 5 * DAY, retentionDays: 60, now: NOW });
  assert.ok(!("error" in future) && future.to === NOW);
});

test("FixedWindowRateLimiter: a call can spend more than one unit", () => {
  const limiter = new FixedWindowRateLimiter({ windowMs: 60_000 });
  assert.equal(limiter.consume("k", 10, 1000, 7).allowed, true);
  assert.equal(limiter.consume("k", 10, 1001, 3).remaining, 0);
  assert.equal(limiter.consume("k", 10, 1002, 1).allowed, false);
});

test("history scan budget: Free is 700 partition-days, paid tiers fit a 5 minute poller", () => {
  assert.deepEqual(HISTORY_SCAN_DAYS_PER_USER_DAILY, { free: 700, indie: 4200, nano: 5600, pro: 7000 });
  const defaultCallsPerDay = (tier: keyof typeof HISTORY_SCAN_DAYS_PER_USER_DAILY) =>
    Math.floor(HISTORY_SCAN_DAYS_PER_USER_DAILY[tier] / HISTORY_DEFAULT_WINDOW_DAYS);
  assert.equal(defaultCallsPerDay("free"), 100);
  // 288 calls is one default call every 5 minutes for a day.
  for (const tier of ["indie", "nano", "pro"] as const) {
    assert.ok(defaultCallsPerDay(tier) >= 288, `${tier} must fit a 5 minute poller`);
  }
});

test("history quota 429 message explains the unit and points pollers at the status route", () => {
  const msg = historyQuotaExceededMessage(700);
  assert.match(msg, /^Daily history quota exceeded\./);
  assert.match(msg, /days of history scanned \(700 per day/);
  assert.match(msg, /narrower from\/to window costs less/);
  assert.match(msg, /GET \/v1\/public\/checks\/status/);
  assert.ok(!/[–—]|--/.test(msg));
});

test("history entry: confirmed is added, and left out when it is not known", () => {
  const row = { id: "h1", website_id: "c1", status: "offline", response_time: null, status_code: 503, error: "HTTP 503" };
  const json = (r: object) => JSON.parse(JSON.stringify(historyEntryView(r, "c1", NOW)));
  const before = {
    id: "h1", checkId: "c1", websiteId: "c1", timestamp: NOW, status: "offline", statusCode: 503, error: "HTTP 503", createdAt: NOW,
  };
  assert.deepEqual(json({ ...row, confirmed: false }), { ...before, confirmed: false });
  assert.deepEqual(json({ ...row, confirmed: true }), { ...before, confirmed: true });
  assert.deepEqual(json({ ...row, confirmed: null }), before);
  assert.deepEqual(json(row), before);
});
