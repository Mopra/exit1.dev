// The five numbers under the headline, and the same numbers per day for the
// chart. Pure. They follow the rules of the rows and the headline: only time
// inside the period, maintenance, blocked time and missing data in neither up
// nor down, and an outage counts in every period it was down in.
//
// For one monitor the page can also have the older answer of the server
// (CheckReport). Only that one knows the average response and the hours of
// today. Without it the numbers come from the report alone.

import type { AccountReport } from "../../api/account-report";
import type { CheckReport } from "../../api/types";
import { formatClientPercent, SLA_EXCLUDED_CHECK_TYPES } from "../sla.ts";
import { formatCount, formatDate, formatDayLong, formatDuration, formatNumber, formatResponseTime, formatTime } from "./format.ts";
import type { MonitorRow, Period, ReportModel } from "./model-types";
import { speedList, type SpeedEntry } from "./speed.ts";
import { bornMs, DAY, MINUTE, outagesOf, overlap, runsIn } from "./spans.ts";
import { atLeast, canCompare, daysBefore, inDaysBefore, inThese, roughly } from "./words.ts";

const HOUR = 60 * MINUTE;

export type MetricsState = "off" | "loading" | "ready" | "failed";

// ------------------------------------------------------------------ counting

export interface Counts {
  incidents: number;
  downMs: number;
  /** Time up or down. */
  measuredMs: number;
  /** The same two for the monitors that have an uptime. Among others a DNS check has none, as in the client reports. */
  uptimeDownMs: number;
  uptimeMeasuredMs: number;
  /** Time that counts neither as up nor as down. */
  maintenanceMs: number;
  blockedMs: number;
  noDataMs: number;
}
export interface Slice { startMs: number; endMs: number }
type Counted = Pick<MonitorRow, "check"> & { startsMs: readonly number[] };

const empty = (): Counts => ({ incidents: 0, downMs: 0, measuredMs: 0, uptimeDownMs: 0, uptimeMeasuredMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0 });
/** A DNS check on its own shows its uptime, as it always did. Among others it would change theirs. */
const hasUptime = (row: Pick<MonitorRow, "check">, alone: boolean): boolean => alone || !SLA_EXCLUDED_CHECK_TYPES.includes(row.check.type ?? "website");

/** All these monitors together in each slice. The slices follow each other. */
export function countIn(report: AccountReport, rows: readonly Counted[], slices: readonly Slice[]): Counts[] {
  const out = slices.map(empty);
  for (const row of rows) {
    const born = bornMs(report, row.check);
    const data = report.checks[row.check.id];
    const down = slices.map(() => 0);
    const measured = slices.map((s) => (data ? Math.max(0, Math.min(s.endMs, report.dataThroughMs) - Math.max(s.startMs, born)) : 0));
    let first = 0;
    for (const [state, a, b] of data?.spans ?? []) {
      const from = Math.max(born, a + report.historyStartMs);
      const to = b + report.historyStartMs;
      while (first < slices.length && slices[first].endMs <= from) first++;
      for (let i = first; i < slices.length && slices[i].startMs < to; i++) {
        const ms = overlap(from, to, slices[i].startMs, slices[i].endMs);
        if (state === "d") down[i] += ms;
        else {
          measured[i] -= ms;
          out[i][state === "m" ? "maintenanceMs" : state === "b" ? "blockedMs" : "noDataMs"] += ms;
        }
      }
    }
    out.forEach((c, i) => {
      c.downMs += down[i];
      c.measuredMs += measured[i];
      if (!hasUptime(row, rows.length === 1)) return;
      c.uptimeDownMs += down[i];
      c.uptimeMeasuredMs += measured[i];
    });
    for (const startMs of row.startsMs) {
      // One that ran in from before counts on the first day, so the days add up to the total.
      const ms = Math.max(startMs, slices[0].startMs);
      const i = slices.findIndex((s) => ms >= s.startMs && ms < s.endMs);
      if (i >= 0) out[i].incidents++;
    }
  }
  return out;
}

const uptimeOf = (c: Counts): number | null => (c.uptimeMeasuredMs > 0 ? (c.uptimeMeasuredMs - c.uptimeDownMs) / c.uptimeMeasuredMs : null);
const mtbiOf = (c: Counts): number | null => (c.incidents && c.measuredMs > 0 ? c.measuredMs / c.incidents : null);

