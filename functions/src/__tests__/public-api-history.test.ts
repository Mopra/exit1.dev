import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveHistoryWindow,
  HISTORY_DEFAULT_WINDOW_DAYS,
  HISTORY_MAX_WINDOW_DAYS,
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
});

test("history window: longer than the cap is refused, not silently cut", () => {
  const w = resolveHistoryWindow({ from: NOW - 200 * DAY, retentionDays: 1095, now: NOW });
  assert.ok("error" in w);
  const ok = resolveHistoryWindow({ from: NOW - HISTORY_MAX_WINDOW_DAYS * DAY, retentionDays: 1095, now: NOW });
  assert.ok(!("error" in ok));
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
