import { Fragment, type CSSProperties } from "react";
import { MAX_REPORT_DAYS } from "@/lib/report-url";
import type { AccountReport } from "@/api/account-report";
import type { DayCell, MonitorRow, Period, ReportAction, ReportModel } from "@/lib/reports/model-types";
import { formatDay, formatDuration, monthName, weekdayShort } from "@/lib/reports/format";
import { DAY } from "@/lib/reports/spans";
import { countedShare, lastOutage, monthBlocks, ribbonSummary, runsInFromBefore, shortDown, streakWords, uptimeText, weekdayLead } from "@/lib/reports-ribbon";
import { Day, DayGroup } from "./DayGroup";
import { HeldFact } from "./HeldAlarms";

interface MonthCalendarProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
  onOpenDay: (checkId: string, index: number) => void;
}

const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** One monitor: whole weeks instead of one line, and how long it has gone without an outage. */
export function MonthCalendar({ model, report, onAction, onOpenDay }: MonthCalendarProps) {
  const row = model.rows[0];
  const { period } = model;
  const { cells, current } = row;
  const blocks = monthBlocks(cells);
  const many = blocks.length > 1;
  const week = cells.length <= 7;
  const share = countedShare(report, period.to - 1);
  const lastOfRun = current.days > 1 ? current.fromIndex + current.days - 1 : -1;
  const runsIn = runsInFromBefore(row, period, report);
  return (
    <div className="rp-solo">
      <DayGroup
        key={`${period.from}-${period.to}`}
        cells={cells}
        label={`Calendar. ${ribbonSummary(row)}`}
        className={many ? "rp-months is-many" : "rp-months"}
        style={{ "--months": blocks.length } as CSSProperties}
        week={7}
        onOpen={(index) => onOpenDay(row.check.id, index)}
      >
        {blocks.map((block) => (
          <div key={block[0].day}>
            {many && <h4>{monthName(block[0].day)}</h4>}
            <div className="rp-month">
              {(week ? block.map((c) => weekdayShort(c.day)) : WEEK).map((w) => <span key={w} className="rp-weekday" aria-hidden="true">{many ? w[0] : w}</span>)}
              {block.map((cell, i) => {
                const place = cell.index - period.from;
                return (
                  <div key={cell.index} className="rp-date" style={i === 0 && !week ? { gridColumnStart: weekdayLead(cell.day) + 1 } : week ? { gridRow: 2 } : undefined}>
                    <Day cell={cell} place={place} previous={cells[place - 1]} next={cells[place + 1]} runsIn={runsIn} share={share}>
                      <DateText cell={cell} withMonth={!many && (i === 0 || cell.day.endsWith("-01"))} />
                      {!many && cell.index === lastOfRun && cell.state === "c" && (
                        <span className="rp-note rp-wide">Day {current.days}{current.open ? "+" : ""}</span>
                      )}
                    </Day>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </DayGroup>
      <div>
        <Streak row={row} period={period} report={report} />
        <Facts model={model} row={row} report={report} onAction={onAction} />
      </div>
    </div>
  );
}

function DateText({ cell, withMonth }: { cell: DayCell; withMonth: boolean }) {
  const [date, month] = formatDay(cell.day).split(" ");
  return (
    <Fragment>
      <span className="rp-num">{date}{withMonth && <span className="rp-wide"> {month}</span>}</span>
      {cell.state === "x" && (
        <span className="rp-note is-strong">
          <span className="rp-wide">{formatDuration(cell.downMs)}</span>
          <span className="rp-narrow">{shortDown(cell.downMs)}</span>
        </span>
      )}
      {cell.state === "b" && <span className="rp-note rp-muted rp-wide">Blocked</span>}
    </Fragment>
  );
}

export function Streak({ row, period, report }: { row: MonitorRow; period: Period; report: AccountReport }) {
  const words = streakWords(row, period, report);
  if (!words) return null;
  return (
    <div className="rp-streak">
      <b>{words.days}</b>
      <span>{words.label}</span>
      <p>{words.text}</p>
    </div>
  );
}

/**
 * The page can only go back from today, as far as its longest period. Two days
 * less, so the link never leads to days that do not hold the outage.
 */
function canShow(startMs: number, row: MonitorRow, report: AccountReport): boolean {
  if (row.outages.some((o) => o.startMs === startMs)) return true;
  return startMs >= report.dataThroughMs - (Math.min(MAX_REPORT_DAYS, report.planDays) - 2) * DAY;
}

export function Facts({ model, row, report, onAction }: { model: ReportModel; row: MonitorRow; report: AccountReport; onAction: (action: ReportAction) => void }) {
  const { period } = model;
  const { startMs, label, text } = lastOutage(row, period, report);
  const uptime = uptimeText(row);
  return (
    <div className="rp-facts">
      {uptime && <div className="rp-uptime"><span>Uptime, {period.n === 1 ? "1 day" : `${period.n} days`}</span><span>{uptime}</span></div>}
      {startMs !== null && canShow(startMs, row, report)
        ? <button type="button" onClick={() => onAction({ type: "event", id: `${row.check.id}:${startMs}` })}><span>{label}</span><span>{text}</span></button>
        : <div><span>{label}</span><span>{text}</span></div>}
      <HeldFact model={model} report={report} onAction={onAction} />
      {row.measuredDays < period.n && <div><span>Days measured</span><span>{row.measuredDays} of {period.n}</span></div>}
    </div>
  );
}
