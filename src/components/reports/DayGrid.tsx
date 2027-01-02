import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Link } from "react-router-dom";
import type { AccountReport } from "@/api/account-report";
import type { DayCell, MonitorRow, Period, ReportAction, ReportModel } from "@/lib/reports/model-types";
import {
  dayFit, daysBefore, downStep, frameDays, gridGaps, hourFit, hourTitle, hourWords, monthMarks, weekPlaces,
  DAY_FIT, HOUR_FIT, type GapReason, type GridUnit, type HourCell,
} from "@/lib/reports/day-grid";
import { formatCount, formatDay } from "@/lib/reports/format";
import { bornMs } from "@/lib/reports/spans";
import { countedShare, ribbonSummary } from "@/lib/reports-ribbon";
import { Day, DayGroup, Tip } from "./DayGroup";
import { Facts, Streak } from "./MonthCalendar";
import { usePlayOnce, type PlayState } from "./usePlayOnce";
import "./daygrid.css";

interface DayGridProps {
  model: ReportModel;
  report: AccountReport;
  /** The days of the day view: half a year, as far as the history is loaded. */
  cells: DayCell[];
  /** The days of the hour view and their hours, when a square is an hour. */
  hours: { cells: DayCell[]; hours: HourCell[][] } | null;
  /** The reader can change the plan: the weeks the plan does not keep link to the plans. */
  canUpgrade: boolean;
  onAction: (action: ReportAction) => void;
  onOpenDay: (checkId: string, index: number) => void;
}

const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const UNITS: { unit: GridUnit; text: string }[] = [{ unit: "day", text: "Days" }, { unit: "hour", text: "Hours" }];
const GAP_WORDS: Record<Exclude<GapReason, null>, string> = { young: "Before this monitor was added", plan: "Not kept on your plan" };

/** What one square stands for. It stands in the head of the card, beside the legend. */
export function UnitSwitch({ unit, onUnit }: { unit: GridUnit; onUnit: (unit: GridUnit) => void }) {
  return (
    <div className="dg-switch" role="group" aria-label="What one square shows">
      {UNITS.map((u) => <button key={u.unit} type="button" aria-pressed={unit === u.unit} onClick={() => onUnit(u.unit)}>{u.text}</button>)}
    </div>
  );
}

/**
 * One monitor as a grid of small squares over a long span, whatever period is
 * chosen above. Days: a square is a day and a column is a week, 26 of them.
 * Hours: a square is an hour and a column is a day. The chosen period stands at
 * full strength with a bracket under it, the days around it are quieter. The
 * run without an outage and the facts are one block beside the grid, or under it.
 */
export function DayGrid({ model, report, cells, hours, canUpgrade, onAction, onOpenDay }: DayGridProps) {
  const row = model.rows[0];
  const { period } = model;
  const [width, setWidth] = useState(0);
  const watch = useRef<ResizeObserver | null>(null);
  // The fill plays once for the card, not again when the resolution changes.
  const [seen, play] = usePlayOnce<HTMLDivElement>(1300);
  const box = useCallback((node: HTMLDivElement | null) => {
    seen(node);
    watch.current?.disconnect();
    if (!node) return;
    watch.current = new ResizeObserver(() => setWidth(node.clientWidth));
    watch.current.observe(node);
  }, [seen]);
  const open = useCallback((index: number) => onOpenDay(row.check.id, index), [onOpenDay, row.check.id]);
  const fit = hours ? hourFit(hours.cells.length, width) : dayFit(width);
  // The newest days that fit. In weeks the chosen days always stay, and the squares shrink for them.
  const shown = useMemo(() => {
    if (hours) return Math.max(0, hours.cells.length - fit.columns);
    const last = cells[cells.length - 1];
    const cut = Math.max(0, cells.length - (last ? frameDays(last.day, fit.columns) : 0));
    const first = period.n > 0 ? cells.findIndex((c) => c.index >= period.from) : -1;
    return first >= 0 && first < cut ? first : cut;
  }, [hours, cells, fit.columns, period]);
  const all = hours ? hours.cells : cells;
  // The same lists while nothing changes: a new list per draw would draw every square again.
  const shownCells = useMemo(() => all.slice(shown), [all, shown]);
  const shownHours = useMemo(() => hours?.hours.slice(shown) ?? null, [hours, shown]);
  const stamp = `${all[shown]?.index}-${all.length}-${report.dataThroughMs}`;
  const hidden = hours ? shown : Math.ceil(shown / 7);
  return (
    <div ref={box} className="dg-solo" data-beside={fit.beside}>
      <div className="dg-main">
        {hidden > 0 && (
          <p className="dg-note">
            {hours ? `The last ${all.length - shown} of ${formatCount(all.length, "day")}.` : `The last ${fit.columns} of ${formatCount(fit.columns + hidden, "week")}.`} A wider screen shows them all.
          </p>
        )}
        {shownHours
          ? <HourColumns key={`h${stamp}`} row={row} period={period} report={report} cells={shownCells} hours={shownHours} square={fit.square} play={play} onOpen={open} />
          : <WeekColumns key={`d${stamp}`} row={row} period={period} report={report} cells={shownCells} columns={fit.columns} square={fit.square} canUpgrade={canUpgrade} play={play} onOpen={open} />}
      </div>
      <div className="dg-sum">
        <div className="dg-streak"><Streak row={row} period={period} report={report} /></div>
        <div className="dg-facts"><Facts model={model} row={row} report={report} onAction={onAction} /></div>
      </div>
    </div>
  );
}