const ownStarts = (row: MonitorRow): Counted => ({ check: row.check, startsMs: row.outages.map((o) => o.startMs) });
const startsBefore = (report: AccountReport, row: MonitorRow, before: Period): Counted =>
  ({ check: row.check, startsMs: outagesOf(report, row.check.id).filter((o) => runsIn(o, before)).map((o) => o.startMs) });

function median(values: readonly number[]): number | null {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
}

// ----------------------------------------------------------------- the five

export interface Kpi {
  key: "uptime" | "incidents" | "downtime" | "mtbi" | "response";
  label: string;
  /** "about" or "at least", said smaller than the number. */
  prefix: string;
  /** "-" when there is no fair number. Then `help` says why. */
  value: string;
  help: string;
  /** Against the days before. Null when that would not be fair. */
  change: { text: string; spoken: string; way: "up" | "down" | "same"; tone: "good" | "bad" | "none" } | null;
}

/** The raw numbers behind them, so a test can hold them against the rest of the page. */
export interface KpiNumbers extends Counts {
  uptime: number | null;
  mtbiMs: number | null;
  responseMs: number | null;
}

export function kpiNumbers(model: ReportModel, report: AccountReport, speeds: readonly SpeedEntry[] = speedList(model, report)): KpiNumbers {
  const { fromMs, toMs } = model.period;
  const [c] = countIn(report, model.rows.map(ownStarts), [{ startMs: fromMs, endMs: toMs }]);
  return { ...c, uptime: uptimeOf(c), mtbiMs: mtbiOf(c), responseMs: median(speeds.map((e) => e.view.typicalMs)) };
}

const split = (text: string): Pick<Kpi, "prefix" | "value"> => {
  const [, prefix = "", value] = /^(about |at least )?(.*)$/.exec(text)!;
  return { prefix: prefix.trim(), value };
};
const none = (help: string): Pick<Kpi, "prefix" | "value" | "help" | "change"> => ({ prefix: "", value: "-", help, change: null });

type Change = NonNullable<Kpi["change"]>;

const same = (n: number, exactly = false): Change => {
  const text = exactly ? "Same as" : "About the same as";
  return { text: `${text} before`, spoken: `${text} ${daysBefore(n)}`, way: "same", tone: "none" };
};

/** `higher`: what it means when the number went up. */
function changed(now: number, before: number, say: (value: number) => string, n: number, higher: "good" | "bad"): Change {
  const was = say(before);
  if (say(now) === was) return same(n, now === before);
  const way = now > before ? "up" : "down";
  return { text: `from ${was}`, spoken: `${way} from ${was} ${inDaysBefore(n)}`, way, tone: (way === "up") === (higher === "good") ? "good" : "bad" };
}

/** A ping answers in less than 1 ms at times. "0 ms" would read as no answer. */
const averageText = (ms: number): string => (ms < 1 ? "under 1 ms" : formatResponseTime(ms));

const AVERAGE = "Average of the successful checks";
function averageResponse({ response: { avgMs, skippedDays } }: CheckReport, heartbeat: boolean): Kpi {
  const base = { key: "response", label: "Avg response" } as const;
  const without = skippedDays ? `, without ${formatCount(skippedDays, "day")} that had failures` : "";
  if (avgMs === null || avgMs <= 0) return { ...base, ...none(heartbeat ? "A heartbeat has no response time." : `No response times${without}.`) };
  return { ...base, prefix: "", value: averageText(avgMs), help: `${AVERAGE}${without}.`, change: null };
}

/** One monitor over the last hour or day, from the older answer alone. */
export function liveKpis(live: CheckReport, heartbeat = false): Kpi[] {
  const { totals, outages, mtbiMs } = live;
  const measured = live.uptimePercentage !== null;
  const missing = live.dataStartMs === null ? "We have no data for this time." : "We measured nothing in this time.";
  const ongoing = outages.some((o) => o.ongoing);
  const say = (value: string, help: string, prefix = ""): Pick<Kpi, "prefix" | "value" | "help" | "change"> => (measured ? { prefix, value, help, change: null } : none(missing));
  return [
    { key: "uptime", label: "Uptime", ...say(formatClientPercent((live.uptimePercentage ?? 0) / 100), "Time up, out of the time measured.") },
    { key: "incidents", label: "Incidents", ...say(formatNumber(outages.length), "Times it was down in this time.") },
    { key: "downtime", label: "Total downtime", ...(measured ? { ...split(totals.downMs ? roughly(totals.downMs, ongoing) : "0 min"), help: "Sum of all down time.", change: null } : none(missing)) },
    { key: "mtbi", label: "MTBI", ...(!measured ? none(missing) : mtbiMs === null ? none(NO_MTBI) : { ...split(aboutApart(mtbiMs)), help: SOLO_MTBI, change: null }) },
    averageResponse(live, heartbeat),
  ];
}

