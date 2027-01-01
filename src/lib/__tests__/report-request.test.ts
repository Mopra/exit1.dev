import test from "node:test";
import assert from "node:assert/strict";
import type { AccountReport } from "../../api/account-report.ts";
import {
  findLoaded, fitToPlan, historyFor, NO_REPORT, reportReducer, retryWaitSeconds, satisfies, wantedHistory,
  type LoadedReport, type ReportEvent, type ReportNeed, type ReportState,
} from "../report-request.ts";

const TODAY = "2026-12-31";
const SHORT: ReportNeed = { history: "short" };
const LONG: ReportNeed = { history: "long" };
const answer = (need: ReportNeed, atMs = 1): LoadedReport => ({ need, atMs, report: { planDays: atMs } as AccountReport });
const run = (...events: ReportEvent[]): ReportState => events.reduce(reportReducer, NO_REPORT);

test("history: 7 and 30 days are short, 90 is long", () => {
  assert.deepEqual(historyFor({ days: 7 }, TODAY), SHORT);
  assert.deepEqual(historyFor({ days: 30 }, TODAY), SHORT);
  assert.deepEqual(historyFor({ days: 90 }, TODAY), LONG);
});

test("history for own dates reaches back over the period before", () => {
  assert.deepEqual(historyFor({ from: "2026-12-01", to: "2026-12-31" }, TODAY), SHORT); // 31 and 31
  assert.deepEqual(historyFor({ from: "2026-11-30", to: "2026-12-31" }, TODAY), LONG);
  assert.deepEqual(historyFor({ from: "2026-11-01", to: "2026-11-30" }, TODAY), LONG);
  assert.deepEqual(historyFor({ from: "2026-03-01", to: "2026-03-31" }, TODAY), { history: "short", endDay: "2026-03-31" });
  assert.deepEqual(historyFor({ from: "2026-03-01", to: "2026-04-30" }, TODAY), { history: "long", endDay: "2026-04-30" });
});

test("one monitor gets the long history once the plan is known to keep it", () => {
  assert.deepEqual(wantedHistory({ days: 30 }, TODAY, true, null), SHORT);
  assert.deepEqual(wantedHistory({ days: 30 }, TODAY, true, 60), SHORT);
  assert.deepEqual(wantedHistory({ days: 30 }, TODAY, true, 365), LONG);
  assert.deepEqual(wantedHistory({ days: 30 }, TODAY, false, 365), SHORT);
  assert.deepEqual(wantedHistory({ from: "2026-03-01", to: "2026-03-31" }, TODAY, true, 365), { history: "short", endDay: "2026-03-31" });
});

test("a period is cut to the plan", () => {
  assert.deepEqual(fitToPlan({ days: 90 }, 60, TODAY), { period: { days: 30 }, limited: true });
  assert.deepEqual(fitToPlan({ days: 90 }, 90, TODAY), { period: { days: 90 }, limited: false });
  assert.deepEqual(fitToPlan({ days: 90 }, null, TODAY), { period: { days: 90 }, limited: false });
  assert.deepEqual(fitToPlan({ from: "2026-10-20", to: "2026-11-20" }, 60, TODAY), { period: { from: "2026-11-02", to: "2026-11-20" }, limited: true });
  assert.deepEqual(fitToPlan({ from: "2026-09-01", to: "2026-09-20" }, 60, TODAY), { period: { days: 30 }, limited: true });
  assert.deepEqual(fitToPlan({ from: "2026-11-02", to: "2026-11-20" }, 60, TODAY), { period: { from: "2026-11-02", to: "2026-11-20" }, limited: false });
});

test("a long answer covers a short need, never another end day", () => {
  assert.equal(satisfies(LONG, SHORT), true);
  assert.equal(satisfies(SHORT, LONG), false);
  assert.equal(satisfies(LONG, { history: "short", endDay: "2026-03-31" }), false);
});

test("short then long: the long answer takes over", () => {
  const first = run({ type: "ask", id: 1 }, { type: "answer", id: 1, loaded: answer(SHORT, 1) }, { type: "ask", id: 2 });
  assert.equal(findLoaded(first, SHORT)?.atMs, 1);
  assert.equal(findLoaded(first, LONG), null);
  const second = reportReducer(first, { type: "answer", id: 2, loaded: answer(LONG, 2) });
  assert.equal(findLoaded(second, SHORT)?.atMs, 2);
  assert.equal(second.loaded.length, 1);
});

test("an answer that comes too late is ignored", () => {
  const state = run({ type: "ask", id: 1 }, { type: "ask", id: 2 }, { type: "answer", id: 2, loaded: answer(LONG, 2) });
  assert.equal(reportReducer(state, { type: "answer", id: 1, loaded: answer(SHORT, 1) }), state);
  assert.equal(reportReducer(state, { type: "fail", id: 1, error: "late" }), state);
});

test("going back to what is loaded drops the call and its late answer", () => {
  const state = run({ type: "ask", id: 1 }, { type: "answer", id: 1, loaded: answer(SHORT, 1) }, { type: "ask", id: 2 }, { type: "settle" });
  assert.equal(state.pending, null);
  assert.equal(reportReducer(state, { type: "answer", id: 2, loaded: answer(LONG, 2) }), state);
});

test("waits once, and only as long as the server's window", () => {
  assert.equal(retryWaitSeconds(12, false), 13);
  assert.equal(retryWaitSeconds(60, false), 61);
  assert.equal(retryWaitSeconds(12, true), null);
  for (const none of [61, 0, undefined]) assert.equal(retryWaitSeconds(none, false), null);
  const waiting = run({ type: "ask", id: 1 }, { type: "wait", id: 1, seconds: 13 });
  assert.deepEqual([waiting.pending, waiting.waitSeconds], [1, 13]);
  assert.equal(reportReducer(waiting, { type: "answer", id: 1, loaded: answer(SHORT) }).waitSeconds, null);
});

test("an older period is kept beside the current one", () => {
  const past = { history: "short", endDay: "2026-03-31" } as const;
  const state = run({ type: "ask", id: 1 }, { type: "answer", id: 1, loaded: answer(SHORT, 1) }, { type: "ask", id: 2 }, { type: "answer", id: 2, loaded: answer(past, 2) });
  assert.equal(findLoaded(state, SHORT)?.atMs, 1);
  assert.equal(findLoaded(state, past)?.atMs, 2);
});

test("a failure keeps what was loaded, and a new call clears it", () => {
  const failed = run({ type: "ask", id: 1 }, { type: "answer", id: 1, loaded: answer(SHORT) }, { type: "ask", id: 2 }, { type: "fail", id: 2, error: "no" });
  assert.equal(failed.error, "no");
  assert.ok(findLoaded(failed, SHORT));
  assert.equal(reportReducer(failed, { type: "ask", id: 3 }).error, null);
});
