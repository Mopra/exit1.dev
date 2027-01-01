// R2: false alarms we held back. One region saw a failure, the other got a good
// answer, so nobody got an alert. No data is never the same as none: every text
// here is null then, and no text ever says "no false alarms".

import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import { formatCount } from "./format.ts";
import type { DayCell, Period, ReportModel } from "./model-types";
import { nameOf, startedIn } from "./spans.ts";

export interface HeldAlarm { checkId: string; name: string; atMs: number }

/**
 * Those that began in the period, newest first. The nightly job files one under
 * the day it ended, so it can have begun before the report does: those drop out.
 */
export function heldIn(report: AccountReport, checks: readonly Website[], period: Pick<Period, "fromMs" | "toMs">): HeldAlarm[] {
  if (report.factsThroughMs === undefined) return [];
  return checks
    .flatMap((check) => [...new Set(report.checks[check.id]?.held ?? [])].map((at): HeldAlarm => ({ checkId: check.id, name: nameOf(check), atMs: report.historyStartMs + at })))
    .filter((h) => h.atMs >= report.historyStartMs && startedIn({ startMs: h.atMs }, period))
    .sort((a, b) => b.atMs - a.atMs || (a.checkId < b.checkId ? -1 : 1));
}

/** The same for everything the page shows. */
export const heldOf = (model: ReportModel, report: AccountReport): HeldAlarm[] => heldIn(report, model.rows.map((r) => r.check), model.period);

/** Those of one monitor on one day, for the day sheet. */
export const heldOnDay = (held: readonly HeldAlarm[], checkId: string, cell: DayCell, report: AccountReport): HeldAlarm[] =>
  held.filter((h) => h.checkId === checkId && startedIn({ startMs: h.atMs }, { fromMs: report.dayStartsMs[cell.index], toMs: report.dayStartsMs[cell.index + 1] }));

/** The line beside the verdict. */
export function heldItem(count: number): ReportModel["worthKnowing"][number] | undefined {
  if (!count) return undefined;
  return {
    icon: "shield-check", tone: "green", action: { type: "sheet", sheet: { kind: "held" } },
    text: `${formatCount(count, "false alarm")} held back. No alert was sent for ${count === 1 ? "it" : "them"}.`,
  };
}

/** The line under the outages. `link` opens the list. */
export function heldLine(count: number): { link: string; rest: string } | null {
  if (!count) return null;
  return count === 1
    ? { link: "1 false alarm", rest: " held back. One region saw a failure, the second got a good answer, so no alert was sent." }
    : { link: formatCount(count, "false alarm"), rest: " held back. Each time one region saw a failure and the second got a good answer, so no alert was sent." };
}
