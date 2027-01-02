// R2: how fast a monitor answers, and whether that changed. Everything here
// comes from the daily values of the nightly job, which hold good answers only.
// A failed check never enters a number on the page.

import type { AccountReport } from "../../api/account-report";
import { formatDate, formatResponseTime } from "./format.ts";
import type { MonitorRow, Period, ReportModel } from "./model-types";
import { periodBefore } from "./period.ts";
import { DAY, nameOf } from "./spans.ts";
import { inDaysBefore } from "./words.ts";

/** "Now" is the last 7 days of the period, and needs 4 of them measured. */
export const NOW_DAYS = 7;
const MIN_NOW_DAYS = 4;
const MIN_BEFORE_DAYS = 7;
const MIN_SHARE = 0.3;
const MIN_DIFFERENCE_MS = 100;

/** Null: that day had too few good answers to tell. The chart leaves a gap. */
export interface SpeedDay { index: number; day: string; typicalMs: number | null; slowMs: number | null }
export type SpeedChange =
  | { kind: "slower" | "faster"; nowMs: number; wasMs: number; sinceMs: number }
  /** Both sides are known, and about the same. */
  | { kind: "none" }
  /** Too little to compare. Say nothing. */
  | { kind: "unknown" };
export interface SpeedView {
  checkId: string;
  days: SpeedDay[];
  /** The middle one of the daily values. */
  typicalMs: number;
  slowMs: number | null;
  change: SpeedChange;
  /** Share of the wait before the first byte, over the last `days` days. Null when unknown, or for a past period. */
  firstByte: { share: number; days: 7 | 30 | 90 } | null;
}

function median(values: readonly (number | null)[]): number | null {
  const s = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
}

/** One entry per loaded local day. A UTC day belongs to the local day that holds its noon. */
function localDays(report: AccountReport, checkId: string): SpeedDay[] | null {
  const speed = report.factsThroughMs === undefined ? undefined : report.checks[checkId]?.speed;
  if (!speed) return null;
  const { days, dayStartsMs } = report;
  const out = days.map((day, index): SpeedDay => ({ index, day, typicalMs: null, slowMs: null }));
  const firstNoon = Date.parse(`${speed.firstUtcDay}T12:00:00Z`);
  let index = 0;
  for (let i = 0; i < speed.typicalMs.length; i++) {
    const noon = firstNoon + i * DAY;
    if (!(noon >= dayStartsMs[0])) continue;
    while (index < days.length && noon >= dayStartsMs[index + 1]) index++;
    if (index >= days.length) break;
    out[index].typicalMs = speed.typicalMs[i] ?? null;
    out[index].slowMs = speed.slowMs[i] ?? null;
  }
  return out;
}

/** The day that splits the low values from the high ones best. The later one when two are as good. */
function changeDay(days: readonly SpeedDay[], wasMs: number, nowMs: number): number {
  const middle = (wasMs + nowMs) / 2;
  const isNew = (ms: number): boolean => (nowMs > wasMs ? ms > middle : ms < middle);
  const measured = days.filter((d) => d.typicalMs !== null);
  let score = measured.filter((d) => isNew(d.typicalMs!)).length; // all of them after the change
  let best = { score, index: measured[0].index };
  measured.forEach((d, i) => {
    score += isNew(d.typicalMs!) ? -1 : 1;
    if (score >= best.score && i + 1 < measured.length) best = { score, index: measured[i + 1].index };
  });
  return best.index;
}

const muchMore = (high: number, low: number): boolean => high - low >= Math.max(MIN_DIFFERENCE_MS, low * MIN_SHARE);

function changeOf(report: AccountReport, all: readonly SpeedDay[], period: Period): SpeedChange {
  // Any loaded days before will do. The rules for comparing down time do not
  // apply: this compares a monitor with itself, and counts its measured days.
  const before = periodBefore(report, period);
  if (!before) return { kind: "unknown" };
  const recent = all.slice(Math.max(period.from, period.to - NOW_DAYS), period.to).map((d) => d.typicalMs);
  const earlier = all.slice(before.from, before.to).map((d) => d.typicalMs);
  const enough = (list: readonly (number | null)[], min: number): boolean => list.filter((v) => v !== null).length >= min;
  if (!enough(recent, MIN_NOW_DAYS) || !enough(earlier, MIN_BEFORE_DAYS)) return { kind: "unknown" };
  const nowMs = median(recent)!;
  const wasMs = median(earlier)!;
  const kind = muchMore(nowMs, wasMs) ? "slower" : muchMore(wasMs, nowMs) ? "faster" : null;
  if (!kind) return { kind: "none" };
  const index = changeDay(all.slice(before.from, period.to), wasMs, nowMs);
  // The middle of the local day, so its date is that day in the reader's zone.
  return { kind, nowMs, wasMs, sinceMs: (report.dayStartsMs[index] + report.dayStartsMs[index + 1]) / 2 };
}

