// What an outage looks like on a time axis, and how its replay moves. Pure: no
// React, no clock. The Reports page draws exactly what these functions return.
//
// A replay is a list of lanes and a list of steps: here one lane and two steps.
// When an outage has facts, replay-facts.ts adds the second region and the steps
// in between.

import type { AccountReport } from "../api/account-report";
import type { Website } from "../types";
import type { Outage, OutageEvent, Period } from "./reports/model-types";
import { ourCause } from "./reports/cause-words.ts";
import { formatIntervalLabel } from "./check-intervals.ts";
import { dayKeyAt, formatDate, formatDuration, formatTime, formatTimeNear } from "./reports/format.ts";
import { edgesOf as endsOf, insideOf, isLowerLimit, lengthOf, MINUTE, nameOf, type OutageEnd, type OutageStart } from "./reports/spans.ts";
import { atLeast, roughly, upTo } from "./reports/words.ts";

const DAY_MINUTES = 1440;

export interface View { fromMs: number; toMs: number }
/** "gap" is the time between two checks: the outage began or ended somewhere inside it. */
export type SegmentKind = "up" | "gap" | "down" | "maintenance" | "none";
export interface Segment extends View { kind: SegmentKind }
export type Tone = "ok" | "bad" | "none";
export interface ReplayStep { key: string; atMs: number; title: string; text: string; tone: Tone }
export interface ReplayLane {
  key: string;
  label: string;
  detail: string;
  segments: Segment[];
  /** One moment on the lane, such as the answer of a second region. */
  mark?: { atMs: number; label: string; tone: Tone };
}
export interface ReplayTimeline extends View {
  /** What the screen says before the first step. Absent when we do not know. */
  before?: { title: string; text: string };
  steps: ReplayStep[];
  lanes: ReplayLane[];
  /** A gap wide enough to see, so it needs a word. */
  hasGap: boolean;
  /** Times alone are not enough: the outage runs over more than one local day. */
  showDate: boolean;
  /** So short that its steps would all read the same minute. */
  showSeconds: boolean;
}

// ----------------------------------------------------- where an outage begins and ends

interface Edges { start: OutageStart; end: OutageEnd; startGapMs: number; endGapMs: number }

/**
 * What came right before and right after. An outage that touches time we did
 * not measure has no known start, or never came "back up" as far as we saw.
 */
function edgesOf(outage: Outage, check: Website | undefined, report: AccountReport): Edges {
  const from = outage.startMs - report.historyStartMs;
  const to = outage.endMs - report.historyStartMs;
  const spans = report.checks[outage.checkId]?.spans ?? [];
  const { start, end } = endsOf(report, outage);
  const interval = (check?.checkFrequency ?? 0) * MINUTE; // today's interval, the best we know
  const upSince = Math.max(0, ...spans.filter((s) => s[2] <= from).map((s) => s[2]));
  return {
    start, end,
    startGapMs: start === "seen" ? Math.min(interval, from - upSince) : 0,
    // Something of the outage must stay solid, also when it was shorter than one interval.
    endGapMs: end === "up" ? Math.min(interval, (to - from) * 0.85) : 0,
  };
}

// ------------------------------------------------------------------------ the picture

function viewOf(outages: readonly Outage[], gapMs: number): View {
  const a = Math.min(...outages.map((o) => o.startMs));
  const b = Math.max(...outages.map((o) => o.endMs));
  const length = b - a;
  const pad = Math.max(length * 0.28, gapMs * 1.5, Math.min(6 * MINUTE, 2 * length + MINUTE));
  return { fromMs: a - pad, toMs: b + pad };
}

const KIND = { d: "down", m: "maintenance", b: "none", n: "none" } as const;

function segmentsOf(outage: Outage, edges: Edges, view: View, report: AccountReport): Segment[] {
  const out: Segment[] = [];
  const add = (kind: SegmentKind, fromMs: number, toMs: number): void => {
    if (toMs > fromMs) out.push({ kind, fromMs, toMs });
  };
  /** Everything around the outage: up, unless a span says otherwise. */
  const surroundings = (fromMs: number, toMs: number): void => {
    const first = Math.max(fromMs, report.historyStartMs);
    const last = Math.min(toMs, report.dataThroughMs, report.dayStartsMs[report.dayStartsMs.length - 1]);
    add("none", fromMs, Math.min(first, toMs));
    let at = first;
    for (const [state, a, b] of report.checks[outage.checkId]?.spans ?? []) {
      const start = Math.max(at, a + report.historyStartMs);
      const end = Math.min(last, b + report.historyStartMs);
      if (end <= start) continue;
      add("up", at, start);
      add(KIND[state], start, end);
      at = end;
    }
    add("up", at, last);
    add("none", Math.max(last, fromMs), toMs);
  };
  surroundings(view.fromMs, outage.startMs - edges.startGapMs);
  add("gap", outage.startMs - edges.startGapMs, outage.startMs);
  add("down", outage.startMs, outage.endMs - edges.endGapMs);
  add("gap", outage.endMs - edges.endGapMs, outage.endMs);
  surroundings(outage.endMs, view.toMs);
  return out;
}

