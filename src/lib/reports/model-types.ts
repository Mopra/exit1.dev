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
export type PeriodChoice = { days: 7 | 30 | 90 } | { from: string; to: string };
export interface Period { n: number; from: number; to: number; fromMs: number; toMs: number } // from, to: day indexes, to exclusive
// index is a day index into AccountReport.days, like from, to and fromIndex.
export interface DayCell { index: number; day: string; state: "c"|"m"|"b"|"o"|"x"; downMs: number; fresh: boolean; partial: boolean }
export interface Outage { id: string; checkId: string; startMs: number; endMs: number; ongoing: boolean; facts?: OutageFacts }
export interface OutageEvent { id: string; startMs: number; outages: Outage[]; hidden: number; longestMs: number }
export interface MonitorRow { check: Website; cells: DayCell[]; outages: Outage[]; downMs: number; previousDownMs: number | null;
  status: "clean" | "down" | "unmeasured" | "new"; measuredDays: number;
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
export interface ReportModel { period: Period; previous: Period | null; solo: boolean; noun: "site"|"monitor"; rows: MonitorRow[];
  attention: MonitorRow[]; middle: MonitorRow[]; quiet: MonitorRow[]; events: OutageEvent[]; comingUp: ComingUpItem[];
  headline: VerdictPart[]; sub: VerdictPart[]; worthKnowing: { icon: string; tone: string; text: string; action: ReportAction }[] }
