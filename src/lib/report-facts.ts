// R2: titles and rows of the two side panels about speed and held alarms, and how far those facts go. Pure.

import type { AccountReport } from "../api/account-report";
import type { ReportModel } from "./reports/model-types";
import { formatDate, formatDay } from "./reports/format.ts";
import { heldOf, heldTitle } from "./reports/held.ts";
import { DAY, nameOf } from "./reports/spans.ts";
import { NOW_DAYS, speedOf, type SpeedChange } from "./reports/speed.ts";
import { daysBefore } from "./reports/words.ts";

export interface PanelHead { title: string; text: string }
type Changed = Extract<SpeedChange, { kind: "slower" | "faster" }>;

/** Null: nothing to open. */
export function heldHead(model: ReportModel, report: AccountReport): PanelHead | null {
  const { length } = heldOf(model, report);
  const { from, to } = model.period;
  return length ? { title: heldTitle(length), text: `${formatDay(report.days[from])} to ${formatDay(report.days[to - 1])}` } : null;
}

/** Null when it did not change, or is gone from the filter. */
export function slowerHead(checkId: string, model: ReportModel, report: AccountReport): PanelHead | null {
  const row = model.rows.find((r) => r.check.id === checkId);
  const change = row && speedOf(report, checkId, model.period)?.change;
  if (change?.kind !== "slower" && change?.kind !== "faster") return null;
  return { title: `${nameOf(row!.check)} got ${change.kind}`, text: `Around ${formatDate(change.sinceMs, report.timeZone)}` };
}

/**
 * "Speed and causes are counted up to 18 Dec." Only when they stop more than a
 * day before the days on the page do. The nightly job is never further behind
 * than that, unless something is wrong with it.
 */
export function factsNote({ period }: Pick<ReportModel, "period">, report: AccountReport): string | null {
  const through = report.factsThroughMs;
  return through === undefined || period.toMs - through <= DAY ? null : `Speed and causes are counted up to ${formatDate(through - 1, report.timeZone)}.`;
}

const capital = (text: string): string => text[0].toUpperCase() + text.slice(1);

export function changeRows(change: Changed, { period }: ReportModel, report: AccountReport): [when: string, ms: number][] {
  const now = period.n <= NOW_DAYS ? `These ${period.n} days`
    : period.toMs === report.dataThroughMs ? `The last ${NOW_DAYS} days` : `The last ${NOW_DAYS} of these ${period.n} days`;
  return [[capital(daysBefore(period.n)), change.wasMs], [now, change.nowMs]];
}
