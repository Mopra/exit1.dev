import {
  createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";
import type { DayCell } from "@/lib/reports/model-types";
import { formatDayLong } from "@/lib/reports/format";
import { dayWords, downHeight, flows, nextDay } from "@/lib/reports-ribbon";

const ActiveDay = createContext(-1);
/** The arrow keys of a calendar turned on its side. */
const TURNED: Record<string, string> = { ArrowLeft: "ArrowUp", ArrowRight: "ArrowDown", ArrowUp: "ArrowLeft", ArrowDown: "ArrowRight" };

/** Closes the tooltip that is open now. A focused day and a hovered one in another row would otherwise both show theirs. */
let closeTip: (() => void) | null = null;

interface DayGroupProps {
  cells: DayCell[];
  label: string;
  className: string;
  style?: CSSProperties;
  /** 7 in a calendar, where up and down move a week. */
  week?: number;
  /** The weeks are columns: left and right move a week, up and down a day. */
  columns?: boolean;
  /** One drawing for all days: the day under the pointer is found by where it is. */
  drawn?: boolean;
  onOpen: (index: number) => void;
  children: ReactNode;
}

/** A row or calendar of days: one tab stop, arrow keys inside, and one tooltip. */
export function DayGroup({ cells, label, className, style, week = 0, columns = false, drawn = false, onOpen, children }: DayGroupProps) {
  const root = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(cells.length - 1);
  const [tip, setTip] = useState<{ place: number; x: number; top: number; bottom: number } | null>(null);
  const hide = useCallback(() => setTip(null), []);

  const placeOf = (target: EventTarget, x: number): number => {
    const day = (target as Element).closest<HTMLElement>("[data-day]");
    if (day) return Number(day.dataset.day);
    if (!drawn) return -1;
    const box = root.current!.getBoundingClientRect();
    return Math.min(cells.length - 1, Math.max(0, Math.floor(((x - box.left) / box.width) * cells.length)));
  };

  const show = (place: number): void => {
    if (place < 0) return hide();
    if (tip?.place === place) return;
    const box = (drawn ? root.current! : root.current!.querySelector(`[data-day="${place}"]`)!).getBoundingClientRect();
    const x = drawn ? box.left + ((place + 0.5) / cells.length) * box.width : box.left + box.width / 2;
    if (closeTip !== hide) closeTip?.();
    closeTip = hide;
    setTip({ place, x, top: box.top, bottom: box.bottom });
  };

  const open = (place: number): void => {
    if (place < 0) return;
    hide();
    flushSync(() => setActive(place));
    root.current?.querySelector<HTMLElement>(`[data-day="${place}"]`)?.focus({ preventScroll: true });
    onOpen(cells[place].index);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const to = nextDay(columns ? TURNED[e.key] ?? e.key : e.key, active, cells.length, week);
    if (to === null) return;
    e.preventDefault();
    flushSync(() => setActive(to));
    root.current?.querySelector<HTMLElement>(`[data-day="${to}"]`)?.focus();
  };

  return (
    <div
      ref={root}
      role="group"
      aria-label={label}
      className={className}
      style={style}
      onKeyDown={onKeyDown}
      onClick={(e) => open(placeOf(e.target, e.clientX))}
      onPointerOver={(e: PointerEvent) => { if (e.pointerType !== "touch" && !drawn) show(placeOf(e.target, e.clientX)); }}
      onPointerMove={drawn ? (e: PointerEvent) => { if (e.pointerType !== "touch") show(placeOf(e.target, e.clientX)); } : undefined}
      onPointerLeave={hide}
      onFocus={(e) => {
        const day = (e.target as HTMLElement).dataset.day;
        if (day === undefined) return;
        setActive(Number(day));
        if (e.target.matches(":focus-visible")) show(Number(day));
      }}
      onBlur={hide}
    >
      <ActiveDay.Provider value={active}>{children}</ActiveDay.Provider>
      {tip && cells[tip.place] && <DayTip cell={cells[tip.place]} x={tip.x} top={tip.top} bottom={tip.bottom} onGone={hide} />}
    </div>
  );
}

function DayTip({ cell, ...place }: { cell: DayCell; x: number; top: number; bottom: number; onGone: () => void }) {
  return <Tip title={dayWords(cell)} text={formatDayLong(cell.day)} {...place} />;
}

/** The small box over a day or an hour. It goes when the page scrolls. */
export function Tip({ title, text, x, top, bottom, onGone }: { title: string; text: string; x: number; top: number; bottom: number; onGone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current!;
    const left = Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, x - el.offsetWidth / 2));
    const above = top - el.offsetHeight - 8;
    el.style.left = `${left}px`;
    el.style.top = `${above < 8 ? bottom + 8 : above}px`;
  });
  useEffect(() => {
    document.addEventListener("scroll", onGone, true);
    return () => document.removeEventListener("scroll", onGone, true);
  }, [onGone]);
  // The day button already says this to a screen reader.
  return createPortal(
    <div ref={box} className="rp-tip" aria-hidden="true"><b>{title}</b>{text}</div>,
    document.body,
  );
}

interface DayProps {
  cell: DayCell;
  place: number;
  previous: DayCell | undefined;
  next: DayCell | undefined;
  /** The run goes on before the first day shown, so its end stays square. */
  runsIn?: boolean;
  /** Share of today that is counted. */
  share: number;
  children?: ReactNode;
}

/** One day. Only days with an outage and the current one are read out: 30 times "no outage" is noise. */
export const Day = memo(function Day({ cell, place, previous, next, runsIn, share, children }: DayProps) {
  const active = useContext(ActiveDay) === place;
  const run = flows(cell);
  const classes = [
    "rp-day", `is-${cell.state}`,
    run && !flows(previous) && !(place === 0 && runsIn) && "is-first",
    run && !flows(next) && "is-last",
    cell.state === "x" && `is-h${downHeight(cell.downMs)}`,
    cell.partial && "is-today",
  ].filter(Boolean).join(" ");
  return (
    <button
      type="button"
      data-day={place}
      className={classes}
      style={cell.partial ? ({ "--share": share } as CSSProperties) : undefined}
      tabIndex={active ? 0 : -1}
      aria-hidden={active || cell.state === "x" ? undefined : true}
      aria-label={`${formatDayLong(cell.day)}: ${dayWords(cell)}`}
    >
      {children}
    </button>
  );
});

/** The one button of a drawn ribbon. A new key per day, so a screen reader reads the day it moved to. */
export function DayCursor({ cells }: { cells: DayCell[] }) {
  const place = useContext(ActiveDay);
  const cell = cells[place];
  return (
    <button
      key={place}
      type="button"
      data-day={place}
      className="rp-cursor"
      style={{ left: `${(place / cells.length) * 100}%`, width: `${100 / cells.length}%` }}
      aria-label={`${formatDayLong(cell.day)}: ${dayWords(cell)}`}
    />
  );
}