/** "Not counted in uptime: 45 min maintenance." Null when there is nothing to add. */
function notCountedText({ maintenanceMs, blockedMs, noDataMs }: Pick<Counts, "maintenanceMs" | "blockedMs" | "noDataMs">): string | null {
  const parts = [[maintenanceMs, "maintenance"], [blockedMs, "blocked by a firewall"], [noDataMs, "without data"]] as const;
  const said = parts.filter(([ms]) => ms >= MINUTE).map(([ms, text]) => `${formatDuration(ms)} ${text}`);
  return said.length ? `Not counted in uptime: ${said.join(", ")}.` : null;
}

/** The line under the numbers of one monitor. */
export function liveNote({ dataStartMs, startMs, limitedBy, totals, timeZone }: CheckReport): string | null {
  if (dataStartMs === null) return null;
  const late = dataStartMs - startMs;
  // `limitedBy`: the server already moved the start up, to when the monitor was added.
  const begins = late >= MINUTE || limitedBy ? `Data starts ${formatDate(dataStartMs, timeZone)}, ${formatTime(dataStartMs, timeZone)}.` : null;
  return [begins, notCountedText({ ...totals, noDataMs: totals.noDataMs - late })].filter(Boolean).join(" ") || null;
}

export function kpiNote(model: ReportModel, report: AccountReport): string | null {
  const now = model.solo ? kpiNumbers(model, report, []) : null;
  return now && now.measuredMs > 0 ? notCountedText(now) : null;
}

/** From 10 days on the hours say nothing. */
const apart = (ms: number): string => (ms < 10 * DAY ? formatDuration(ms) : formatCount(Math.round(ms / DAY), "day"));
const aboutApart = (ms: number): string => `${ms < MINUTE ? "" : "about "}${apart(ms)}`;

const NO_MTBI = "No incident, so there is nothing between them.";
const SOLO_MTBI = "Mean time between incidents: time measured, per incident.";

