import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Folder } from "lucide-react";
import type { AccountReport } from "@/api/account-report";
import type { MonitorRow, ReportAction, ReportModel } from "@/lib/reports/model-types";
import { formatCount, formatNumber, joinNames } from "@/lib/reports/format";
import { nameOf } from "@/lib/reports/spans";
import { splitFolderPath } from "@/lib/folder-utils";
import { groupByFolder } from "@/lib/reports-ribbon";
import { chosenUnit, dayViewCells, gridCells, gridStates, hourCells, GRID_UNIT_KEY, type GridUnit } from "@/lib/reports/day-grid";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { DayGrid, UnitSwitch } from "./DayGrid";
import { Legend } from "./Legend";
import { MonthCalendar } from "./MonthCalendar";
import { RibbonAxis, RibbonRow } from "./RibbonRow";
import { ThinRibbon } from "./ThinRibbon";
import "./reports.css";

interface RecordCardProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
  /** The reader can change the plan. False for a member: the plan is the owner's. */
  canUpgrade?: boolean;
}

/** One monitor's days as a grid of small squares. False brings the calendar with numbered days back (MonthCalendar). */
const DAY_GRID = true;
const HOW = "Green runs on until something breaks it. Click a day to see what happened.";
/** Up to this many monitors stand in one list, without folds. */
const PLAIN_LIST = 8;
const MIDDLE_STEP = 20;
const QUIET_STEP = 60;
const TICKS = 60;

