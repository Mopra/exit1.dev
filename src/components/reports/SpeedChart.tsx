import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { AccountReport } from "@/api/account-report";
import { formatDay, formatDayLong } from "@/lib/reports/format";
import type { SpeedView } from "@/lib/reports/speed";
import { axisTicks, nextDay } from "@/lib/reports-ribbon";
import { placeAt, speedChart, speedDayLabel, speedWords } from "@/lib/speed-chart";
import "./speed.css";

const HEIGHT = 228;

/** The typical and the slow answer of each day. A day we cannot say anything about is a hole. */
export function SpeedChart({ view, report, name }: { view: SpeedView; report: AccountReport; name: string }) {
  const { days, change } = view;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [place, setPlace] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current!;
    const measure = (): void => setWidth(el.clientWidth);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const shape = useMemo(() => speedChart(days, change, report.dayStartsMs, width, HEIGHT), [days, change, report, width]);
  const last = days.length - 1;
  const day = place === null ? null : days[place];

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const to = e.key === "Escape" ? null : nextDay(e.key, place ?? last, days.length, 0);
    if (to === null && (e.key !== "Escape" || place === null)) return;
    e.preventDefault();
    setPlace(to);
  };
  const onPointer = (e: PointerEvent): void => {
    if (shape) setPlace(placeAt(shape, days.length, e.clientX - box.current!.getBoundingClientRect().left));
  };

  return (
    <div
      ref={box}
      className="sp-chart"
      style={{ height: HEIGHT }}
      role="slider"
      tabIndex={0}
      aria-label={`Answer time of ${name}, day by day`}
      aria-readonly="true"
      aria-valuemin={1}
      aria-valuemax={days.length}
      aria-valuenow={(place ?? last) + 1}
      aria-valuetext={speedDayLabel(days[place ?? last])}
      onKeyDown={onKeyDown}
      onFocus={(e) => { if (e.target.matches(":focus-visible")) setPlace((p) => p ?? last); }}
      onBlur={() => setPlace(null)}
      onPointerDown={onPointer}
      onPointerMove={onPointer}
      onPointerLeave={() => setPlace(null)}
    >
      {shape && (
        <svg width={width} height={HEIGHT} aria-hidden="true">
          {shape.grid.map((g) => (
            <g key={g.label}>
              <line className="sp-grid" x1={shape.left} x2={shape.right} y1={g.y} y2={g.y} />
              <text x={shape.left - 10} y={g.y + 4} textAnchor="end">{g.label}</text>
            </g>
          ))}
          {axisTicks(days.length, Math.max(1, Math.min(7, Math.floor((shape.right - shape.left) / 62)))).map((i) => (
            <text key={i} x={shape.xOf(i)} y={HEIGHT - 6} textAnchor={i ? "middle" : "start"}>{formatDay(days[i].day)}</text>
          ))}
          <path className="sp-area" d={shape.area} />
          <path className="sp-slow" d={shape.slow} />
          <path className="sp-typical" d={shape.typical} />
          {shape.lone.slow.map((p) => <circle key={p.x} className="sp-lone-slow" cx={p.x} cy={p.y} r={2} />)}
          {shape.lone.typical.map((p) => <circle key={p.x} className="sp-dot" cx={p.x} cy={p.y} r={2.5} />)}
          {shape.change && (
            <>
              <line className="sp-change" x1={shape.change.x} x2={shape.change.x} y1={4} y2={shape.bottom} />
              <text className="sp-strong" x={shape.change.x + (shape.change.before ? -8 : 8)} y={14} textAnchor={shape.change.before ? "end" : "start"}>{shape.change.label}</text>
            </>
          )}
          {shape.ends.map((e) => (
            <g key={e.name}>
              <text className="sp-strong" x={e.x + 10} y={e.y - 1}>{e.name}</text>
              <text x={e.x + 10} y={e.y + 13}>{e.value}</text>
            </g>
          ))}
          {place !== null && day && (
            <g>
              <line className="sp-hand" x1={shape.xOf(place)} x2={shape.xOf(place)} y1={shape.top} y2={shape.bottom} />
              {[day.slowMs, day.typicalMs].map((ms, i) => ms !== null && <circle key={i} className="sp-dot is-read" cx={shape.xOf(place)} cy={shape.yOf(ms)} r={4.5} />)}
            </g>
          )}
        </svg>
      )}
      {shape && place !== null && day && (
        // Moves from its left to its right edge along the chart, so it never sticks out.
        <div className="sp-tip" aria-hidden="true" style={{ left: shape.xOf(place), translate: `${-(shape.xOf(place) / width) * 100}% 0` }}>
          <b>{speedWords(day)}</b>{formatDayLong(day.day)}
        </div>
      )}
    </div>
  );
}
