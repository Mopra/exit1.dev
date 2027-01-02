// R2: alarms we held back. One region saw a failure, the other got a good
// answer, so nobody got an alert. Never call them false: visitors near the first
// region can really have been cut off. No data is never the same as none: every
// text here is null then, and no text ever says that there were none.

import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import { formatCount, formatNumber } from "./format.ts";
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

/** "214 alarms held back" */
export const heldTitle = (count: number): string => `${formatCount(count, "alarm")} held back`;

/** From here on it is a pattern, not bad luck: 10 on one monitor, and one every third day. */
const manyIn = (days: number): number => Math.max(10, Math.ceil(days / 3));

/**
 * Who had many of them. Null when no monitor has that many. It does not say what
 * that means: the report holds no reason for a held alarm, so it can be a region
 * that did not get through or a site that now and then answers with an error.
 */
export function whoHadMany(held: readonly HeldAlarm[], days: number, solo: boolean): string | null {
  const counts = new Map<string, { name: string; count: number }>();
  for (const { checkId, name } of held) counts.set(checkId, { name, count: (counts.get(checkId)?.count ?? 0) + 1 });
  const many = [...counts.values()].filter((c) => c.count >= manyIn(days));
  if (!many.length || solo) return null;
  if (many.length === 1) return `${many[0].name} had ${many[0].count === held.length ? "all" : formatNumber(many[0].count)} of them.`;
  return `${formatNumber(many.length)} monitors had ${formatNumber(manyIn(days))} or more each.`;
}

/** The line beside the verdict. */
export function heldItem(count: number): ReportModel["worthKnowing"][number] | undefined {
  if (!count) return undefined;
  return {
    icon: "bell-off", tone: "muted", action: { type: "sheet", sheet: { kind: "held" } },
    text: `${heldTitle(count)}. The second region got a good answer, so no alert was sent.`,
  };
}

/** The line under the outages of several monitors. `link` opens the list. */
export function heldLine(held: readonly HeldAlarm[], days: number): { link: string; rest: string } | null {
  if (!held.length) return null;
  const each = held.length === 1 ? "One" : "Each time one";
  const many = whoHadMany(held, days, false);
  return { link: formatCount(held.length, "alarm"), rest: ` held back. ${each} region saw a failure and the second got a good answer, so no alert was sent.${many ? ` ${many}` : ""}` };
}
