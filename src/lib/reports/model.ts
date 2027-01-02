// The one model every card on the Reports page reads. Pure: give it the report,
// the monitors, the filter and the clock.

import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import { folderHasPrefix } from "../folder-utils.ts";
import { SLA_EXCLUDED_CHECK_TYPES } from "../sla.ts";
import { attentionReasons, foldShared, isDownNow, isFirewallError, sortRows, splitRows, type BlockedSpan, type RowExtras } from "./attention.ts";
import { commonCause, ourCause, ourShare } from "./cause-words.ts";
import { expiringOf, mergeShared, unknownExpiries, type Expiring } from "./coming-up.ts";
import { dayCells, isMeasured } from "./days.ts";
import { groupOutages, isCalm, toEvents } from "./events.ts";
import { dayKeyAt, formatDateTime, formatDay, formatTime } from "./format.ts";
import { heldIn, heldItem } from "./held.ts";
import type { BuildReportModelInput, DayCell, MonitorRow, Outage, Period, ReportModel, Scope } from "./model-types";
import { choosePeriod, isComparable, periodBefore } from "./period.ts";
import { speedOf } from "./speed.ts";
import { bornMs, DAY, downIn, insideOf, isCutShort, isLowerLimit, outagesOf, runsIn, timeIn, uptimeIn } from "./spans.ts";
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
  /** When we last counted, in words. */
  countedTo: string;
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
  return { cause: commonCause(own), ours: !!ourShare(own, (o) => insideOf(report, o, period).ms), ...(change?.kind === "slower" ? { slower: change } : {}) };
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

/**
 * True when our checks failed after the last count, and the monitor is fine again.
 *
 * `lastDowntime` is the time of the last failed check that was written as down
 * (functions/src/checks.ts). One failed check that still waits for confirmation,
 * or that the second region did not see, does not set it. It moves on while an
 * outage lasts, so it says nothing new when the monitor was down at the last
 * count. A block by a firewall sets it too, and the next good check clears the
 * error that told them apart. So this is never called an outage, and a monitor
 * that was blocked before is left out.
 */
function failedSince(report: AccountReport, check: Website): boolean {
  if (!check.lastDowntime || check.lastDowntime <= report.dataThroughMs || isFirewallError(check.lastError)) return false;
  const spans = report.checks[check.id]?.spans ?? [];
  return !spans.some(([state, , to]) => state === "b" || (state === "d" && to + report.historyStartMs >= report.dataThroughMs));
}

function statusOf(down: boolean, ageMs: number, livedMs: number, goneMs: number, live: boolean): MonitorRow["status"] {
  if (down) return "down";
  if (!live && ageMs <= 0) return "later";
  if (ageMs < DAY) return "new";
  return goneMs * 10 > livedMs ? "unmeasured" : "clean";
}