/** A gap of a minute is gone from sight in an outage of days. */
const isVisible = (ms: number, view: View): boolean => ms > (view.toMs - view.fromMs) * 0.004;

/** Where a moment sits on the axis, in percent. */
export function percentAt(view: View, ms: number): number {
  return ((ms - view.fromMs) / (view.toMs - view.fromMs)) * 100;
}

// --------------------------------------------------------------------------- the axis

const TICK_MINUTES = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, DAY_MINUTES, 2 * DAY_MINUTES, 3 * DAY_MINUTES, 7 * DAY_MINUTES, 14 * DAY_MINUTES, 30 * DAY_MINUTES];

/** The local clock read as if it were UTC, so ticks can be counted in round local times. */
function toWall(ms: number, timeZone: string): number {
  return Date.parse(`${dayKeyAt(ms, timeZone)}T${formatTime(ms, timeZone)}:00Z`) + (ms % MINUTE);
}

function fromWall(wall: number, timeZone: string): number {
  const guess = wall - (toWall(wall, timeZone) - wall);
  return guess - (toWall(guess, timeZone) - wall);
}

/** At most about `max` round local times. Midnight and whole days read as a date. */
export function axisTicks(view: View, timeZone: string, max: number): { atMs: number; label: string }[] {
  const minutes = (view.toMs - view.fromMs) / MINUTE;
  const step = (TICK_MINUTES.find((m) => minutes / m <= max) ?? 90 * DAY_MINUTES) * MINUTE;
  const ticks: { atMs: number; label: string }[] = [];
  const end = toWall(view.toMs, timeZone);
  for (let wall = Math.ceil(toWall(view.fromMs, timeZone) / step) * step; wall <= end; wall += step) {
    const atMs = fromWall(wall, timeZone);
    const x = percentAt(view, atMs);
    if (x < 4 || x > 96) continue; // the label would stick out
    const time = formatTime(atMs, timeZone);
    ticks.push({ atMs, label: time === "00:00" ? formatDate(atMs, timeZone) : time });
  }
  return ticks;
}

// -------------------------------------------------------------------------- the words

const sameDay = (a: number, b: number, timeZone: string): boolean => dayKeyAt(a, timeZone) === dayKeyAt(b, timeZone);

/** The end of something that began at `besideMs`: with its date when that is another day, and with seconds when it was short. */
function timeBeside(ms: number, besideMs: number, timeZone: string): string {
  return `${sameDay(ms, besideMs, timeZone) ? "" : `${formatDate(ms, timeZone)}, `}${formatTimeNear(ms, timeZone, ms - besideMs)}`;
}

/** "about 42 min", and "at least 2 h" when we did not see all of it. */
export const outageLength = (outage: Outage, report: AccountReport): string => roughly(lengthOf(outage), isLowerLimit(report, outage));

/** Down time inside the period, the part that counts. For several "up to 42 min", or "at least" when we did not see all of one. */
export function eventLength(event: OutageEvent, report: AccountReport, period: Period): string {
  const parts = event.outages.map((o) => insideOf(report, o, period));
  const longest = Math.max(...parts.map((p) => p.ms));
  const cut = parts.some((p) => p.atLeast);
  return parts.length === 1 ? roughly(longest, cut) : (cut ? atLeast : upTo)(longest);
}

const theseDays = (n: number): string => (n === 1 ? "this day" : "these days");

/** "Began 30 Nov, before these days." Null when it began in them. */
export function beganBefore(event: OutageEvent, report: AccountReport, period: Period): string | null {
  const early = event.outages.find((o) => insideOf(report, o, period).carried);
  if (!early) return null;
  const { sinceMs } = insideOf(report, early, period).carried!;
  return `Began ${sinceMs === null ? "" : `${formatDate(sinceMs, report.timeZone)}, `}before ${theseDays(period.n)}.`;
}

/** The replay draws whole outages. Says so when only a part of one counts here. */
export function partNote(event: OutageEvent, report: AccountReport, period: Period): string | null {
  if (event.outages.every((o) => o.startMs >= period.fromMs && o.endMs <= period.toMs)) return null;
  return `This shows the whole ${event.outages.length === 1 ? "outage" : "of each outage"}. Only the time in ${theseDays(period.n)} counts here: ${eventLength(event, report, period)}.`;
}