interface PartProps {
  row: MonitorRow;
  period: Period;
  report: AccountReport;
  cells: DayCell[];
  /** Side of a square in px. */
  square: number;
  play: PlayState;
  onOpen: (index: number) => void;
}

/** The chosen days among those shown: the first and last place, or null when they are all of them or none. */
function chosenPlaces(cells: readonly DayCell[], period: Period): { first: number; last: number } | null {
  const first = cells.findIndex((c) => c.index >= period.from && c.index < period.to);
  if (first < 0) return null;
  let last = first;
  while (last + 1 < cells.length && cells[last + 1].index < period.to) last++;
  return first === 0 && last === cells.length - 1 ? null : { first, last };
}

const groupLabel = (row: MonitorRow, cells: readonly DayCell[], period: Period, unit: string): string =>
  `Calendar of ${formatCount(cells.length, "day")}, ${unit}. The chosen ${formatCount(period.n, "day")}: ${ribbonSummary(row)}`;

/** The runs of one reason among the empty days, as places in the frame. */
function gapRuns(gaps: readonly GapReason[]): { reason: Exclude<GapReason, null>; first: number; last: number }[] {
  const runs: { reason: Exclude<GapReason, null>; first: number; last: number }[] = [];
  gaps.forEach((reason, i) => {
    if (!reason) return;
    const run = runs[runs.length - 1];
    if (run && run.reason === reason && run.last === i - 1) run.last = i;
    else runs.push({ reason, first: i, last: i });
  });
  return runs;
}

/**
 * A square per day, a column per week. Always the full frame of weeks: where
 * the plan keeps nothing or the monitor did not exist, the squares are faint
 * outlines that cannot be clicked, with the reason under them.
 */
function WeekColumns({ row, period, report, cells, columns: wanted, square, canUpgrade, play, onOpen }: PartProps & { columns: number; canUpgrade: boolean }) {
  const last = cells[cells.length - 1];
  // Only a grid that ends with the newest day is filled up to its frame.
  const gaps = useMemo(() => {
    if (!last || last.index !== report.days.length - 1) return [];
    return gridGaps(report, cells[0].index, cells.length, bornMs(report, row.check), frameDays(last.day, wanted));
  }, [cells, last, report, row.check, wanted]);
  const days = useMemo(() => (cells.length ? [...daysBefore(cells[0].day, gaps.length), ...cells.map((c) => c.day)] : []), [cells, gaps.length]);
  const { weeks, places } = useMemo(() => weekPlaces(days), [days]);
  const marks = useMemo(() => monthMarks(days, places), [days, places]);
  const share = last ? countedShare(report, last.index) : 1;
  const taken = new Set(places.map((p) => `${p.column}:${p.row}`));
  const chosen = chosenPlaces(cells, period);
  const placeOf = (i: number) => places[gaps.length + i];
  // More weeks than the frame, when the chosen days lie before it: the squares shrink to the same width.
  const side = weeks > wanted ? Math.max(4, Math.floor(((square + DAY_FIT.gap) * wanted) / weeks) - DAY_FIT.gap) : square;
  return (
    <div data-play={play} className="dg" style={{ "--columns": weeks, "--sq": `${side}px`, "--gap": `${DAY_FIT.gap}px`, "--label": `${DAY_FIT.label - DAY_FIT.gap}px` } as CSSProperties}>
      <DayGroup
        cells={cells}
        label={groupLabel(row, cells, period, "a square per day")}
        className="dg-days"
        week={7}
        columns
        onOpen={onOpen}
      >
        {marks.map((m) => <span key={m.day} className="dg-top" style={{ gridColumn: m.column + 2 }} aria-hidden="true">{formatDay(m.day).split(" ")[1]}</span>)}
        {[0, 2, 4].map((r) => <span key={r} className="dg-side" style={{ gridRow: r + 2 }} aria-hidden="true">{WEEK[r]}</span>)}
        {/* The days of the last week that have not come. */}
        {Array.from({ length: weeks * 7 }, (_, i) => ({ column: Math.floor(i / 7), row: i % 7 }))
          .filter((p) => !taken.has(`${p.column}:${p.row}`))
          .map((p) => <i key={`${p.column}:${p.row}`} className="dg-void" style={{ gridColumn: p.column + 2, gridRow: p.row + 2 }} aria-hidden="true" />)}
        {gaps.map((_, i) => (
          <i key={days[i]} className="dg-gap" style={{ gridColumn: places[i].column + 2, gridRow: places[i].row + 2, "--at": places[i].column / weeks } as CSSProperties} aria-hidden="true" />
        ))}
        {cells.map((cell, i) => (
          <div
            key={cell.index}
            className={chosen && (i < chosen.first || i > chosen.last) ? "dg-sq is-out" : "dg-sq"}
            style={{ gridColumn: placeOf(i).column + 2, gridRow: placeOf(i).row + 2, "--at": placeOf(i).column / weeks } as CSSProperties}
          >
            <Day cell={cell} place={i} previous={undefined} next={undefined} share={share} />
          </div>
        ))}
        {gapRuns(gaps).map((run) => (
          <span key={run.reason} className="dg-why" style={{ gridColumn: `${places[run.first].column + 2} / ${places[run.last].column + 3}`, gridRow: 9 }}>
            {run.reason === "plan" && canUpgrade ? <Link to="/billing">{GAP_WORDS.plan}</Link> : GAP_WORDS[run.reason]}
          </span>
        ))}
        {chosen && (
          <i className="dg-mark" style={{ gridColumn: `${placeOf(chosen.first).column + 2} / ${placeOf(chosen.last).column + 3}`, gridRow: 9 }} aria-hidden="true">
            <span>{formatCount(period.n, "day")}</span>
          </i>
        )}
      </DayGroup>
    </div>
  );
}

