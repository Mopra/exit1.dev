// The chart "over time" as numbers and paths. Pure. Each measure has a panel
// and a scale of its own, and all panels share one time axis.

import { formatDuration, formatNumber, formatResponseTime } from "./reports/format.ts";
import type { TrendPoint } from "./reports/kpis.ts";

export type Measure = "incidents" | "downtime" | "uptime" | "response";
export interface Panel {
  top: number;
  bottom: number;
  /** Lines of the scale, lowest first. */
  grid: { y: number; label: string }[];
  /** One path per bar. */
  bars: string[];
  line: string;
  /** Values with a hole on both sides. */
  lone: { x: number; y: number }[];
  yOf: (value: number) => number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DURATIONS = [1, 2, 5, 10, 15, 30].map((m) => m * MINUTE).concat([1, 2, 3, 6, 12].map((h) => h * HOUR), [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].map((d) => d * DAY));
const FLOORS = [0.999, 0.995, 0.99, 0.98, 0.95, 0.9, 0.75, 0.5, 0];
const MAX_BAR = 24;

export const valueOf = (p: TrendPoint, m: Measure): number | null =>
  m === "incidents" ? p.incidents : m === "downtime" ? p.downMs : m === "uptime" ? p.uptime : p.responseMs;

/** The next round whole number. */
function round(n: number): number {
  const size = 10 ** Math.floor(Math.log10(n));
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map((k) => k * size).find((v) => v >= n && Number.isInteger(v))!;
}

/** The lowest and the highest line, in words. */
export function scaleOf(measure: Measure, values: readonly number[]): { low: number; high: number; label: (v: number) => string } {
  const most = Math.max(...values, 0);
  switch (measure) {
    case "incidents": return { low: 0, high: round(Math.max(1, most)), label: formatNumber };
    case "downtime": return { low: 0, high: DURATIONS.find((d) => d >= most) ?? round(most / DAY) * DAY, label: (v) => (v === DAY ? "1 day" : v ? formatDuration(v) : "0") };
    case "uptime": return { low: FLOORS.find((f) => f <= Math.min(...values, 1))!, high: 1, label: (v) => `${Number((v * 100).toFixed(2))}%` };
    case "response": return { low: 0, high: round(Math.max(1, most)), label: (v) => (v ? formatResponseTime(v).replace(".0 s", " s") : "0") };
  }
}

export interface Axis { left: number; right: number; band: number; count: number }
export const axisOf = (count: number, width: number, left: number, right: number): Axis =>
  ({ left, right: width - right, band: (width - left - right) / count, count });
export const xOf = (a: Axis, place: number): number => a.left + (place + 0.5) * a.band;
export const placeOf = (a: Axis, x: number): number => Math.max(0, Math.min(a.count - 1, Math.floor((x - a.left) / a.band)));

const MIN_TIP = 140;

/**
 * The tooltip stands beside its point, on the side with more room, so it covers
 * neither the point nor the switches above. A wide band, as with one point
 * alone, leaves no room beside it: then it stands next to the point itself.
 */
export function tipOf(a: Axis, place: number, width: number): { left?: number; right?: number; maxWidth: number } {
  const x = xOf(a, place);
  const after = width - x >= x;
  const side = Math.max(x, width - x);
  const beside = side - a.band / 2 - 8;
  const room = Math.min(width, beside >= MIN_TIP ? beside : Math.max(MIN_TIP, side - 12));
  return after ? { left: width - room, maxWidth: room } : { right: width - room, maxWidth: room };
}

/** Places next to each other for which `has` is true: [first, last]. */
export function runsOf(points: readonly TrendPoint[], has: (p: TrendPoint) => boolean): [number, number][] {
  const runs: [number, number][] = [];
  points.forEach((p, i) => {
    if (!has(p)) return;
    const last = runs[runs.length - 1];
    if (last?.[1] === i - 1) last[1] = i;
    else runs.push([i, i]);
  });
  return runs;
}

export function panelOf(points: readonly TrendPoint[], measure: Measure, axis: Axis, top: number, height: number): Panel {
  const { low, high, label } = scaleOf(measure, points.flatMap((p) => valueOf(p, measure) ?? []));
  const bottom = top + height;
  const yOf = (v: number): number => bottom - ((v - low) / (high - low)) * height;
  const n = (v: number): string => v.toFixed(1);
  const base = { top, bottom, yOf, grid: [low, high].map((v) => ({ y: yOf(v), label: label(v) })) };
  if (measure === "incidents" || measure === "downtime") {
    const width = Math.max(1.5, Math.min(MAX_BAR, axis.band * 0.7));
    const bars = points.flatMap((p, i) => {
      const v = valueOf(p, measure);
      if (!v) return [];
      const x = xOf(axis, i) - width / 2;
      const y = Math.min(yOf(v), bottom - 2); // the smallest one can still be seen
      const r = Math.min(4, width / 2, bottom - y);
      return [`M${n(x)} ${n(bottom)}V${n(y + r)}q0 ${n(-r)} ${n(r)} ${n(-r)}H${n(x + width - r)}q${n(r)} 0 ${n(r)} ${n(r)}V${n(bottom)}Z`];
    });
    return { ...base, bars, line: "", lone: [] };
  }
  const at = (i: number): { x: number; y: number } => ({ x: xOf(axis, i), y: yOf(valueOf(points[i], measure)!) });
  const runs = runsOf(points, (p) => valueOf(p, measure) !== null);
  return {
    ...base, bars: [],
    line: runs.filter(([a, b]) => b > a).map(([a, b]) => `M${Array.from({ length: b - a + 1 }, (_, k) => at(a + k)).map(({ x, y }) => `${n(x)} ${n(y)}`).join("L")}`).join(""),
    lone: runs.filter(([a, b]) => a === b).map(([a]) => at(a)),
  };
}