function firstByteOf(report: AccountReport, checkId: string, period: Period): SpeedView["firstByte"] {
  const shares = report.checks[checkId]?.speed?.firstByte;
  // The shares are counted back from now, so they say nothing about a past period.
  if (!shares || period.toMs !== report.dataThroughMs) return null;
  const days = period.n <= 7 ? 7 : period.n <= 30 ? 30 : 90;
  const share = shares[`d${days}`];
  return share ? { share, days } : null;
}

/** Null when there is nothing to show: no R2 data, a heartbeat, or no day with enough good answers. */
export function speedOf(report: AccountReport, checkId: string, period: Period): SpeedView | null {
  const all = localDays(report, checkId);
  if (!all) return null;
  const days = all.slice(period.from, period.to);
  const typicalMs = median(days.map((d) => d.typicalMs));
  if (typicalMs === null) return null;
  return { checkId, days, typicalMs, slowMs: median(days.map((d) => d.slowMs)), change: changeOf(report, all, period), firstByte: firstByteOf(report, checkId, period) };
}

export interface SpeedEntry { row: MonitorRow; view: SpeedView }

/** Those that got slower first, then the slowest. Empty: show no card. */
export function speedList(model: ReportModel, report: AccountReport): SpeedEntry[] {
  return model.rows
    .flatMap((row): SpeedEntry[] => {
      const view = speedOf(report, row.check.id, model.period);
      return view ? [{ row, view }] : [];
    })
    .sort((a, b) => Number(b.view.change.kind === "slower") - Number(a.view.change.kind === "slower") || b.view.typicalMs - a.view.typicalMs);
}

/** The line under the card's title. Null for a single monitor. */
export function speedSubtitle(model: ReportModel, list: readonly SpeedEntry[]): string | null {
  if (model.solo || !list.length) return null;
  if (list.some((e) => e.view.change.kind === "slower")) return "Those that got slower come first.";
  // "None got slower" needs an answer for every one of them. Only a heartbeat has no speed at all.
  const timed = model.rows.filter((r) => r.check.type !== "heartbeat").length;
  const sure = list.length === timed && list.every((e) => e.view.change.kind !== "unknown");
  return sure && timed > 1 ? `No ${model.noun} got clearly slower. The slowest come first.` : "The slowest come first.";
}

const recentDays = (period: Period, report: AccountReport): string => {
  if (period.n <= NOW_DAYS) return period.n === 1 ? "on this day" : `in these ${period.n} days`;
  return period.toMs === report.dataThroughMs ? `in the last ${NOW_DAYS} days` : `in the last ${NOW_DAYS} of these ${period.n} days`;
};

/** What we can say about one monitor's speed, as whole sentences. */
export function speedSentences({ row, view }: SpeedEntry, model: ReportModel, report: AccountReport): string[] {
  const { change, typicalMs, slowMs } = view;
  const { period } = model;
  if (change.kind === "slower" || change.kind === "faster") {
    return [
      `${nameOf(row.check)} got ${change.kind} around ${formatDate(change.sinceMs, report.timeZone)}.`,
      `A typical answer took ${formatResponseTime(change.nowMs)} ${recentDays(period, report)}, and ${formatResponseTime(change.wasMs)} ${inDaysBefore(period.n)}.`,
      MOVE_NOTE,
    ];
  }
  const out = [`A typical answer took ${formatResponseTime(typicalMs)}.`];
  if (slowMs !== null && slowMs > typicalMs && formatResponseTime(slowMs) !== formatResponseTime(typicalMs)) out.push(`On a typical day about 1 in 10 took longer than ${formatResponseTime(slowMs)}.`);
  if (change.kind === "none") out.push(`No clear change from ${inDaysBefore(period.n).replace(/^in /, "")}.`);
  return out;
}

/** "In the last 30 days, 64% of the wait was for the first byte." */
export function firstByteSentence(view: SpeedView): string | null {
  const percent = view.firstByte && Math.round(view.firstByte.share * 100);
  return percent ? `In the last ${view.firstByte!.days} days, ${percent}% of the wait was for the first byte.` : null;
}

/** We do not know why it changed, and a move looks the same as a slower site. */
export const MOVE_NOTE = "A new address or another region also shows up here.";

export const SPEED_NOTE = "Speed is measured per UTC day. Failed checks are left out.";
