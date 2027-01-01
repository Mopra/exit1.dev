// The one model every card on the Reports page reads. Pure: give it the report,
// the monitors, the filter and the clock.

import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import { folderHasPrefix } from "../folder-utils.ts";
import { SLA_EXCLUDED_CHECK_TYPES } from "../sla.ts";
import { attentionReasons, foldShared, isDownNow, sortRows, splitRows, type BlockedSpan, type RowExtras } from "./attention.ts";
import { commonCause } from "./cause-words.ts";
import { expiringOf, mergeShared, type Expiring } from "./coming-up.ts";
import { dayCells, isMeasured } from "./days.ts";
import { groupOutages, isCalm, toEvents } from "./events.ts";
import { heldIn, heldItem } from "./held.ts";
import type { BuildReportModelInput, DayCell, MonitorRow, Outage, Period, ReportModel, Scope } from "./model-types";
import { choosePeriod, isComparable, periodBefore } from "./period.ts";
import { speedOf } from "./speed.ts";
import { bornMs, DAY, isCutShort, outagesOf, ranInUntil, startedIn, timeIn, totalMs, uptimeIn } from "./spans.ts";
import { bestStreak, currentStreak } from "./streak.ts";
import { buildVerdict, type VerdictRow } from "./verdict.ts";
import { worthKnowing } from "./worth-knowing.ts";

/** One monitor in the filter, before the period decides what of it counts. */
interface Loaded { check: Website; bornMs: number; outages: Outage[] }
interface BuiltRow extends VerdictRow { extras: RowExtras }

interface RowContext {
  report: AccountReport;
  period: Period;
  previous: Period | null;
  live: boolean;
  nowMs: number;
  /** Ids of outages in a joint event. */
  joint: ReadonlySet<string>;
  expiring: ReadonlyMap<string, Expiring[]>;
}

/** A folder holds its subfolders too. */
function inScope(check: Website, scope: Scope): boolean {
  return scope.kind === "all" || (scope.kind === "check" ? check.id === scope.id : folderHasPrefix(check.folder, scope.path));
}

/** R2: the cause in words, and whether it got slower. Empty without R2 data. */
function extrasOf(report: AccountReport, checkId: string, period: Period, own: readonly Outage[]): RowExtras {
  if (report.factsThroughMs === undefined) return {};
  const change = speedOf(report, checkId, period)?.change;
  return { cause: commonCause(own), ...(change?.kind === "slower" ? { slower: change } : {}) };
}

/** The blocked span that holds the end of the period. */
function blockedAtEnd(report: AccountReport, check: Website, toMs: number): BlockedSpan | null {
  const at = toMs - report.historyStartMs;
  const span = report.checks[check.id]?.spans.find(([state, from, to]) => state === "b" && from < at && to >= at);
  if (!span) return null;
  const endMs = span[2] + report.historyStartMs;
  return {
    startMs: span[1] + report.historyStartMs, endMs, beforeHistory: span[1] === 0,
    cut: isCutShort(report, endMs),
    still: endMs === report.dataThroughMs && !check.disabled && check.status !== "online",
  };
}

/** Down time between the start of the days before and the start of the period that no counted outage of those days explains. */
function hasUncounted(report: AccountReport, checkId: string, previous: Period, untilMs: number): boolean {
  return (report.checks[checkId]?.spans ?? []).some(([state, from, to]) => {
    const startMs = from + report.historyStartMs;
    return state === "d" && to + report.historyStartMs > previous.fromMs && startMs < untilMs && !(from > 0 && startedIn({ startMs }, previous));
  });
}

function statusOf(cells: readonly DayCell[], downNow: boolean, ageMs: number, livedMs: number, goneMs: number): MonitorRow["status"] {
  if (downNow || cells.some((c) => c.state === "x")) return "down";
  if (ageMs < DAY) return "new";
  return goneMs * 10 > livedMs ? "unmeasured" : "clean";
}