function buildRow({ check, bornMs: born, outages: loaded }: Loaded, c: RowContext): BuiltRow {
  const { report, period, previous, live } = c;
  const loadedCells = dayCells(report, check.id, born);
  const cells = loadedCells.slice(period.from, period.to);
  const outages = loaded.filter((o) => runsIn(o, period));
  const sinceMs = Math.max(period.fromMs, born);
  const livedMs = Math.max(0, period.toMs - sinceMs);
  const blockedMs = timeIn(report, check.id, ["b"], sinceMs, period.toMs);
  const noDataMs = timeIn(report, check.id, ["n"], sinceMs, period.toMs);
  const down = downIn(report, check.id, period, true);
  const before = previous && downIn(report, check.id, previous, false);
  // Later in the day than the cut, so it is in neither of the two sums.
  const betweenMs = previous ? timeIn(report, check.id, ["d"], previous.toMs, period.fromMs) : 0;
  const downNow = live && isDownNow(check);
  const onAtEnd = endsDown(report, check.id, period.toMs);
  // The outage that runs at the end of the period. One that began after the last count is not in the report, so its cause is unknown.
  const endOurs = onAtEnd && !!ourCause(outages.find((o) => o.startMs < period.toMs && o.endMs >= period.toMs)?.facts);
  const nowOurs = downNow && endOurs && (check.lastStatusChange ?? 0) <= report.dataThroughMs;
  const uncounted = downNow ? (onAtEnd ? null : "down") : live && failedSince(report, check) ? "failed" : null;
  const isDown = downNow || down.ms > 0;
  const blocked = blockedAtEnd(report, check, period.toMs);
  const own = outages.filter((o) => !c.joint.has(o.id));
  const ownDown = own.length === outages.length ? down
    : downIn(report, check.id, period, true, (startMs) => c.joint.has(`${check.id}:${startMs}`));
  const extras = extrasOf(report, check.id, period, own);
  const older = born < report.historyStartMs;
  const row: MonitorRow = {
    check, cells, outages, downMs: down.ms, downAtLeast: down.atLeast, carried: down.carried, uncounted,
    previousDownMs: before && before.ms, previousAtLeast: !!before?.atLeast,
    noOutage: !isDown, noOutageBefore: before && before.ms === 0 && betweenMs === 0,
    status: statusOf(isDown, period.toMs - born, livedMs, blockedMs + noDataMs, live),
    measuredDays: cells.filter(isMeasured).length,
    uptime: SLA_EXCLUDED_CHECK_TYPES.includes(check.type ?? "website") ? null : uptimeIn(report, check.id, sinceMs, period.toMs),
    best: bestStreak(cells, older),
    current: currentStreak(loadedCells, older, !live || downNow || uncounted !== null || !!check.disabled || notMeasuredToday(report, loadedCells)),
    attention: attentionReasons({
      n: period.n, timeZone: report.timeZone, nowMs: c.nowMs, blocked, extras,
      downNow: downNow ? { sinceMs: check.lastStatusChange ?? outages.find((o) => o.ongoing)?.startMs, ours: nowOurs } : null,
      expiring: (c.expiring.get(check.id) ?? []).map((e) => e.item),
      own, ownDown, failedAfter: uncounted === "failed" ? c.countedTo : null,
    }),
  };
  return {
    row, extras, bornMs: born, downNow, paused: !!check.disabled, blocksNow: !!blocked?.still, livedMs, blockedMs, noDataMs,
    nowOurs, endOurs, ours: ourShare(outages, (o) => insideOf(report, o, period).ms),
    wholePeriod: livedMs > 0 && down.ms >= livedMs, onAtEnd,
  };
}

/** A part of today is counted, but not for this monitor. We cannot say that a run without an outage goes on. */
function notMeasuredToday(report: AccountReport, cells: readonly DayCell[]): boolean {
  const last = cells[cells.length - 1];
  return !!last && !isMeasured(last) && report.dataThroughMs > report.dayStartsMs[last.index];
}

/** Down at the very end of the period. */
function endsDown(report: AccountReport, checkId: string, toMs: number): boolean {
  const at = toMs - report.historyStartMs;
  return !!report.checks[checkId]?.spans.some(([state, from, to]) => state === "d" && from < at && to >= at);
}

/** The period before, or null when comparing with it would be unfair. */
function comparablePeriod(report: AccountReport, period: Period, monitors: readonly Loaded[]): Period | null {
  const before = periodBefore(report, period);
  if (!before) return null;
  const fair = isComparable(before, period, monitors.map((m) => {
    const look = (p: Period): { goneMs: number; downMs: number } => ({
      goneMs: timeIn(report, m.check.id, ["b", "n"], Math.max(p.fromMs, m.bornMs), p.toMs),
      downMs: timeIn(report, m.check.id, ["d"], p.fromMs, p.toMs),
    });
    return { bornMs: m.bornMs, now: look(period), before: look(before) };
  }));
  return fair ? before : null;
}