/** `measured`: the older answer for the same monitor and days. */
export function buildKpis(model: ReportModel, report: AccountReport, speeds: readonly SpeedEntry[] = speedList(model, report), measured: CheckReport | null = null): Kpi[] {
  const { rows, period, previous, solo, noun } = model;
  const now = kpiNumbers(model, report, speeds);
  const { n } = period;
  const before = previous && countIn(report, rows.map((r) => startsBefore(report, r, previous)), [{ startMs: previous.fromMs, endMs: previous.toMs }])[0];
  const notCounted = rows.filter((r) => r.uncounted === "down").length;
  const cut = notCounted > 0 || rows.some((r) => r.downAtLeast);
  const beforeCut = rows.some((r) => r.previousAtLeast);
  const nothing = now.measuredMs <= 0;
  const missing = `We measured nothing ${inThese(n)}.`;
  // One decides for both: uptime and down time are two views of the same time.
  const downFair = !!before && canCompare(now.downMs, before.downMs, cut, beforeCut);
  const downSame = !!before && Math.abs(now.downMs - before.downMs) < 2 * MINUTE;

  const partly = rows.filter((r) => r.status === "unmeasured").length;
  const partlyWords = partly && !nothing ? ` ${solo ? "It" : formatCount(partly, noun)} could only be measured part of the time.` : "";
  const noUptime = rows.filter((r) => !hasUptime(r, solo)).length;

  const uptime = (): Omit<Kpi, "key" | "label"> => {
    if (now.uptime === null) return none(noUptime === rows.length ? "DNS checks together have no uptime." : missing);
    const was = before ? uptimeOf(before) : null;
    return {
      prefix: "", value: formatClientPercent(now.uptime),
      help: `Time up, out of the time measured${solo ? "" : `, all ${noun}s together`}.${partlyWords}${noUptime ? ` Without ${formatCount(noUptime, "DNS check")}.` : ""}`,
      change: !downFair || was === null ? null : downSame ? same(n, now.uptime === was) : changed(now.uptime, was, formatClientPercent, n, "good"),
    };
  };

  const incidents = (): Omit<Kpi, "key" | "label"> => {
    const later = notCounted ? ` ${formatNumber(notCounted)} ${notCounted === 1 ? "is" : "are"} down now and not counted yet.` : "";
    if (nothing) return none(`${missing}${later}`);
    if (!now.incidents && notCounted) return none(`Down now, not counted yet.`);
    return {
      prefix: "", value: formatNumber(now.incidents), help: `Times ${solo ? "it was" : `the ${noun}s were`} down ${inThese(n)}.${later}`,
      change: before && !notCounted ? changed(now.incidents, before.incidents, (x) => (x ? formatNumber(x) : "none"), n, "bad") : null,
    };
  };

  const downtime = (): Omit<Kpi, "key" | "label"> => {
    if (!now.downMs && notCounted) return none("Down now, not counted yet.");
    if (nothing) return none(missing);
    return {
      ...split(now.downMs ? roughly(now.downMs, cut) : "0 min"),
      help: solo ? `Sum of all down time ${inThese(n)}.` : `Down time of all ${noun}s added up.`,
      change: !downFair ? null : downSame ? same(n, now.downMs === before!.downMs)
        : changed(now.downMs, before!.downMs, (ms) => (ms ? (beforeCut ? atLeast(ms) : formatDuration(ms)) : "none"), n, "bad"),
    };
  };

  const mtbi = (): Omit<Kpi, "key" | "label"> => {
    if (nothing) return none(missing);
    if (now.mtbiMs === null) return none(notCounted ? "No incident to count from yet." : NO_MTBI);
    const was = before && mtbiOf(before);
    return {
      ...split(aboutApart(now.mtbiMs)),
      help: solo ? SOLO_MTBI : `Mean time between incidents of one ${noun}: measured time of all ${noun}s added up, per incident.`,
      change: was && !notCounted ? changed(now.mtbiMs, was, apart, n, "good") : null,
    };
  };

  const response = (): Omit<Kpi, "key" | "label"> => {
    if (now.responseMs === null) return none(rows.every((r) => r.check.type === "heartbeat") ? "A heartbeat has no response time." : "No response times for these days yet.");
    const value = formatResponseTime(now.responseMs);
    if (solo) {
      const { change } = speeds[0].view;
      return {
        prefix: "", value, help: "A typical good answer: half were faster.",
        change: change.kind === "unknown" ? null : change.kind === "none" ? same(n) : changed(change.nowMs, change.wasMs, formatResponseTime, n, "bad"),
      };
    }
    const slower = speeds.filter((e) => e.view.change.kind === "slower").length;
    const text = `${formatNumber(slower)} got slower`;
    return {
      prefix: "", value, help: `Typical answer of the middle ${noun}: half of the ${speeds.length === rows.length ? "" : `${formatNumber(speeds.length)} `}${noun}s ${speeds.length === rows.length ? "" : "we timed "}are faster.`,
      change: slower ? { text, spoken: text, way: "up", tone: "bad" } : null,
    };
  };

  return [
    { key: "uptime", label: "Uptime", ...uptime() },
    { key: "incidents", label: "Incidents", ...incidents() },
    { key: "downtime", label: "Total downtime", ...downtime() },
    { key: "mtbi", label: "MTBI", ...mtbi() },
    measured && solo ? averageResponse(measured, rows[0].check.type === "heartbeat") : { key: "response", label: "Typical response", ...response() },
  ];
}

// ------------------------------------------------------------------ over time

/** One place on the time axis. Null is not measured: a gap, never 0. */
export interface TrendPoint extends Slice {
  /** "Thursday 17 December", "17 Dec, 14:00 to 15:00" */
  title: string;
  incidents: number | null;
  downMs: number | null;
  uptime: number | null;
  /** A DNS check was down: that is in the down time, and not in the uptime. */
  dnsDown?: boolean;
  responseMs: number | null;
  /** The slow answer of that day. Only for one monitor. */
  slowMs: number | null;
  /** "now": not over yet. "later": not counted yet. */
  when: "past" | "now" | "later";
}
export interface Trend {
  unit: "day" | "hour";
  points: TrendPoint[];
  hasResponse: boolean;
  /** How many DNS checks the uptime of a group leaves out. */
  dnsLeftOut: number;
  /** What the response line is: an average needs the older answer. */
  response: "average" | "typical";
}

/** The average of the slices whose middle lies in this one. */
function averageIn({ startMs, endMs }: Slice, slices: CheckReport["slices"]): number | null {
  const inside = slices.filter((s) => {
    const middle = (s.startMs + s.endMs) / 2;
    return s.avgResponseMs !== null && s.responseSamples > 0 && middle >= startMs && middle < endMs;
  });
  const samples = inside.reduce((n, s) => n + s.responseSamples, 0);
  return samples ? inside.reduce((ms, s) => ms + s.avgResponseMs! * s.responseSamples, 0) / samples : null;
}