/** Day by day: one monitor as a calendar, several as ribbons with the worst first. */
export function RecordCard({ model, report, onAction, canUpgrade = false }: RecordCardProps) {
  // The rows are memoised. A page that makes a new callback per render must not redraw them all.
  const latest = useRef(onAction);
  useEffect(() => { latest.current = onAction; });
  const act = useCallback((action: ReportAction) => latest.current(action), []);
  const openDay = useCallback((checkId: string, index: number) => act({ type: "sheet", sheet: { kind: "day", checkId, index } }), [act]);

  const [open, setOpen] = useState({ middle: false, quiet: false });
  const [middleShown, setMiddleShown] = useState(MIDDLE_STEP);
  const [quietShown, setQuietShown] = useState(QUIET_STEP);

  const { period, rows, attention, middle, quiet, noun } = model;
  // One monitor: the grid shows a long span of the loaded history, in the resolution the reader chose last.
  const [storedUnit, setStoredUnit] = useLocalStorage<GridUnit | null>(GRID_UNIT_KEY, null);
  const unit = chosenUnit(storedUnit, period.n);
  const solo = DAY_GRID && model.solo ? rows[0] : undefined;
  const grid = useMemo(() => {
    if (!solo) return null;
    const cells = dayViewCells(report, solo.check, period);
    if (unit === "day") return { cells, hours: null, states: gridStates(cells, null) };
    const days = gridCells(report, solo.check, period);
    const hours = days.map((c) => hourCells(report, solo.check, c.index));
    return { cells, hours: { cells: days, hours }, states: gridStates(days, hours) };
  }, [solo, report, period, unit]);
  // None of them existed in these days: the line at the top has said so.
  if (rows.every((r) => r.status === "later")) return null;
  if (model.solo) {
    return (
      <Card
        title="Day by day"
        text={HOW}
        legend={grid
          ? <div className="dg-head"><Legend rows={rows} partDay={model.partDay} squares states={grid.states} /><UnitSwitch unit={unit} onUnit={setStoredUnit} /></div>
          : <Legend rows={rows} partDay={model.partDay} calendar />}
      >
        {grid
          ? <DayGrid model={model} report={report} cells={grid.cells} hours={grid.hours} canUpgrade={canUpgrade} onAction={act} onOpenDay={openDay} />
          : <MonthCalendar model={model} report={report} onAction={act} onOpenDay={openDay} />}
      </Card>
    );
  }

  const axis = <RibbonAxis period={period} report={report} />;
  const ribbons = (list: MonitorRow[]) => list.map((row) => (
    <RibbonRow key={row.check.id} row={row} period={period} report={report} onAction={act} onOpenDay={openDay} />
  ));
  if (rows.length <= PLAIN_LIST) {
    return <Card title="Day by day" text={HOW} legend={<Legend rows={rows} partDay={model.partDay} />}>{axis}{ribbons(rows)}</Card>;
  }

  const inView = [...attention, ...(open.middle ? middle.slice(0, middleShown) : []), ...(open.quiet || !attention.length ? quiet : [])];
  const middleWords = `${formatNumber(middle.length)} ${attention.length ? "more " : ""}${noun}${middle.length === 1 ? "" : "s"} ${
    middle.every((r) => r.outages.length) ? "had an outage" : "with something to report"}`;
  return (
    <Card
      title={attention.length ? "Needs a look" : "Day by day"}
      text={attention.length
        ? `${attention.length === 1 ? "This one" : `These ${attention.length}`} of ${formatCount(rows.length, noun)} ${attention.length === 1 ? "stands" : "stand"} out${
          attention.length === 1 ? "" : ", most urgent first"}. Click a day to see what happened.`
        : HOW}
      legend={<Legend rows={inView} partDay={model.partDay} />}
    >
      {attention.length > 0 && <>{axis}{ribbons(attention)}</>}
      {middle.length > 0 && (
        <Fold
          title={middleWords}
          side={<span className="rp-fold-names">{joinNames(middle.slice(0, 3).map((r) => nameOf(r.check)).concat(middle.length > 3 ? [`${formatNumber(middle.length - 3)} more`] : []))}</span>}
          open={open.middle}
          onToggle={() => setOpen((o) => ({ ...o, middle: !o.middle }))}
        >
          {axis}
          {ribbons(middle.slice(0, middleShown))}
          <More left={middle.length - middleShown} step={MIDDLE_STEP} noun={noun} onMore={() => setMiddleShown((n) => n + MIDDLE_STEP)} />
        </Fold>
      )}
      {quiet.length > 0 && (
        <Fold
          title={`${formatCount(quiet.length, noun)} with nothing to report`}
          side={<span className="rp-ticks" aria-hidden="true">{quiet.slice(0, TICKS).map((r) => <i key={r.check.id} className={r.measuredDays ? undefined : "is-o"} />)}</span>}
          open={open.quiet}
          onToggle={() => setOpen((o) => ({ ...o, quiet: !o.quiet }))}
        >
          {groupByFolder(quiet, quietShown).map((group, _i, groups) => (
            <div key={group.folder ?? ""} className="rp-folder">
              {(group.folder || groups.length > 1) && (
                <h4>{group.folder && <Folder aria-hidden="true" />}<span>{group.folder ? splitFolderPath(group.folder).join(" / ") : "No folder"}, {formatNumber(group.total)}</span></h4>
              )}
              <div className="rp-quiet">
                {group.rows.map((row) => (
                  <div key={row.check.id} className="rp-quiet-row">
                    <button type="button" title={nameOf(row.check)} onClick={() => act({ type: "scope", scope: { kind: "check", id: row.check.id } })}>{nameOf(row.check)}</button>
                    <ThinRibbon key={`${period.from}-${period.to}`} row={row} period={period} report={report} onOpenDay={openDay} />
                  </div>
                ))}
              </div>
            </div>
          ))}
          <More left={quiet.length - quietShown} step={QUIET_STEP} noun={noun} onMore={() => setQuietShown((n) => n + QUIET_STEP)} />
        </Fold>
      )}
    </Card>
  );
}

function Card({ title, text, legend, children }: { title: string; text: string; legend: ReactNode; children: ReactNode }) {
  return (
    <section className="rp-card" aria-labelledby="record-title">
      <div className="rp-card-head">
        <div><h3 id="record-title">{title}</h3><p>{text}</p></div>
        {legend}
      </div>
      {children}
    </section>
  );
}

function Fold({ title, side, open, onToggle, children }: { title: string; side: ReactNode; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className="rp-fold">
      <button type="button" className="rp-fold-head" aria-expanded={open} onClick={onToggle}>
        <span className="rp-fold-title">{title}</span>{side}<ChevronDown aria-hidden="true" />
      </button>
      {open && <div className="rp-fold-body">{children}</div>}
    </div>
  );
}

function More({ left, step, noun, onMore }: { left: number; step: number; noun: string; onMore: () => void }) {
  if (left <= 0) return null;
  return (
    <div className="rp-more">
      <button type="button" className="rp-button" onClick={onMore}>Show {formatNumber(Math.min(step, left))} more</button>
      <span>{formatCount(left, noun)} not shown</span>
    </div>
  );
}
