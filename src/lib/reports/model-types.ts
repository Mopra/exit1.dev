// The model every card on the Reports page reads. Built by model.ts, types only here.

import type { AccountReport, OutageFacts } from "../../api/account-report";
import type { Website } from "../../types";

export interface BuildReportModelInput {
  report: AccountReport;
  checks: Website[];
  period: PeriodChoice;
  scope: Scope;
  nowMs: number;
}

export type Scope = { kind: "all" } | { kind: "folder"; path: string } | { kind: "check"; id: string };
export type PeriodChoice = { days: 7 | 30 | 60 | 90 } | { from: string; to: string };
export interface Period { n: number; from: number; to: number; fromMs: number; toMs: number } // from, to: day indexes, to exclusive
// index is a day index into AccountReport.days, like from, to and fromIndex.
export interface DayCell { index: number; day: string; state: "c"|"m"|"b"|"o"|"x"; downMs: number; fresh: boolean; partial: boolean }
export interface Outage { id: string; checkId: string; startMs: number; endMs: number; ongoing: boolean; facts?: OutageFacts }
export interface OutageEvent { id: string; startMs: number; outages: Outage[]; hidden: number; longestMs: number }
export interface MonitorRow { check: Website; cells: DayCell[];
  /** Those it was down in during the period, oldest first. One can have begun before it, and then its `startMs` is earlier. */
  outages: Outage[];
  /** Down time inside the period: always the sum of the days. */
  downMs: number;
  /** We did not see all of it, so `downMs` is a lower limit. */
  downAtLeast: boolean;
  /** The first of `outages` began before the period. Null inside: we did not see it begin, or did not see it end in the period. */
  carried: { sinceMs: number | null; untilMs: number | null } | null;
  /**
   * After the last count, so nothing of it is in `downMs`. "down": it is down now. "failed": our checks
   * failed and it is fine again. That can have been a block by a firewall, so it is not called an outage.
   */
  uncounted: "down" | "failed" | null;
  /** Down time inside the period before. Null without a comparison. */
  previousDownMs: number | null;
  previousAtLeast: boolean;
  /** We know of no outage at all: not in the period and not now. */
  noOutage: boolean;
  /** The same for the days before. Null without a comparison. */
  noOutageBefore: boolean | null;
  /** "down": an outage in any of those ways. "later": added after the period. */
  status: "clean" | "down" | "unmeasured" | "new" | "later"; measuredDays: number;
  /** Time up divided by time measured inside the period, 0 to 1. Null when nothing was measured, or when this kind of check has no uptime. */
  uptime: number | null;
  best: Streak; current: Streak; attention: AttentionReason[] }
export interface Streak { days: number; fromIndex: number; open: boolean }
export interface AttentionReason { rank: 0|1|2|3|4; text: string; tone: "amber"|"red"|"muted" }
export interface ComingUpItem { checkId: string; name: string; kind: "certificate"|"domain"; expiresMs: number; days: number; urgent: boolean }
export interface VerdictPart { text: string; action?: ReportAction }
export type ReportAction = { type: "goto"; card: "record"|"outages"|"speed"|"soon" } | { type: "event"; id: string }
  | { type: "scope"; scope: Scope } | { type: "sheet"; sheet: SheetKey } | { type: "speed"; checkId: string };
export type SheetKey = { kind: "compare"|"clean"|"held" } | { kind: "day"; checkId: string; index: number } | { kind: "slower"; checkId: string };
export interface ReportModel {
  /** `n` is 0 when nothing of the chosen days is counted. Then there are no cells, and no day to show. */
  period: Period;
  /** Words for the last day when it is not over: "Today, so far", or "1 Jan, so far" when the clock has passed midnight. */
  partDay: string | null;
  /** Monitors left out because they were added after the period. */
  addedLater: number;
  /** Monitors with an expiry date too old to trust. */
  expiryUnknown: number;
  previous: Period | null; solo: boolean; noun: "site"|"monitor"; rows: MonitorRow[];
  attention: MonitorRow[]; middle: MonitorRow[]; quiet: MonitorRow[]; events: OutageEvent[]; comingUp: ComingUpItem[];
  headline: VerdictPart[]; sub: VerdictPart[]; worthKnowing: { icon: string; tone: string; text: string; action: ReportAction }[] }