const hourTitle = ({ startMs, endMs }: Slice, timeZone: string): string => `${formatDate(startMs, timeZone)}, ${formatTime(startMs, timeZone)} to ${formatTime(endMs, timeZone)}`;

/** One monitor over the last hour or day, hour by hour. */
export function liveTrend(live: CheckReport): Trend {
  const points = live.slices.map((s): TrendPoint => {
    const measuredMs = s.upMs + s.downMs;
    const known = measuredMs > 0;
    return {
      startMs: s.startMs, endMs: s.endMs, title: hourTitle(s, live.timeZone), when: "past",
      incidents: known ? s.outages : null, downMs: known ? s.downMs : null, uptime: known ? s.upMs / measuredMs : null,
      responseMs: s.responseSamples > 0 ? s.avgResponseMs : null, slowMs: null,
    };
  });
  return { unit: "hour", points, hasResponse: points.some((p) => p.responseMs !== null), dnsLeftOut: 0, response: "average" };
}

/** One point a day, and a single day hour by hour. There is a typical response per day only, so the hours have just the average. */
export function buildTrend(model: ReportModel, report: AccountReport, speeds: readonly SpeedEntry[] = speedList(model, report), measured: CheckReport | null = null): Trend {
  const average = measured && model.solo ? measured.slices : null;
  const { period, rows, solo } = model;
  const hourly = period.n === 1;
  const slices: Slice[] = [];
  if (hourly) {
    const end = report.dayStartsMs[period.to];
    for (let ms = report.dayStartsMs[period.from]; ms < end; ms += HOUR) slices.push({ startMs: ms, endMs: Math.min(ms + HOUR, end) });
  } else {
    for (let i = period.from; i < period.to; i++) slices.push({ startMs: report.dayStartsMs[i], endMs: report.dayStartsMs[i + 1] });
  }
  // A day on which most of them are missing would show the others, not a change.
  const typicalOn = (place: number): number | null => {
    const values = speeds.flatMap((e) => e.view.days[place]?.typicalMs ?? []);
    return values.length * 2 > speeds.length ? median(values) : null;
  };
  const points = countIn(report, rows.map(ownStarts), slices).map((c, i): TrendPoint => {
    const { startMs, endMs } = slices[i];
    const measured = c.measuredMs > 0;
    return {
      startMs, endMs, when: startMs >= report.dataThroughMs ? "later" : endMs > report.dataThroughMs ? "now" : "past",
      title: hourly ? hourTitle(slices[i], report.timeZone) : formatDayLong(report.days[period.from + i]),
      incidents: measured ? c.incidents : null, downMs: measured ? c.downMs : null, uptime: uptimeOf(c), dnsDown: c.downMs > c.uptimeDownMs,
      responseMs: average ? averageIn(slices[i], average) : hourly ? null : typicalOn(i), slowMs: average || hourly || !solo ? null : speeds[0]?.view.days[i]?.slowMs ?? null,
    };
  });
  const dnsLeftOut = rows.filter((r) => !hasUptime(r, rows.length === 1)).length;
  return { unit: hourly ? "hour" : "day", points, hasResponse: points.some((p) => p.responseMs !== null), dnsLeftOut, response: average ? "average" : "typical" };
}

/** "1 incident, down 42 min, 97.08% up, typical answer 480 ms". For the tooltip and a screen reader. */
export function trendWords(p: TrendPoint, response: Trend["response"] = "typical"): string[] {
  const out: string[] = [];
  if (p.incidents === null || p.downMs === null) out.push(p.when === "later" ? "Not counted yet" : "Not measured");
  else {
    const carried = p.incidents === 0 && p.downMs > 0;
    out.push(carried ? "no new incident, still down from before" : `${formatCount(p.incidents, "incident")}${p.when === "now" ? " so far" : ""}`, p.downMs ? `down ${formatDuration(p.downMs)}` : "no down time");
    if (p.uptime !== null) out.push(`${formatClientPercent(p.uptime)} up${p.dnsDown ? " without DNS checks" : ""}`);
  }
  if (p.responseMs !== null) out.push(`${response === "average" ? `average answer ${averageText(p.responseMs)}` : `typical answer ${formatResponseTime(p.responseMs)}`}${p.slowMs === null ? "" : `, slow ${formatResponseTime(p.slowMs)}`}`);
  return out;
}