/** "14:10", or "30 Dec, 20:10" when the last count was on another day. */
function countedTo(report: AccountReport, nowMs: number): string {
  const { dataThroughMs: ms, timeZone } = report;
  return dayKeyAt(ms, timeZone) === dayKeyAt(nowMs, timeZone) ? formatTime(ms, timeZone) : formatDateTime(ms, timeZone);
}

/** The days end where we last counted. Just after midnight that is yesterday, so the clock decides what is today. */
function partDay(report: AccountReport, period: Period, nowMs: number): string | null {
  if (!period.n || report.dayStartsMs[period.to] <= report.dataThroughMs) return null;
  const day = report.days[period.to - 1];
  return `${day === dayKeyAt(nowMs, report.timeZone) ? "Today" : formatDay(day)}, so far`;
}

export function buildReportModel({ report, checks, period: choice, scope, nowMs }: BuildReportModelInput): ReportModel {
  const scoped = checks.filter((c) => inScope(c, scope));
  // A domain monitor only knows when the domain expires. It is never up or down.
  const watched = scoped.filter((c) => c.type !== "domain");
  const outagesById = new Map(checks.map((c) => [c.id, outagesOf(report, c.id)]));
  const loaded = watched.map((check): Loaded => ({ check, bornMs: bornMs(report, check), outages: outagesById.get(check.id) ?? [] }));

  const period = choosePeriod(report, choice, loaded.map((m) => m.bornMs));
  const live = period.toMs === report.dataThroughMs;
  // One added after these days has nothing to say about them. Unless there is nothing else.
  const inTime = live ? loaded : loaded.filter((m) => m.bornMs < period.toMs);
  const monitors = inTime.length ? inTime : loaded;
  const previous = comparablePeriod(report, period, monitors);
  const counted = countedTo(report, nowMs);

  const calm = new Set([...outagesById].filter(([, list]) => isCalm(list, period.toMs)).map(([id]) => id));
  const groups = groupOutages([...outagesById.values()].flat().filter((o) => runsIn(o, period)), (id) => calm.has(id), (o) => o.startMs > report.historyStartMs);
  const shown = new Set(monitors.map((m) => m.check.id));
  const events = toEvents(groups, (id) => shown.has(id), (o) => insideOf(report, o, period).ms);
  const joint = new Set(groups.filter((g) => g.length > 1).flat().map((o) => o.id));

  const each = expiringOf(scoped, nowMs, report.timeZone);
  const soon = mergeShared(each);
  const expiring = new Map<string, Expiring[]>();
  for (const e of each) expiring.set(e.item.checkId, [...(expiring.get(e.item.checkId) ?? []), e]);

  const built = new Map(monitors.map((m) => [m.check.id, buildRow(m, { report, period, previous, live, nowMs, countedTo: counted, joint, expiring })]));
  const { rows, folded } = foldShared({ rows: sortRows([...built.values()].map((b) => b.row)), expiring, nowMs, timeZone: report.timeZone });
  const sorted = rows.map((r) => built.get(r.check.id)!);
  const solo = rows.length === 1;
  const noun = watched.every((c) => (c.type ?? "website") === "website") ? "site" : "monitor";
  const addedLater = loaded.length - monitors.length;
  return {
    period, partDay: partDay(report, period, nowMs), addedLater, expiryUnknown: unknownExpiries(scoped, nowMs), previous, solo, noun, rows, ...splitRows(rows, folded), events, comingUp: soon,
    ...buildVerdict({ rows: sorted, noun, period, previous, live, events, isLowerLimit: (o) => isLowerLimit(report, o), timeZone: report.timeZone, countedTo: counted, addedLater, domainOnly: scoped.length - watched.length }),
    worthKnowing: worthKnowing({ solo, nowMs, timeZone: report.timeZone, comingUp: soon, rows: sorted, held: heldItem(heldIn(report, monitors.map((m) => m.check), period).length) }),
  };
}
