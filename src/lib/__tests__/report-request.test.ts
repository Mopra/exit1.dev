import test from "node:test";
import assert from "node:assert/strict";
import type { AccountReport } from "../../api/account-report.ts";
import {
  failureOf, findLoaded, fitToPlan, historyFor, isCovered, NO_REPORT, reportReducer, retryWaitSeconds, satisfies, shouldUpdate, wantedHistory,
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

test("one monitor gets the long history in one call, and waits until that is known", () => {
  assert.equal(wantedHistory({ days: 30 }, TODAY, true, null), null);
  assert.equal(wantedHistory({ days: 30 }, TODAY, null, 365), null);
  assert.deepEqual(wantedHistory({ days: 30 }, TODAY, null, 60), SHORT); // the number of monitors makes no difference
  assert.deepEqual(wantedHistory({ days: 30 }, TODAY, false, null), SHORT);
  assert.deepEqual(wantedHistory({ days: 90 }, TODAY, null, null), LONG);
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
  assert.equal(reportReducer(state, { type: "fail", id: 1, error: { reason: "late" } }), state);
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
  const failed = run({ type: "ask", id: 1 }, { type: "answer", id: 1, loaded: answer(SHORT) }, { type: "ask", id: 2 }, { type: "fail", id: 2, error: { reason: null } });
  assert.deepEqual(failed.error, { reason: null });
  assert.ok(findLoaded(failed, SHORT));
  assert.equal(reportReducer(failed, { type: "ask", id: 3 }).error, null);
});

test("a stale answer stays in view until the new one is there", () => {
  const stale = run({ type: "ask", id: 1 }, { type: "answer", id: 1, loaded: answer(LONG, 1) }, { type: "stale" });
  assert.equal(findLoaded(stale, SHORT)?.atMs, 1);
  assert.equal(isCovered(stale, SHORT), false);
  const asked = reportReducer(stale, { type: "ask", id: 2 });
  assert.equal(findLoaded(reportReducer(asked, { type: "fail", id: 2, error: { reason: null } }), LONG)?.atMs, 1);
  const fresh = reportReducer(asked, { type: "answer", id: 2, loaded: answer(LONG, 2) });
  assert.equal(isCovered(fresh, LONG), true);
  assert.equal(findLoaded(fresh, LONG)?.atMs, 2);
});

test("an open tab asks again after half an hour, once at a time", () => {
  const MIN = 60_000;
  const ask = (o: Partial<Parameters<typeof shouldUpdate>[0]>) =>
    shouldUpdate({ loaded: answer(SHORT, 0), visible: true, updating: false, lastTryMs: 0, nowMs: 31 * MIN, ...o });
  assert.equal(ask({}), true);
  assert.equal(ask({ nowMs: 30 * MIN }), false);
  assert.equal(ask({ visible: false }), false);
  assert.equal(ask({ updating: true }), false);
  assert.equal(ask({ loaded: null }), false);
  assert.equal(ask({ lastTryMs: 20 * MIN }), false); // the last try failed: wait as long again
  assert.equal(ask({ lastTryMs: 20 * MIN, nowMs: 51 * MIN }), true);
  assert.equal(ask({ loaded: answer({ history: "short", endDay: "2026-03-31" }, 0) }), false);
});

test("a used up limit keeps the server's words, any other failure has none", () => {
  const code = "functions/resource-exhausted";
  const text = "This account has loaded too many reports. Try again in 40 minutes.";
  assert.equal(failureOf({ code, message: text }).reason, text);
  assert.match(failureOf({ code, message: "Too many", details: { retryAfterSeconds: 9 } }).reason!, /9s/);
  assert.equal(failureOf({ code, message: "resource-exhausted" }).reason, null); // the platform, not our limit
  assert.equal(failureOf({ code: "functions/unavailable", message: "Down" }).reason, null);
  assert.equal(failureOf(new Error("offline")).reason, null);
  assert.equal(failureOf(null).reason, null);
});

test("60 days back: on every plan, and with the days before it in one answer", () => {
  assert.deepEqual(fitToPlan({ days: 60 }, 60, TODAY), { period: { days: 60 }, limited: false });
  assert.deepEqual(historyFor({ days: 60 }, TODAY), { history: "long" });
});