type Place = [day: number, hour: number];
const keyOf = (day: number, hour: number): string => `${day}:${hour}`;

/**
 * A column per day, a square per hour, in the time zone of the report. About
 * 2,000 squares: they are drawn once and never again. The one that takes the
 * Tab key, the tooltip and the names for a screen reader are set on the square
 * that needs them, so a move of the pointer or the focus redraws nothing.
 */
function HourColumns({ row, period, report, cells, hours, square, play, onOpen }: PartProps & { hours: HourCell[][] }) {
  const root = useRef<HTMLDivElement>(null);
  const rows = Math.max(24, ...hours.map((d) => d.length));
  const chosen = chosenPlaces(cells, period);
  const marks = useMemo(
    () => monthMarks(cells.map((c) => c.day), cells.map((_, column) => ({ column })), Math.ceil(40 / (square + HOUR_FIT.gap))),
    [cells, square],
  );
  const active = useRef<Place>([0, 0]);
  const [tip, setTip] = useState<{ day: number; hour: number; x: number; top: number; bottom: number } | null>(null);
  const hide = useCallback(() => setTip(null), []);
  const find = (day: number, hour: number) => root.current?.querySelector<HTMLElement>(`[data-hour="${keyOf(day, hour)}"]`) ?? null;
  const labelOf = (day: number, hour: number): string =>
    `${hourTitle(hours[day][hour], cells[day].day, report.dayStartsMs[cells[day].index + 1], report.timeZone)}: ${hourWords(hours[day][hour])}`;

  /** One square takes the Tab key and is read out. An hour with an outage is always read out. */
  const activate = (to: Place, focus: boolean): void => {
    const [day, hour] = active.current;
    const before = find(day, hour);
    if (before) {
      before.tabIndex = -1;
      if (hours[day]?.[hour]?.state !== "x") before.setAttribute("aria-hidden", "true");
    }
    active.current = to;
    const el = find(to[0], to[1]);
    if (!el) return;
    el.tabIndex = 0;
    el.removeAttribute("aria-hidden");
    el.setAttribute("aria-label", labelOf(to[0], to[1]));
    if (focus) el.focus();
  };
  useLayoutEffect(() => {
    // The hour that is running, or the last one shown.
    const last = hours.length - 1;
    if (last < 0) return;
    const running = hours[last].findIndex((h) => h.share < 1);
    activate([last, Math.max(0, running < 0 ? hours[last].length - 1 : running)], false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const placeOf = (target: EventTarget): Place | null => {
    const at = (target as Element).closest<HTMLElement>("[data-hour]")?.dataset.hour;
    return at ? (at.split(":").map(Number) as Place) : null;
  };
  const show = (place: Place | null): void => {
    if (!place) return hide();
    const [day, hour] = place;
    if (tip?.day === day && tip.hour === hour) return;
    const el = find(day, hour);
    if (!el) return;
    const r = el.getBoundingClientRect();
    setTip({ day, hour, x: r.left + r.width / 2, top: r.top, bottom: r.bottom });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const [day, hour] = active.current;
    const end = (d: number): number => hours[d].length - 1;
    const side = (d: number): Place => [d, Math.min(hour, end(d))];
    const to: Place | null = e.key === "ArrowUp" ? (hour > 0 ? [day, hour - 1] : day > 0 ? [day - 1, end(day - 1)] : [day, hour])
      : e.key === "ArrowDown" ? (hour < end(day) ? [day, hour + 1] : day < hours.length - 1 ? [day + 1, 0] : [day, hour])
      : e.key === "ArrowLeft" ? side(Math.max(0, day - 1))
      : e.key === "ArrowRight" ? side(Math.min(hours.length - 1, day + 1))
      : e.key === "Home" ? [day, 0]
      : e.key === "End" ? [day, end(day)]
      : null;
    if (!to) return;
    e.preventDefault();
    activate(to, true);
  };

  // Drawn once. Nothing in here depends on the pointer or the focus.
  const columns = useMemo(() => hours.map((day, d) => (
    <div
      key={cells[d].index}
      className={chosen && (d < chosen.first || d > chosen.last) ? "dg-col is-out" : "dg-col"}
      style={{ gridColumn: d + 2, "--at": d / hours.length } as CSSProperties}
    >
      {day.map((hour, h) => {
        const partial = hour.share > 0 && hour.share < 1;
        const down = hour.state === "x";
        return (
          <button
            key={hour.startMs}
            type="button"
            data-hour={keyOf(d, h)}
            className={["dg-hour", `is-${hour.state}`, down && `is-h${downStep(hour.downMs, "hour")}`, partial && "is-today"].filter(Boolean).join(" ")}
            style={partial ? ({ "--share": hour.share } as CSSProperties) : undefined}
            tabIndex={-1}
            aria-hidden={down ? undefined : true}
            aria-label={down ? `${hourTitle(hour, cells[d].day, report.dayStartsMs[cells[d].index + 1], report.timeZone)}: ${hourWords(hour)}` : undefined}
          />
        );
      })}
    </div>
  // eslint-disable-next-line react-hooks/exhaustive-deps
  )), [hours, cells, chosen?.first, chosen?.last, report]);

  const shown = tip && hours[tip.day]?.[tip.hour];
  return (
    <div
      data-play={play}
      className="dg is-dense"
      style={{ "--columns": hours.length, "--rows": rows, "--sq": `${square}px`, "--gap": `${HOUR_FIT.gap}px`, "--label": `${HOUR_FIT.label - HOUR_FIT.gap}px` } as CSSProperties}
    >
      <div
        ref={root}
        role="group"
        aria-label={`${groupLabel(row, cells, period, "a square per hour").replace("between the days", "between the hours and days")}`}
        className="dg-cols"
        onKeyDown={onKeyDown}
        onClick={(e) => {
          const place = placeOf(e.target);
          if (!place) return;
          hide();
          activate(place, false);
          onOpen(cells[place[0]].index);
        }}
        onPointerOver={(e: PointerEvent) => { if (e.pointerType !== "touch") show(placeOf(e.target)); }}
        onPointerLeave={hide}
        onFocus={(e) => {
          const place = placeOf(e.target);
          if (!place) return;
          if (place[0] !== active.current[0] || place[1] !== active.current[1]) activate(place, false);
          if (e.target.matches(":focus-visible")) show(place);
        }}
        onBlur={hide}
      >
        {marks.map((m) => <span key={m.day} className="dg-top" style={{ gridColumn: m.column + 2 }} aria-hidden="true">{formatDay(m.day).split(" ")[1]}</span>)}
        <div className="dg-col dg-clock" aria-hidden="true">
          {[0, 6, 12, 18].map((h) => <span key={h} className="dg-side" style={{ gridRow: h + 1 }}>{String(h).padStart(2, "0")}</span>)}
        </div>
        {columns}
        {chosen && (
          <i className="dg-mark" style={{ gridColumn: `${chosen.first + 2} / ${chosen.last + 3}`, gridRow: 3 }} aria-hidden="true">
            <span>{formatCount(period.n, "day")}</span>
          </i>
        )}
      </div>
      {tip && shown && (
        <Tip
          title={hourWords(shown)}
          text={hourTitle(shown, cells[tip.day].day, report.dayStartsMs[cells[tip.day].index + 1], report.timeZone)}
          x={tip.x}
          top={tip.top}
          bottom={tip.bottom}
          onGone={hide}
        />
      )}
    </div>
  );
}
