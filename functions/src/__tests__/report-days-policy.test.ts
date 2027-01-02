// When kept days of a monitor may be used, and how they join fresh ones.
import test from "node:test";
import assert from "node:assert/strict";

import { closedResponsePoints, cutDays, joinDays, planKeptDays, trustedEndMs, type KeptDays, type TableDays } from "../report-days-policy";
import { nextEntries } from "../report-metrics-cache";
import { MAX_REREAD_DAYS, type ResponsePoint } from "../report-policy";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(`${iso}Z`);
const END = at("2026-12-20T00:00");

const point = (startMs: number, avgMs: number | null, unread = false): ResponsePoint => ({
  startMs, totalChecks: 24, onlineChecks: 20, offlineChecks: 4, samples: avgMs === null ? 0 : 20, avgMs, minMs: avgMs, maxMs: avgMs, ...(unread ? { unread: true } : {}),
});
const key = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** `n` days up to END, all with failures. The newest MAX_REREAD_DAYS were looked up, as a query does. */
const failing = (n: number, endMs = END): TableDays => {
  const days = Array.from({ length: n }, (_, i) => endMs - (n - i) * DAY);
  const asked = days.slice(-MAX_REREAD_DAYS);
  return {
    rows: days.map((d) => ({ checkId: "c1", day: key(d), coveredToMs: d + DAY, segments: [] })),
    summaries: days.map((d) => point(d, null, true)),
    reread: asked.map(key),
    rereadPoints: asked.map((d) => point(d, 200)),
  };
};
const kept = (readAt: string, n = 30): KeptDays => ({ startMs: END - n * DAY, endMs: END, readAtMs: at(readAt), days: failing(n) });

test("the last day is trusted until its summary is written again", () => {
  const last = (readAt: string, now: string) => key(trustedEndMs(kept(readAt), at(now)) - 1);
  assert.equal(last("2026-12-20T02:12", "2026-12-20T02:29"), "2026-12-19");
  assert.equal(last("2026-12-20T02:12", "2026-12-20T02:30"), "2026-12-18");
  assert.equal(last("2026-12-20T02:31", "2026-12-20T03:29"), "2026-12-19");
  assert.equal(last("2026-12-20T03:30", "2026-12-20T14:29"), "2026-12-19");
  assert.equal(last("2026-12-20T02:31", "2026-12-20T03:30"), "2026-12-18");
  assert.equal(last("2026-12-20T02:31", "2026-12-20T14:30"), "2026-12-18");
  assert.equal(last("2026-12-20T14:30", "2026-12-21T02:00"), "2026-12-19");
});

test("kept days serve a range inside them, until the next day closes", () => {
  const now = at("2026-12-20T02:20");
  const k = kept("2026-12-20T02:12");
  const span = { startMs: END - 7 * DAY, endMs: END };
  assert.deepEqual(planKeptDays(k, span, END, now), { base: k, missing: null });
  assert.deepEqual(planKeptDays(k, span, END + DAY, now), { base: null, missing: span });
  const longer = { startMs: END - 31 * DAY, endMs: END };
  assert.deepEqual(planKeptDays(k, longer, END, now), { base: null, missing: longer });
  assert.deepEqual(planKeptDays(null, span, END, now), { base: null, missing: span });

  const late = planKeptDays(k, span, END, at("2026-12-20T03:10"));
  assert.deepEqual(late.missing, { startMs: END - DAY, endMs: END });
  assert.equal(late.base!.days.rows.at(-1)!.day, "2026-12-18");
  // A range that ends before yesterday does not need it.
  assert.equal(planKeptDays(k, { startMs: END - 7 * DAY, endMs: END - 2 * DAY }, END, at("2026-12-20T03:10")).missing, null);
});

test("cutting keeps whole UTC days, and joining the halves gives the whole", () => {
  const days = failing(30);
  const cut = cutDays(days, { startMs: END - 3 * DAY + 5 * HOUR, endMs: END - DAY + HOUR });
  assert.deepEqual(cut.rows.map((r) => r.day), ["2026-12-17", "2026-12-18", "2026-12-19"]);
  const seam = END - 11 * DAY;
  assert.deepEqual(joinDays(cutDays(days, { startMs: 0, endMs: seam }), cutDays(days, { startMs: seam, endMs: END })), days);
});

test("the limit on days with failures counts within the range that is asked for", () => {
  const total = MAX_REREAD_DAYS + 10;
  const all = failing(total);
  const read = (points: ResponsePoint[] | null) => points?.filter((p) => p.avgMs !== null).length;
  assert.equal(read(closedResponsePoints(all)), MAX_REREAD_DAYS);
  // Same end: the same days are the newest.
  assert.equal(read(closedResponsePoints(cutDays(all, { startMs: END - 95 * DAY, endMs: END }))), MAX_REREAD_DAYS);
  // An earlier end is due days that were never looked up.
  assert.equal(closedResponsePoints(cutDays(all, { startMs: 0, endMs: END - 5 * DAY })), null);
  // One more day on the end pushes the oldest one out, as in one query.
  const grown = joinDays(all, failing(1, END + DAY));
  assert.deepEqual(closedResponsePoints(grown), closedResponsePoints(failing(total + 1, END + DAY)));
});

test("a day whose raw rows are gone keeps its summary", () => {
  const days = failing(2);
  days.rereadPoints.shift();
  assert.deepEqual(closedResponsePoints(days)!.map((p) => [p.avgMs, !!p.unread]), [[null, true], [200, false]]);
});

test("the document keeps the newest monitors that fit, and none from before the last closed day", () => {
  const entry = (endMs: number, readAtMs: number, bytes = 10) => ({ startMs: 0, endMs, readAtMs, daysGz: Buffer.alloc(bytes) });
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`m${i}`, entry(END, i)]));
  const next = nextEntries({ ...many, old: entry(END - DAY, 99), c1: entry(END, 1) }, "c1", entry(END, 50));
  assert.equal(Object.keys(next).length, 12);
  assert.equal(next.c1.readAtMs, 50);
  assert.ok(next.m19 && !next.m8 && !next.old);
  assert.deepEqual(Object.keys(nextEntries({ big: entry(END, 9, 800_000), small: entry(END, 8) }, "c1", entry(END, 50, 200_000))), ["c1"]);
});