function buildRow({ check, bornMs: born, outages: loaded }: Loaded, c: RowContext): BuiltRow {
  const { report, period, previous, live } = c;
  const loadedCells = dayCells(report, check.id, born);
  const cells = loadedCells.slice(period.from, period.to);
  const outages = loaded.filter((o) => startedIn(o, period));
  const sinceMs = Math.max(period.fromMs, born);
  const livedMs = Math.max(0, period.toMs - sinceMs);
  const blockedMs = timeIn(report, check.id, ["b"], sinceMs, period.toMs);
  const noDataMs = timeIn(report, check.id, ["n"], sinceMs, period.toMs);
  const downNow = live && isDownNow(check);
  const blocked = blockedAtEnd(report, check, period.toMs);
  const own = outages.filter((o) => !c.joint.has(o.id));
  const extras = extrasOf(report, check.id, period, own);
  const older = born < report.historyStartMs;
  const row: MonitorRow = {
    check, cells, outages, downMs: totalMs(outages),
    previousDownMs: previous && totalMs(loaded.filter((o) => startedIn(o, previous))),
    status: statusOf(cells, downNow, period.toMs - born, livedMs, blockedMs + noDataMs),
    measuredDays: cells.filter(isMeasured).length,
    uptime: SLA_EXCLUDED_CHECK_TYPES.includes(check.type ?? "website") ? null : uptimeIn(report, check.id, sinceMs, period.toMs),
    best: bestStreak(cells, older),
    current: currentStreak(loadedCells, older, downNow),
    attention: attentionReasons({
      n: period.n, timeZone: report.timeZone, nowMs: c.nowMs, blocked, extras,
      downNow: downNow ? { sinceMs: check.lastStatusChange ?? outages.find((o) => o.ongoing)?.startMs } : null,
      expiring: (c.expiring.get(check.id) ?? []).map((e) => e.item),
      own, ownCut: own.some((o) => isCutShort(report, o.endMs)),
    }),
  };
  return {
    row, extras, cut: outages.some((o) => isCutShort(report, o.endMs)), bornMs: born, downNow, paused: !!check.disabled, blocksNow: !!blocked?.still,
    livedMs, blockedMs, noDataMs, ranInUntilMs: ranInUntil(report, check.id, period.fromMs),
    downBeforeUncounted: !!previous && hasUncounted(report, check.id, previous, period.fromMs),
  };
}

/** The period before, or null when comparing with it would be unfair. */
function comparablePeriod(report: AccountReport, period: Period, monitors: readonly Loaded[]): Period | null {
  const before = periodBefore(report, period);
  if (!before) return null;
  const fair = isComparable(before, monitors.map((m) => {
    const since = (p: Period): number => Math.max(p.fromMs, m.bornMs);
    const gone = (p: Period): number => timeIn(report, m.check.id, ["b", "n"], since(p), p.toMs);
    return {
      bornMs: m.bornMs, hasOutage: m.outages.some((o) => startedIn(o, period)), beforeGoneMs: gone(before),
      measured: [before, period].some((p) => p.toMs - since(p) > gone(p)),
    };
  }));
  return fair ? before : null;
}

export function buildReportModel({ report, checks, period: choice, scope, nowMs }: BuildReportModelInput): ReportModel {
  const scoped = checks.filter((c) => inScope(c, scope));
  // A domain monitor only knows when the domain expires. It is never up or down.
  const watched = scoped.filter((c) => c.type !== "domain");
  const outagesById = new Map(checks.map((c) => [c.id, outagesOf(report, c.id)]));
  const monitors = watched.map((check): Loaded => ({ check, bornMs: bornMs(report, check), outages: outagesById.get(check.id) ?? [] }));

  const period = choosePeriod(report, choice, monitors.map((m) => m.bornMs));
  const previous = comparablePeriod(report, period, monitors);
  const live = period.toMs === report.dataThroughMs;

  const calm = new Set([...outagesById].filter(([, list]) => isCalm(list, period.toMs)).map(([id]) => id));
  const groups = groupOutages([...outagesById.values()].flat().filter((o) => startedIn(o, period)), (id) => calm.has(id));
  const shown = new Set(watched.map((c) => c.id));
  const events = toEvents(groups, (id) => shown.has(id));
  const joint = new Set(groups.filter((g) => g.length > 1).flat().map((o) => o.id));

  const each = expiringOf(scoped, nowMs, report.timeZone);
  const soon = mergeShared(each);
  const expiring = new Map<string, Expiring[]>();
  for (const e of each) expiring.set(e.item.checkId, [...(expiring.get(e.item.checkId) ?? []), e]);

  const built = new Map(monitors.map((m) => [m.check.id, buildRow(m, { report, period, previous, live, nowMs, joint, expiring })]));
  const { rows, folded } = foldShared({ rows: sortRows([...built.values()].map((b) => b.row)), expiring, nowMs, timeZone: report.timeZone });
  const sorted = rows.map((r) => built.get(r.check.id)!);
  const solo = rows.length === 1;
  const noun = watched.every((c) => (c.type ?? "website") === "website") ? "site" : "monitor";
  return {
    period, previous, solo, noun, rows, ...splitRows(rows, folded), events, comingUp: soon,
    ...buildVerdict({ rows: sorted, noun, period, previous, live, events, timeZone: report.timeZone, domainOnly: scoped.length - watched.length }),
    worthKnowing: worthKnowing({ solo, nowMs, timeZone: report.timeZone, comingUp: soon, rows: sorted, held: heldItem(heldIn(report, watched, period).length) }),
  };
}
