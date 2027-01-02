// R2: the speed chart as numbers and paths. Pure: the days and the size go in,
// what to draw comes out. A day without a value is a hole in every line, never 0.

import { formatDayLong, formatResponseTime } from "./reports/format.ts";
import type { SpeedChange, SpeedDay } from "./reports/speed.ts";

export interface ChartPoint { x: number; y: number }
export interface SpeedChartShape {
  xOf: (place: number) => number;
  yOf: (ms: number) => number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  grid: { y: number; label: string }[];
  typical: string;
  slow: string;
  /** Between the two lines. */
  area: string;
  /** Values with a hole on both sides. A line through one point shows nothing. */
  lone: { typical: ChartPoint[]; slow: ChartPoint[] };
  /** The names and last values of the lines, pushed apart when they are close. */
  ends: { name: "Slow" | "Typical"; value: string; x: number; y: number }[];
  change: { x: number; label: string; before: boolean } | null;
}

const LEFT = 52;
const RIGHT = 62;
const TOP = 26;
const BOTTOM = 26;
const STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000, 50_000, 100_000];
/** Room that "Slower from here" needs to the left of its line. */
const CHANGE_LABEL = 110;
const END_GAP = 32;

type Key = "typicalMs" | "slowMs";

/** Places of days that follow each other and all have a value. */
export function measuredRuns(days: readonly SpeedDay[], has: (day: SpeedDay) => boolean): number[][] {
  const runs: number[][] = [];
  days.forEach((day, i) => {
    if (!has(day)) return;
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] === i - 1) last.push(i);
    else runs.push([i]);
  });
  return runs;
}

/** Null when no day has a value, or there is no room. */
export function speedChart(days: readonly SpeedDay[], change: SpeedChange, dayStartsMs: readonly number[], width: number, height: number): SpeedChartShape | null {
  const values = days.flatMap((d) => [d.typicalMs, d.slowMs]).filter((v): v is number => v !== null);
  const right = width - RIGHT;
  if (!values.length || right <= LEFT) return null;

  const most = Math.max(...values, 1);
  const step = STEPS.find((s) => most / s <= 4) ?? Math.ceil(most / 4);
  const max = Math.ceil(most / step) * step;
  const bottom = height - BOTTOM;
  const gap = days.length > 1 ? (right - LEFT) / (days.length - 1) : 0;
  const xOf = (i: number): number => (gap ? LEFT + i * gap : (LEFT + right) / 2);
  const yOf = (ms: number): number => TOP + (bottom - TOP) * (1 - ms / max);

  const at = (i: number, key: Key): ChartPoint => ({ x: xOf(i), y: yOf(days[i][key]!) });
  const say = ({ x, y }: ChartPoint): string => `${x.toFixed(1)} ${y.toFixed(1)}`;
  const line = (points: ChartPoint[]): string => `M${points.map(say).join("L")}`;
  const runsOf = (key: Key): number[][] => measuredRuns(days, (d) => d[key] !== null);
  const draw = (key: Key): { d: string; lone: ChartPoint[] } => {
    const runs = runsOf(key);
    return {
      d: runs.filter((r) => r.length > 1).map((r) => line(r.map((i) => at(i, key)))).join(""),
      lone: runs.filter((r) => r.length === 1).map(([i]) => at(i, key)),
    };
  };
  const typical = draw("typicalMs");
  const slow = draw("slowMs");
  const area = measuredRuns(days, (d) => d.typicalMs !== null && d.slowMs !== null)
    .filter((r) => r.length > 1)
    .map((r) => `${line([...r.map((i) => at(i, "slowMs")), ...[...r].reverse().map((i) => at(i, "typicalMs"))])}Z`).join("");

  return {
    xOf, yOf, top: TOP, bottom, left: LEFT, right,
    grid: Array.from({ length: Math.round(max / step) + 1 }, (_, i) => ({ y: yOf(i * step), label: axisLabel(i * step) })),
    typical: typical.d, slow: slow.d, area, lone: { typical: typical.lone, slow: slow.lone },
    ends: endsOf(days, at),
    change: changeLine(days, change, dayStartsMs, xOf, gap),
  };
}

const axisLabel = (ms: number): string => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);

function endsOf(days: readonly SpeedDay[], at: (i: number, key: Key) => ChartPoint): SpeedChartShape["ends"] {
  let last = days.length - 1;
  while (last >= 0 && days[last].typicalMs === null) last--;
  if (last < 0) return [];
  const ends = ([["Slow", "slowMs"], ["Typical", "typicalMs"]] as const)
    .filter(([, key]) => days[last][key] !== null)
    .map(([name, key]) => ({ name, value: formatResponseTime(days[last][key]!), ...at(last, key) }));
  if (ends.length === 2 && ends[1].y - ends[0].y < END_GAP) {
    const middle = (ends[0].y + ends[1].y) / 2;
    ends[0].y = middle - END_GAP / 2;
    ends[1].y = middle + END_GAP / 2;
  }
  return ends;
}

/** Just before the first day of the new speed. Null when it changed before the days shown, or not at all. */
function changeLine(days: readonly SpeedDay[], change: SpeedChange, dayStartsMs: readonly number[], xOf: (i: number) => number, gap: number): SpeedChartShape["change"] {
  if (change.kind !== "slower" && change.kind !== "faster") return null;
  const place = days.findIndex((d) => change.sinceMs >= dayStartsMs[d.index] && change.sinceMs < dayStartsMs[d.index + 1]);
  if (place < 1) return null;
  const x = xOf(place) - gap / 2;
  return { x, label: `${change.kind === "slower" ? "Slower" : "Faster"} from here`, before: x - LEFT > CHANGE_LABEL };
}

/** The day nearest to a point on the chart. */
export function placeAt(shape: SpeedChartShape, count: number, x: number): number {
  return Math.max(0, Math.min(count - 1, Math.round(((x - shape.left) / (shape.right - shape.left)) * (count - 1))));
}

/** "Typical 480 ms, slow 860 ms" */
export function speedWords({ typicalMs, slowMs }: Pick<SpeedDay, "typicalMs" | "slowMs">): string {
  if (typicalMs === null) return "Too few good answers to say";
  return `Typical ${formatResponseTime(typicalMs)}${slowMs === null ? "" : `, slow ${formatResponseTime(slowMs)}`}`;
}

export const speedDayLabel = (day: SpeedDay): string => `${formatDayLong(day.day)}: ${speedWords(day)}`;
