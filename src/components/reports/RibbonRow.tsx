import { Fragment, memo } from "react";
import type { AccountReport } from "@/api/account-report";
import type { MonitorRow, Period, ReportAction } from "@/lib/reports/model-types";
import { formatCount, formatDay } from "@/lib/reports/format";
import { nameOf } from "@/lib/reports/spans";
import { axisTicks, daysPerLine, downTimeWords, uptimeText } from "@/lib/reports-ribbon";
import { Ribbon } from "./Ribbon";

interface RibbonRowProps {
  row: MonitorRow;
  period: Period;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
  onOpenDay: (checkId: string, index: number) => void;
}

export const RibbonRow = memo(function RibbonRow({ row, period, report, onAction, onOpenDay }: RibbonRowProps) {
  const { check, attention, outages } = row;
  const down = downTimeWords(row, report);
  const uptime = uptimeText(row);
  return (
    <div className="rp-row">
      <div className="rp-name">
        <button type="button" title={nameOf(check)} onClick={() => onAction({ type: "scope", scope: { kind: "check", id: check.id } })}>{nameOf(check)}</button>
        <p>
          {attention.length
            ? attention.slice(0, 2).map((reason, i) => (
              <Fragment key={reason.text}>{i > 0 && ". "}<span className={`rp-${reason.tone}`}>{reason.text}</span></Fragment>
            ))
            : outages.length ? formatCount(outages.length, "outage") : <span className="rp-host">{check.url.replace(/^https?:\/\//, "").replace(/\/$/, "")}</span>}
        </p>
      </div>
      <Ribbon key={`${period.from}-${period.to}`} row={row} period={period} report={report} onOpenDay={onOpenDay} />
      <div className="rp-down">
        <span className={down.quiet ? "rp-muted" : undefined}>{down.text}</span>
        {uptime && <small>{uptime} up</small>}
      </div>
    </div>
  );
});

/** Dates above the ribbons. A phone breaks a long period into lines, so there it says how long a line is. */
export function RibbonAxis({ period, report }: { period: Period; report: AccountReport }) {
  const perLine = daysPerLine(period.n);
  const place = (i: number) => ({ left: `${(i / period.n) * 100}%` });
  const day = (i: number): string => report.days[period.from + i];
  return (
    <div className="rp-row rp-axis" aria-hidden="true">
      <span className="rp-wide" />
      <div className="rp-wide">{axisTicks(period.n, 7).map((i) => <span key={i} style={place(i)}>{formatDay(day(i))}</span>)}</div>
      <div className="rp-narrow">
        {perLine < period.n
          ? <span>{perLine} days on each line, oldest first</span>
          : axisTicks(period.n, period.n === 7 ? 7 : 5).map((i) => (
            <span key={i} style={place(i)}>{period.n === 7 ? Number(day(i).slice(8)) : formatDay(day(i))}</span>
          ))}
      </div>
      <span className="rp-wide rp-down">Down time</span>
    </div>
  );
}