/** "Down until 06:55", for the line under an outage's name. "Counted as down until 06:55" when the failure was on our side. */
export function outageUntil(outage: Outage, report: AccountReport): string {
  const text = untilText(outage, report);
  return ourCause(outage.facts) ? text.replace(/^Still down/, "Still counted as down").replace(/^Down/, "Counted as down") : text;
}

function untilText(outage: Outage, report: AccountReport): string {
  const tz = report.timeZone;
  const at = timeBeside(outage.endMs, outage.startMs, tz);
  switch (edgesOf(outage, undefined, report).end) {
    case "ongoing": return `Still down at ${at}`;
    case "cut": return "Still down when this period ends";
    case "maintenance": return `Down until maintenance began at ${at}`;
    case "blocked": return `Down, then blocked from ${at}`;
    case "unmeasured": return `Down, then no data from ${at}`;
    default: return `Down until ${at}`;
  }
}

function startStep(outage: Outage, edges: Edges, heartbeat: boolean): ReplayStep {
  const step = { key: "down", atMs: outage.startMs, tone: "bad" as const };
  if (edges.start === "unknown") return { ...step, title: "Already down", text: "It was down when our data begins. The real start is earlier." };
  if (edges.start === "maintenance") return { ...step, title: "Went down", text: "It was down when the maintenance ended." };
  return { ...step, title: "Went down", text: heartbeat ? "The ping we expected did not come." : "Our checks found it down." };
}

function endStep(outage: Outage, edges: Edges, heartbeat: boolean, report: AccountReport): ReplayStep {
  const step = { key: "end", atMs: outage.endMs };
  const length = outageLength(outage, report);
  switch (edges.end) {
    case "ongoing": return { ...step, tone: "bad", title: "Still down", text: "This is as far as we have counted. We do not know yet when it came back." };
    case "cut": return { ...step, tone: "bad", title: "Still down", text: "Not back up by the end of this period." };
    case "maintenance": return { ...step, tone: "none", title: "Maintenance began", text: "From here on it does not count as down time." };
    case "blocked": return { ...step, tone: "none", title: "Blocked our checks", text: "From here on we cannot say if it was up." };
    case "unmeasured": return { ...step, tone: "none", title: "No more data", text: "We did not measure it from here on, so we cannot say when it came back." };
    default: return { ...step, tone: "ok", title: "Back up", text: `${heartbeat ? "The pings came in again" : "First good check again"}, ${length.replace(/^under/, "in under")}${length.startsWith("under") ? "" : " later"}.` };
  }
}

/** One outage, ready to draw and to play. */
export function replayTimeline(outage: Outage, check: Website | undefined, report: AccountReport): ReplayTimeline {
  const edges = edgesOf(outage, check, report);
  const view = viewOf([outage], Math.max(edges.startGapMs, edges.endGapMs));
  const heartbeat = check?.type === "heartbeat";
  const interval = check?.checkFrequency ? formatIntervalLabel(Math.round(check.checkFrequency * 60)).replace(/^1 /, "") : null;
  return {
    ...view,
    ...(edges.start === "seen" ? { before: { title: "Up", text: "No outage was confirmed up to here." } } : {}),
    steps: [startStep(outage, edges, heartbeat), endStep(outage, edges, heartbeat, report)],
    lanes: [{
      key: "checks", label: heartbeat ? "Its pings" : "Our checks",
      detail: interval ? `${heartbeat ? "Expected every" : "Every"} ${interval}` : "",
      segments: segmentsOf(outage, edges, view, report),
    }],
    hasGap: isVisible(Math.max(edges.startGapMs, edges.endGapMs), view),
    showDate: !sameDay(outage.startMs, outage.endMs, report.timeZone),
    showSeconds: lengthOf(outage) < 2 * MINUTE,
  };
}

// ----------------------------------------------------------------- several on one axis

export interface JointLane { outage: Outage; name: string; when: string; length: string; segments: Segment[]; solid: View }
export interface JointTimeline extends View { lanes: JointLane[]; band: (View & { label: string }) | null; hasGap: boolean }

/** How a lane says that we did not see it come back. */
const LANE_END: Partial<Record<OutageEnd, (at: string) => string>> = {
  ongoing: (at) => `, still down at ${at}`,
  cut: () => ", still down when this period ends",
  blocked: (at) => ` to ${at}, then blocked`,
  unmeasured: (at) => ` to ${at}, then no data`,
};

const NUMBERS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

/** "Three", "12". */
export function countWord(n: number): string {
  return NUMBERS[n] ?? String(n);
}

/** The name of the monitor an outage belongs to. */
export function nameIn(checks: ReadonlyMap<string, Website>, outage: Outage): string {
  const check = checks.get(outage.checkId);
  return check ? nameOf(check) : "Removed monitor";
}

export function byLength(outages: readonly Outage[]): Outage[] {
  return [...outages].sort((a, b) => lengthOf(b) - lengthOf(a) || a.startMs - b.startMs || a.id.localeCompare(b.id));
}

