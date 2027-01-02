import { useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { AccountReport } from "@/api/account-report";
import type { DayCell, MonitorRow, ReportAction, ReportModel, SheetKey } from "@/lib/reports/model-types";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { formatCount, formatDay, formatDayLong, formatExact, formatNumber } from "@/lib/reports/format";
import { DAY, nameOf } from "@/lib/reports/spans";
import { dayViewCells } from "@/lib/reports/day-grid";
import { MAX_REPORT_DAYS } from "@/lib/report-url";
import { atLeast, good } from "@/lib/reports/words";
import { daySegments, dayWords, downTimeWords, hourMarks, outageTimes, partOfDay, uptimeText, type DaySegment } from "@/lib/reports-ribbon";
import { outageCause } from "@/lib/replay-facts";
import { heldHead, slowerHead } from "@/lib/report-facts";
import { heldIn, heldOnDay } from "@/lib/reports/held";
import { HeldBody, HeldOnDay } from "./HeldAlarms";
import { SlowerBody } from "./SlowerBody";
import { DaySpeed } from "./SpeedCard";
import { useSteps } from "./useSteps";
import "./reports.css";

interface ReportSheetProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
  /** What is open. Null is closed. */
  sheet: SheetKey | null;
  onClose: () => void;
}

/** The side panel: one day, down time against the period before, who was clean, alarms held back, or a change in speed. */
export function ReportSheet({ model, report, onAction, sheet, onClose }: ReportSheetProps) {
  // The last content stays while the panel slides out.
  const [shown, setShown] = useState(sheet);
  if (sheet && sheet !== shown) setShown(sheet);
  const opener = useRef<HTMLElement | null>(null);
  const leaving = useRef(false);
  const body = useRef<HTMLDivElement>(null);

  const page = shown && pageFor(shown, model, report, (action) => {
    if (action.type === "sheet") {
      body.current?.scrollTo({ top: 0 });
    } else {
      leaving.current = true; // the action decides where focus goes
      onClose();
    }
    onAction(action);
  });
  return (
    <Sheet open={!!sheet && !!page} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent
        className="rp-sheet w-full gap-0 sm:max-w-[30rem]"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
          leaving.current = false;
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (!leaving.current) opener.current?.focus({ preventScroll: true });
        }}
      >
        {page && (
          <>
            <div className="rp-sheet-head"><SheetTitle>{page.title}</SheetTitle><SheetDescription>{page.text}</SheetDescription></div>
            <div ref={body} className="rp-sheet-body" tabIndex={-1}>{page.body}</div>
            {page.foot && <div className="rp-sheet-foot">{page.foot}</div>}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

interface SheetPage { title: string; text: string; body: ReactNode; foot?: ReactNode }
type Act = (action: ReportAction) => void;

function pageFor(sheet: SheetKey, model: ReportModel, report: AccountReport, act: Act): SheetPage | null {
  switch (sheet.kind) {
    case "day": return dayPage(sheet.checkId, sheet.index, model, report, act);
    case "compare": return comparePage(model, report);
    case "clean": return cleanPage(model, report);
    case "held": {
      const head = heldHead(model, report);
      return head && { ...head, body: <HeldBody model={model} report={report} /> };
    }
    case "slower": {
      const head = slowerHead(sheet.checkId, model, report);
      return head && { ...head, body: <SlowerBody checkId={sheet.checkId} model={model} report={report} /> };
    }
  }
}

const Rule = ({ children }: { children: ReactNode }) => <div className="rp-rule"><b>The rule behind this</b>{children}</div>;
const capital = (text: string): string => text[0].toUpperCase() + text.slice(1);

// ------------------------------------------------------------- one day

function dayPage(checkId: string, index: number, model: ReportModel, report: AccountReport, act: Act): SheetPage | null {
  const row = model.rows.find((r) => r.check.id === checkId);
  // One monitor: its grid also shows days around the period, and each of them opens.
  const around = row && model.solo ? dayViewCells(report, row.check, model.period) : [];
  const cell = row?.cells.find((c) => c.index === index) ?? around.find((c) => c.index === index);
  if (!row || !cell) return null;
  const words = dayWords(cell);
  const from = Math.min(model.period.from, around[0]?.index ?? model.period.from);
  const to = Math.max(model.period.to, (around[around.length - 1]?.index ?? -1) + 1);
  const open = (day: number): void => act({ type: "sheet", sheet: { kind: "day", checkId, index: day } });
  return {
    title: formatDayLong(cell.day),
    text: model.solo ? words : `${nameOf(row.check)}: ${words[0].toLowerCase()}${words.slice(1)}`,
    body: <DayBody row={row} cell={cell} words={words} model={model} report={report} act={act} />,
    // aria-disabled, not disabled: a disabled button would drop the focus at the first and last day.
    foot: (
      <>
        <button type="button" className="rp-button" aria-disabled={index <= from} onClick={() => index > from && open(index - 1)}><ChevronLeft aria-hidden="true" />Day before</button>
        <button type="button" className="rp-button" aria-disabled={index >= to - 1} onClick={() => index < to - 1 && open(index + 1)}>Day after<ChevronRight aria-hidden="true" /></button>
      </>
    ),
  };
}

function DayBody({ row, cell, words, model, report, act }: { row: MonitorRow; cell: DayCell; words: string; model: ReportModel; report: AccountReport; act: Act }) {
  const { index } = cell;
  const start = report.dayStartsMs[index];
  const end = report.dayStartsMs[index + 1];
  const segments = daySegments(report, row.check, index);
  const told = segments.filter((s) => s.state !== "later");
  const held = useMemo(
    // A day outside the chosen period: the alarms held back on that day itself.
    () => heldOnDay(heldIn(report, [row.check], index >= model.period.from && index < model.period.to ? model.period : { fromMs: start, toMs: end }), row.check.id, cell, report),
    [report, row, model, cell, index, start, end],
  );
  const share = (ms: number): number => ((ms - start) / (end - start)) * 100;
  return (
    <>
      <div className="rp-hours" role="img" aria-label={words}>
        {segments.map((s) => <i key={`${s.state}${s.startMs}`} className={`is-${s.state}`} style={{ left: `${share(s.startMs)}%`, width: `${share(s.endMs) - share(s.startMs)}%` }} />)}
      </div>
      <div className="rp-hour-marks" aria-hidden="true">
        {hourMarks(start, end, report.timeZone).map((m) => <span key={m.label} style={{ left: `${m.share * 100}%` }}>{m.label}</span>)}
      </div>
      {(told.length > 0 || held.length > 0) && <h4>What happened</h4>}
      {told.map((s) => <Happened key={`${s.state}${s.startMs}`} segment={s} row={row} index={index} model={model} report={report} act={act} />)}
      <HeldOnDay held={held} timeZone={report.timeZone} />
      <DaySpeed model={model} report={report} checkId={row.check.id} index={index} />
      {!model.solo && <SameDay row={row} index={index} model={model} act={act} />}
    </>
  );
}

const QUIET_SEGMENTS: Record<Exclude<DaySegment["state"], "d" | "later">, { title: string; text: string }> = {
  m: { title: "Maintenance", text: "Planned, so it does not count as down time." },
  b: { title: "Blocked", text: "Our checks were blocked, so we cannot say if it was up." },
  n: { title: "No data", text: "No checks came in, so this time is not counted." },
  fresh: { title: "Not monitored yet", text: "The monitor was added later." },
};

function Happened({ segment, row, index, model, report, act }: { segment: DaySegment; row: MonitorRow; index: number; model: ReportModel; report: AccountReport; act: Act }) {
  if (segment.state === "later") return null;
  if (segment.state !== "d") {
    const { title, text } = QUIET_SEGMENTS[segment.state];
    return <div className="rp-item"><div>{title}<p>{partOfDay(segment, report, index)}. {text}</p></div></div>;
  }
  const event = model.events.find((e) => e.outages.some((o) => o.checkId === row.check.id && o.startMs === segment.spanStartMs));
  const outage = event?.outages.find((o) => o.checkId === row.check.id && o.startMs === segment.spanStartMs);
  // What we saw when it went down says nothing about the days after.
  const cause = outage && outage.startMs >= report.dayStartsMs[index] ? outageCause(outage) : null;
  const others = event ? event.outages.length + event.hidden - 1 : 0;
  // A day of the grid from before the chosen period: the page opens the period that holds the outage, as "Last outage" does.
  const earlier = !event && model.solo && segment.spanStartMs < model.period.fromMs
    && segment.spanStartMs > report.historyStartMs
    && segment.spanStartMs >= report.dataThroughMs - (Math.min(MAX_REPORT_DAYS, report.planDays) - 2) * DAY;
  return (
    <div className="rp-item">
      <div>{cause ?? "Down"}<p>{outageTimes(segment, report, index)}{others > 0 && `. ${formatCount(others, "other")} went down with it`}</p></div>
      {event && <button type="button" className="rp-link" onClick={() => act({ type: "event", id: event.id })}>Replay it</button>}
      {earlier && <button type="button" className="rp-link" onClick={() => act({ type: "event", id: `${row.check.id}:${segment.spanStartMs}` })}>Replay it</button>}
    </div>
  );
}

function SameDay({ row, index, model, act }: { row: MonitorRow; index: number; model: ReportModel; act: Act }) {
  const place = index - model.period.from;
  const others = model.rows.filter((r) => r !== row);
  const order = { x: 0, b: 1, o: 2, m: 3, c: 4 };
  const odd = others.filter((r) => r.cells[place].state !== "c")
    .sort((a, b) => order[a.cells[place].state] - order[b.cells[place].state] || b.cells[place].downMs - a.cells[place].downMs);
  const { shown, more } = useSteps(odd);
  const rest = others.length - odd.length;
  return (
    <>
      <h4>The same day elsewhere</h4>
      {shown.map((r) => (
        <div key={r.check.id} className="rp-item">
          <button type="button" className="rp-link" onClick={() => act({ type: "sheet", sheet: { kind: "day", checkId: r.check.id, index } })}>{nameOf(r.check)}</button>
          <span className="rp-muted">{dayWords(r.cells[place])}</span>
        </div>
      ))}
      {more}
      {rest > 0 && (
        <div className="rp-item rp-muted">
          <span>{rest === 1 ? "The other one" : odd.length ? `The other ${formatNumber(rest)}` : `All ${formatNumber(rest)} others`} had no outage</span>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------- against the period before

const daysOf = (report: AccountReport, from: number, to: number): string => `${formatDay(report.days[from])} to ${formatDay(report.days[to - 1])}`;

function comparePage(model: ReportModel, report: AccountReport): SheetPage {
  const { period, previous } = model;
  return {
    title: "Down time, added up",
    text: `${daysOf(report, period.from, period.to)}${previous ? `, against ${daysOf(report, previous.from, previous.to)}` : ""}`,
    body: <CompareBody model={model} />,
  };
}

function CompareBody({ model }: { model: ReportModel }) {
  const before = !!model.previous;
  const list = model.rows.filter((r) => !r.noOutage || r.noOutageBefore === false)
    .sort((a, b) => b.downMs - a.downMs || (b.previousDownMs ?? 0) - (a.previousDownMs ?? 0));
  const { shown, more } = useSteps(list);
  const time = (ms: number, cut: boolean, zero = "none"): ReactNode => (ms ? (cut ? atLeast(ms, formatExact) : formatExact(ms)) : <span className="rp-muted">{zero}</span>);
  const now = (r: MonitorRow): ReactNode => time(r.downMs, r.downAtLeast, r.noOutage ? undefined : downTimeWords(r).text);
  const sum = (of: (r: MonitorRow) => number): number => list.reduce((total, r) => total + of(r), 0);
  const rest = model.rows.length - list.length;
  const lastDayOpen = model.partDay !== null;
  return (
    <>
      {list.length > 0 && (
        <table className="rp-table">
          <thead><tr><th scope="col">{capital(model.noun)}</th>{before && <th scope="col">Before</th>}<th scope="col">Now</th></tr></thead>
          <tbody>
            {shown.map((r) => <tr key={r.check.id}><th scope="row">{nameOf(r.check)}</th>{before && <td className="rp-muted">{time(r.previousDownMs ?? 0, r.previousAtLeast, r.noOutageBefore === false ? "not counted" : undefined)}</td>}<td>{now(r)}{r.uptime !== null && <small>{uptimeText(r)} up</small>}</td></tr>)}
          </tbody>
          {list.length > 1 && (
            <tfoot><tr><th scope="row">Total</th>{before && <td>{time(sum((r) => r.previousDownMs ?? 0), list.some((r) => r.previousAtLeast))}</td>}<td>{time(sum((r) => r.downMs), list.some((r) => r.downAtLeast))}</td></tr></tfoot>
          )}
        </table>
      )}
      {more}
      {rest > 0 && <p className="rp-rest">We saw no outage on {list.length ? `the other ${rest === 1 ? "one" : formatNumber(rest)}` : model.solo ? `this ${model.noun}` : `any of the ${formatCount(rest, model.noun)}`} in {before ? "either" : "this"} period.</p>}
      <Rule>
        An outage runs from the check that confirmed it was down to the first good one. When two go down at the same time, both count. Only the time within each period counts.
        {before && lastDayOpen && " The last day is not over, so the period before is cut at the same time of day."}
        {list.some((r) => r.downAtLeast || r.previousAtLeast) && " At least means that we did not see the whole outage."}
        {list.some((r) => r.uptime !== null) && " Uptime is the time up divided by the time measured within these days. Maintenance, blocked time and missing data are left out of both."}
      </Rule>
    </>
  );
}

// ------------------------------------------------------------- who was clean

function cleanPage(model: ReportModel, report: AccountReport): SheetPage {
  const { period, rows, solo } = model;
  return { title: solo ? nameOf(rows[0].check) : `Who ${good(period.n)}`, text: daysOf(report, period.from, period.to), body: <CleanBody model={model} /> };
}

function CleanBody({ model }: { model: ReportModel }) {
  const { rows, period, addedLater } = model;
  const measured = (r: MonitorRow): string => `${r.measuredDays} of ${period.n} days measured${r.status === "unmeasured" && r.check.disabled ? ", switched off now" : ""}`;
  const of = (status: MonitorRow["status"]): MonitorRow[] => rows.filter((r) => r.status === status);
  return (
    <>
      <CleanList title="Had an outage" rows={of("down").sort((a, b) => b.downMs - a.downMs)} say={(r) => downTimeWords(r).text} />
      <CleanList title="Could not be measured fully" rows={of("unmeasured")} say={measured} />
      <CleanList title="Added less than a day ago" rows={of("new")} say={() => "No outage so far"} />
      <CleanList title="Added after these days" rows={of("later")} say={() => "Not monitored yet"} />
      <CleanList title="Clean" rows={of("clean")} say={(r) => (r.measuredDays < period.n ? measured(r) : "No outage")} />
      {addedLater > 0 && <p className="rp-rest">{formatCount(addedLater, model.noun)} added after these days {addedLater === 1 ? "is" : "are"} left out.</p>}
      <Rule>Clean means no confirmed outage, and measured at least 90% of the time. A monitor added during the period is judged from the day it was added.</Rule>
    </>
  );
}

function CleanList({ title, rows, say }: { title: string; rows: MonitorRow[]; say: (row: MonitorRow) => string }) {
  const { shown, more } = useSteps(rows);
  if (!rows.length) return null;
  return (
    <>
      <h4>{title}, {formatNumber(rows.length)}</h4>
      {shown.map((r) => <div key={r.check.id} className="rp-item"><span>{nameOf(r.check)}</span><span className="rp-muted">{say(r)}</span></div>)}
      {more}
    </>
  );
}
