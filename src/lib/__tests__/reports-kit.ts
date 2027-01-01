// Small made up reports for the tests of src/lib/reports. Times are real moments; the kit turns them into offsets.

import type { AccountReport, ReportCheckData, ReportSpan, SpanState } from "../../api/account-report";
import type { Website } from "../../types";
import { dayKeyAt } from "../reports/format.ts";
import type { PeriodChoice, ReportModel, Scope, VerdictPart } from "../reports/model-types";
import { buildReportModel } from "../reports/model.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** "2026-12-17 14:02" in UTC. */
export const utc = (text: string): number => Date.parse(`${text.replace(" ", "T")}${text.length > 10 ? ":00" : "T00:00:00"}Z`);

export const text = (parts: VerdictPart[]): string => parts.map((p) => p.text).join("");

/** The first moment of a local day, also where midnight does not exist. */
export function startOfDay(day: string, timeZone: string): number {
  let low = utc(day) - 15 * HOUR;
  let high = utc(day) + 15 * HOUR;
  while (high - low > MIN) {
    const middle = low + Math.floor((high - low) / 2 / MIN) * MIN;
    if (dayKeyAt(middle, timeZone) >= day) high = middle;
    else low = middle;
  }
  return high;
}

export const addDays = (day: string, n: number): string => new Date(utc(day) + n * DAY).toISOString().slice(0, 10);

export type AbsoluteSpan = [state: SpanState, startMs: number, endMs: number];

export interface KitOptions {
  through: number;
  loaded?: number;
  /** The last local day, for an answer that was asked to end earlier. Spans are cut there, as the server does. */
  endDay?: string;
  timeZone?: string;
  /** Spans per monitor. Null: the report does not know it. */
  spans: Record<string, AbsoluteSpan[] | null>;
}

export function makeReport({ through, loaded = 62, endDay, timeZone = "UTC", spans }: KitOptions): AccountReport {
  const today = endDay ?? dayKeyAt(through, timeZone);
  const days = Array.from({ length: loaded }, (_, i) => addDays(today, i - loaded + 1));
  const dayStartsMs = [...days, addDays(today, 1)].map((d) => startOfDay(d, timeZone));
  const base = dayStartsMs[0];
  const end = Math.min(through, dayStartsMs[loaded]);
  const checks: Record<string, ReportCheckData> = {};
  for (const [id, list] of Object.entries(spans)) {
    if (!list) continue;
    checks[id] = {
      spans: list.map(([s, a, b]): ReportSpan => [s, Math.max(0, a - base), Math.min(end, b) - base]).filter(([, a, b]) => b > a).sort((a, b) => a[1] - b[1]),
    };
  }
  return { v: 1, timeZone, historyStartMs: base, dataThroughMs: through, days, dayStartsMs, planDays: 365, limitedByPlan: false, checks };
}

export const makeCheck = (id: string, more: Partial<Website> = {}): Website => ({
  id, userId: "user", name: id, url: `https://${id}.example`, type: "website", status: "online",
  consecutiveFailures: 0, consecutiveSuccesses: 9, createdAt: utc("2025-01-01"), ...more,
});

export interface ModelOptions extends KitOptions { more?: Record<string, Partial<Website>>; period?: PeriodChoice; scope?: Scope; nowMs?: number }

/** A model of monitors named after the keys of `spans`. */
export function model(o: ModelOptions): ReportModel {
  return buildReportModel({
    report: makeReport(o), checks: Object.keys(o.spans).map((id) => makeCheck(id, o.more?.[id])),
    period: o.period ?? { days: 30 }, scope: o.scope ?? { kind: "all" }, nowMs: o.nowMs ?? o.through + 15 * MIN,
  });
}

/** Seeded, so a failure can be repeated. */
export function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const ZONES: [zone: string, through: string][] = [
  ["UTC", "2026-12-31 14:10"], ["Europe/Copenhagen", "2026-04-08 09:13"], ["Europe/Copenhagen", "2026-11-03 21:40"], ["America/New_York", "2026-11-10 03:20"],
  ["America/Santiago", "2026-09-20 03:30"], ["Australia/Lord_Howe", "2026-10-12 13:45"], ["Asia/Kolkata", "2026-06-30 18:31"], ["Pacific/Auckland", "2026-04-20 11:59"],
  ["Pacific/Kiritimati", "2026-06-30 10:00"], ["America/St_Johns", "2026-03-20 02:31"],
];

/** Random spans that never overlap, with bursts in which several monitors go down at about the same time. */
export function randomAccount(seed: number, timeZone: string, through: number, loaded: number): { report: AccountReport; checks: Website[] } {
  const r = random(seed);
  const first = through - (loaded + 1) * DAY;
  const bursts = Array.from({ length: 6 }, () => first + r() * (through - first));
  const spans: Record<string, AbsoluteSpan[] | null> = {};
  const checks: Website[] = [];
  const count = 1 + Math.floor(r() * 14);
  for (let i = 0; i < count; i++) {
    const id = `m${i}`;
    const createdAt = Math.floor(r() < 0.3 ? through - r() * 70 * DAY : first - DAY);
    const starts = [...bursts.filter(() => r() < 0.5).map((b) => b + r() * 7 * MIN), ...Array.from({ length: Math.floor(r() * (r() < 0.2 ? 40 : 6)) }, () => first + r() * (through - first))];
    const list: AbsoluteSpan[] = createdAt > first ? [["n", first - DAY, createdAt]] : [];
    let end = Math.max(first - DAY, createdAt);
    for (const start of starts.map(Math.floor).sort((a, b) => a - b)) {
      if (start < end) continue;
      const state = (["d", "d", "d", "m", "b", "n"] as const)[Math.floor(r() * 6)];
      const length = Math.floor(1 + r() ** 3 * (state === "d" ? 2 * DAY : 4 * DAY));
      list.push([state, start, start + length]);
      end = start + length;
    }
    spans[id] = r() < 0.05 ? null : list;
    checks.push(makeCheck(id, { createdAt, folder: r() < 0.5 ? "A" : "B/C", status: r() < 0.1 ? "offline" : "online", disabled: r() < 0.1, type: r() < 0.7 ? "website" : "tcp" }));
  }
  return { report: makeReport({ through, loaded, timeZone, spans }), checks };
}
