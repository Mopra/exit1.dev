// "Data starts 12 Dec", when the monitors are younger than the range asked for. Pure.

import type { AccountReport } from "../api/account-report";
import type { PeriodChoice, ReportModel } from "./reports/model-types";
import { dayKeyAt, formatDay } from "./reports/format.ts";
import { bornMs } from "./reports/spans.ts";
import { addDays } from "./report-url.ts";

/** First moment in the period with data. The end of the period when there is none. */
function dataStart({ period }: ReportModel, report: AccountReport, { check }: ReportModel["rows"][number]): number {
  const data = report.checks[check.id];
  if (!data) return period.toMs;
  const start = Math.max(period.fromMs, bornMs(report, check));
  const at = start - report.historyStartMs;
  const hole = data.spans.find(([state, from, to]) => state === "n" && from <= at && to > at);
  return Math.min(period.toMs, hole ? hole[2] + report.historyStartMs : start);
}

/** Null when the data reaches back to the first day asked for, or there is none at all. */
export function dataStartsText(model: ReportModel, report: AccountReport, asked: PeriodChoice): string | null {
  const { period, rows } = model;
  if (!period.n || !rows.length) return null;
  const startMs = Math.min(...rows.map((r) => dataStart(model, report, r)));
  const firstDay = "from" in asked ? asked.from : addDays(report.days[period.to - 1], 1 - asked.days);
  const startDay = dayKeyAt(startMs, report.timeZone);
  if (startMs >= period.toMs || startDay <= firstDay) return null;
  const year = startDay.slice(0, 4);
  return `Data starts ${formatDay(startDay)}${year === dayKeyAt(report.dataThroughMs, report.timeZone).slice(0, 4) ? "" : ` ${year}`}.`;
}