/** The longest stretch in which the most were down at once. Only counts time we are sure of. */
function bandOf(solid: readonly View[]): JointTimeline["band"] {
  const edges = [...new Set(solid.flatMap((s) => [s.fromMs, s.toMs]))].sort((a, b) => a - b);
  const stretches: (View & { count: number })[] = [];
  for (let i = 1; i < edges.length; i++) {
    const [fromMs, toMs] = [edges[i - 1], edges[i]];
    const count = solid.filter((s) => s.fromMs <= fromMs && s.toMs >= toMs).length;
    const last = stretches[stretches.length - 1];
    if (last?.count === count) last.toMs = toMs;
    else stretches.push({ fromMs, toMs, count });
  }
  const best = stretches.sort((a, b) => b.count - a.count || (b.toMs - b.fromMs) - (a.toMs - a.fromMs))[0];
  if (!best || best.count < 2) return null;
  const all = solid.length;
  const label = best.count < all ? `${best.count} of ${all} down` : all === 2 ? "Both down" : `All ${countWord(all).toLowerCase()} down`;
  return { fromMs: best.fromMs, toMs: best.toMs, label };
}

/** An event with several outages: one lane each, longest first, on one axis. */
export function jointTimeline(event: OutageEvent, checks: ReadonlyMap<string, Website>, report: AccountReport): JointTimeline {
  const tz = report.timeZone;
  const list = byLength(event.outages).map((outage) => ({ outage, edges: edgesOf(outage, checks.get(outage.checkId), report) }));
  const gapMs = Math.max(...list.map(({ edges }) => Math.max(edges.startGapMs, edges.endGapMs)));
  const view = viewOf(event.outages, gapMs);
  const lanes = list.map(({ outage, edges }): JointLane => {
    const at = timeBeside(outage.endMs, outage.startMs, tz);
    const length = lengthOf(outage);
    return {
      outage,
      name: nameIn(checks, outage),
      when: `${formatTimeNear(outage.startMs, tz, length)}${LANE_END[edges.end]?.(at).replace("still down", ourCause(outage.facts) ? "still counted as down" : "still down") ?? ` to ${at}`}`,
      length: isLowerLimit(report, outage) ? atLeast(length) : formatDuration(length),
      segments: segmentsOf(outage, edges, view, report),
      solid: { fromMs: outage.startMs, toMs: outage.endMs - edges.endGapMs },
    };
  });
  return { ...view, lanes, band: bandOf(lanes.map((l) => l.solid)), hasGap: isVisible(gapMs, view) };
}

// ------------------------------------------------------------------------- the motion

const LEAD_MS = 1300;
const HOLD_MS = 1400;

/** `step` is an index into `steps`, or -1 before the first one. */
export interface Frame { atMs: number; step: number; done: boolean }

function keyframes(t: ReplayTimeline): { ms: number; atMs: number; step: number }[] {
  const frames = t.before ? [{ ms: 0, atMs: t.fromMs, step: -1 }] : [];
  let ms = t.before ? LEAD_MS : 0;
  t.steps.forEach((step, i) => {
    if (i > 0) {
      // Short hops are quick, a long wait takes its time.
      const share = (step.atMs - t.steps[i - 1].atMs) / (t.toMs - t.fromMs);
      ms += 400 + Math.min(1, share * 2) * 2200;
    }
    frames.push({ ms, atMs: step.atMs, step: i });
    if (i < t.steps.length - 1) {
      ms += HOLD_MS;
      frames.push({ ms, atMs: step.atMs, step: i });
    }
  });
  return frames;
}

/** Where the replay rests: at the last step. Reduced motion goes straight here. */
export function lastFrame(t: ReplayTimeline): Frame {
  const step = t.steps.length - 1;
  return { atMs: t.steps[step].atMs, step, done: true };
}

/** The replay, `elapsedMs` after it began. */
export function frameAt(t: ReplayTimeline, elapsedMs: number): Frame {
  const frames = keyframes(t);
  const next = frames.findIndex((f) => f.ms > elapsedMs);
  if (next < 0) return lastFrame(t);
  const b = frames[next];
  const a = frames[Math.max(0, next - 1)];
  const part = a === b ? 0 : Math.max(0, (elapsedMs - a.ms) / (b.ms - a.ms));
  const eased = part * part * (3 - 2 * part);
  return { atMs: a.atMs + (b.atMs - a.atMs) * eased, step: a.step, done: false };
}

/** The colour of the clock at a moment: that of the last step behind it. */
export function toneAt(t: ReplayTimeline, ms: number): Tone {
  const passed = t.steps.filter((s) => s.atMs <= ms);
  return passed.length ? passed[passed.length - 1].tone : t.before ? "ok" : "none";
}
