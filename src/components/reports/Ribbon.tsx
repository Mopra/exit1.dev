import type { CSSProperties } from "react";
import type { AccountReport } from "@/api/account-report";
import type { MonitorRow, Period } from "@/lib/reports/model-types";
import { countedShare, daysPerLine, ribbonSummary, runLabel, runsInFromBefore } from "@/lib/reports-ribbon";
import { Day, DayGroup } from "./DayGroup";

interface RibbonProps {
  row: MonitorRow;
  period: Period;
  report: AccountReport;
  onOpenDay: (checkId: string, index: number) => void;
}

/** One monitor, one cell per day. Clean days join, an outage breaks the run. */
export function Ribbon({ row, period, report, onOpenDay }: RibbonProps) {
  const { cells } = row;
  const perLine = daysPerLine(cells.length);
  const runsIn = runsInFromBefore(row, period, report);
  const wide = runLabel(row.best, period.from, cells.length, cells.length);
  const narrow = runLabel(row.best, period.from, cells.length, perLine);
  const share = countedShare(report, period.to - 1);
  return (
    <DayGroup
      cells={cells}
      label={ribbonSummary(row, report)}
      className="rp-ribbon"
      style={{ "--days": cells.length, "--per-line": perLine } as CSSProperties}
      onOpen={(index) => onOpenDay(row.check.id, index)}
    >
      {cells.map((cell, i) => (
        <Day key={cell.index} cell={cell} place={i} previous={cells[i - 1]} next={cells[i + 1]} runsIn={runsIn} share={share} />
      ))}
      {wide && <span className="rp-run rp-wide" aria-hidden="true" style={{ gridArea: `1 / ${wide.start} / 2 / ${wide.end}` }}>{row.best.days} days</span>}
      {narrow && <span className="rp-run rp-narrow" aria-hidden="true" style={{ gridArea: `${narrow.line} / ${narrow.start} / ${narrow.line + 1} / ${narrow.end}` }}>{row.best.days} days</span>}
    </DayGroup>
  );
}
