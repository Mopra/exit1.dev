import { useMemo, type CSSProperties } from "react";
import type { AccountReport } from "@/api/account-report";
import type { MonitorRow, Period } from "@/lib/reports/model-types";
import { countedShare, flows, ribbonSummary, runsInFromBefore, THIN_BOX_HEIGHT, thinPaths } from "@/lib/reports-ribbon";
import { DayCursor, DayGroup } from "./DayGroup";

interface ThinRibbonProps {
  row: MonitorRow;
  period: Period;
  report: AccountReport;
  onOpenDay: (checkId: string, index: number) => void;
}

/** A quiet monitor: the same days as one small drawing, so a thousand of them stay light. */
export function ThinRibbon({ row, period, report, onOpenDay }: ThinRibbonProps) {
  const { cells } = row;
  const last = cells[cells.length - 1];
  const share = countedShare(report, period.to - 1);
  const paths = useMemo(() => thinPaths(cells, share), [cells, share]);
  const className = [
    "rp-thin",
    flows(cells[0]) && !runsInFromBefore(row, period, report) && "is-first",
    flows(last) && "is-last",
    last.partial && "is-today",
  ].filter(Boolean).join(" ");
  return (
    <DayGroup
      cells={cells}
      label={ribbonSummary(row, report)}
      className={className}
      style={{ "--days": cells.length, "--share": share } as CSSProperties}
      drawn
      onOpen={(index) => onOpenDay(row.check.id, index)}
    >
      <svg viewBox={`0 0 ${cells.length} ${THIN_BOX_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        {paths.map((p) => <path key={p.state} className={`is-${p.state}`} d={p.d} />)}
      </svg>
      <DayCursor cells={cells} />
    </DayGroup>
  );
}
