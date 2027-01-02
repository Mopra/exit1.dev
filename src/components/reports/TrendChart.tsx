import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { axisTicks, nextDay } from "@/lib/reports-ribbon";
import { formatCount, formatDate, formatTime } from "@/lib/reports/format";
import { buildTrend, liveTrend, trendWords, type Trend } from "@/lib/reports/kpis";
import { speedList } from "@/lib/reports/speed";
import { axisOf, panelOf, placeOf, runsOf, tipOf, valueOf, xOf, type Measure } from "@/lib/trend-chart";
import type { NumbersProps } from "./KpiRow";
import { usePlayOnce } from "./usePlayOnce";
import "./reports.css";
import "./trend.css";

const MEASURES: { key: Measure; name: string; line?: boolean }[] = [
  { key: "incidents", name: "Incidents" },
  { key: "downtime", name: "Downtime" },
  { key: "uptime", name: "Uptime", line: true },
  { key: "response", name: "Response time", line: true },
];
const LEFT = 56;
const RIGHT = 8;
const PANEL = 58;
/** The name above each panel, and the space before it. */
const TITLE = 34;
const AXIS = 30;

/** Incidents, down time, uptime and response time over the same days. Each has its own panel, so no scale is shared. */
export function TrendChart({ model, report, metrics, metricsState, live }: NumbersProps) {
  const measured = metricsState === "ready" ? metrics?.report ?? null : null;
  const trend = useMemo(() => {
    if (live) return measured && liveTrend(measured);
    return model && report && model.period.n ? buildTrend(model, report, speedList(model, report), measured) : null;
  }, [model, report, measured, live]);
  const waiting = metricsState === "loading";
  const timeZone = live ? measured?.timeZone : report?.timeZone;
  if (!trend || !timeZone) {
    return live && waiting ? <div className="rp-card rp-plain" role="status" aria-label="Loading the chart"><Skeleton className="w-full" style={{ height: 4 * (TITLE + PANEL) + AXIS + 52 }} /></div> : null;
  }
  const timed = !(model?.solo && model.rows[0].check.type === "heartbeat");
  return <Chart trend={trend} timeZone={timeZone} of={live || !model || model.solo ? "" : `all ${model.noun}s together`} noun={model?.noun ?? "monitor"} waiting={waiting && !live && timed} />;
}

/** `waiting`: the response times are on their way, so their panel keeps its place. */
function Chart({ trend: { points, unit, response, dnsLeftOut }, timeZone, of, noun, waiting }: { trend: Trend; timeZone: string; of: string; noun: string; waiting: boolean }) {
  const [off, setOff] = useState<ReadonlySet<Measure>>(new Set());
  const [place, setPlace] = useState<number | null>(null);
  const [width, setWidth] = useState(0);
  const watch = useRef<ResizeObserver | null>(null);
  const el = useRef<HTMLDivElement | null>(null);
  const [seen, play] = usePlayOnce<HTMLDivElement>(1400);
  const box = useCallback((node: HTMLDivElement | null) => {
    watch.current?.disconnect();
    el.current = node;
    seen(node);
    if (!node) return;
    watch.current = new ResizeObserver(() => setWidth(node.clientWidth));
    watch.current.observe(node);
  }, [seen]);
  useLayoutEffect(() => { if (el.current) setWidth(el.current.clientWidth); }, []);

  const offered = MEASURES.filter((m) => (m.key === "response" && waiting) || points.some((p) => valueOf(p, m.key) !== null));
  const shown = offered.filter((m) => !off.has(m.key));
  // All of them off would leave an empty card.
  const visible = shown.length ? shown : offered.slice(0, 1);
  const height = visible.length * (TITLE + PANEL) + AXIS;
  const axis = axisOf(points.length, width, LEFT, RIGHT);
  const ready = axis.right > axis.left;
  const panels = ready ? visible.map((m, i) => ({ ...m, ...panelOf(points, m.key, axis, i * (TITLE + PANEL) + TITLE, PANEL) })) : [];
  if (!offered.length) {
    return <section className="rp-card rp-plain" aria-labelledby="trend-title"><div className="rp-card-head" style={{ marginBottom: 0 }}><div><h3 id="trend-title">Over time</h3><p>Nothing was measured in this time.</p></div></div></section>;
  }

  const at = place === null ? null : Math.min(place, points.length - 1);
  const later = points.findIndex((p) => p.when === "later");
  const last = (later > 0 ? later : points.length) - 1;
  const point = at === null ? null : points[at];
  const gaps = runsOf(points, (p) => p.incidents === null && p.when !== "later");
  const label = (startMs: number): string => (unit === "hour" ? formatTime(startMs, timeZone) : formatDate(startMs, timeZone));
  const ticks = axisTicks(points.length, Math.max(1, Math.min(8, Math.floor((axis.right - axis.left) / 62))));

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const to = e.key === "Escape" ? null : nextDay(e.key, at ?? last, points.length, 0);
    if (to === null && (e.key !== "Escape" || at === null)) return;
    e.preventDefault();
    setPlace(to);
  };
  const onPointer = (e: PointerEvent): void => {
    if (ready) setPlace(placeOf(axis, e.clientX - el.current!.getBoundingClientRect().left));
  };
  const toggle = (key: Measure): void => setOff((before) => {
    const next = new Set(before);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  return (
    <section className="rp-card rp-plain" aria-labelledby="trend-title">
      <div className="rp-card-head">
        <div>
          <h3 id="trend-title">Over time</h3>
          <p>{unit === "hour" ? "Hour by hour" : "Day by day"}{of && `, ${of}`}.</p>
        </div>
        {offered.length > 1 && (
          <div className="tr-legend" role="group" aria-label="Show in the chart">
            {offered.map((m) => {
              const on = visible.includes(m);
              const only = on && visible.length === 1;
              return (
                <button key={m.key} type="button" aria-pressed={on} aria-disabled={only || undefined} onClick={() => { if (!only) toggle(m.key); }}>
                  <i className={`tr-key is-${m.key}${m.line ? " is-line" : ""}`} aria-hidden="true" />{m.name}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div
        ref={box}
        className="tr"
        data-play={play}
        style={{ height }}
        role="slider"
        tabIndex={0}
        aria-label={`${visible.map((m) => m.name).join(", ")}, ${unit === "hour" ? "hour by hour" : "day by day"}`}
        aria-readonly="true"
        aria-valuemin={1}
        aria-valuemax={points.length}
        aria-valuenow={(at ?? last) + 1}
        aria-valuetext={`${points[at ?? last].title}: ${trendWords(points[at ?? last], response).join(", ")}`}
        onKeyDown={onKeyDown}
        onFocus={(e) => { if (e.target.matches(":focus-visible")) setPlace((p) => p ?? last); }}
        onBlur={() => setPlace(null)}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerLeave={() => setPlace(null)}
      >
        {ready && (
          <svg width={width} height={height} aria-hidden="true">
            {panels.map((p) => (
              <g key={p.key}>
                {p.key !== "response" && gaps.map(([a, b]) => (
                  <rect key={a} className="tr-gap" x={axis.left + a * axis.band} width={(b - a + 1) * axis.band} y={p.top} height={PANEL} />
                ))}
                {p.grid.map((g) => (
                  <g key={g.y}>
                    <line className="tr-rule" x1={axis.left} x2={axis.right} y1={g.y} y2={g.y} />
                    <text x={axis.left - 8} y={g.y + 4} textAnchor="end">{g.label}</text>
                  </g>
                ))}
                {p.key === "response" && waiting && <text x={axis.left + 12} y={p.top + PANEL / 2 + 4}>Loading</text>}
                <text className="tr-name" x={axis.left} y={p.top - 10}>{p.name}</text>
                {at !== null && <rect className="tr-at" x={axis.left + at * axis.band} width={axis.band} y={p.top} height={PANEL} />}
                {p.bars.map((d) => <path key={d} className={`tr-bar is-${p.key}`} d={d} />)}
                {p.line && <path className={`tr-line is-${p.key}`} d={p.line} />}
                {p.lone.map((c) => <circle key={c.x} className={`tr-dot is-${p.key}`} cx={c.x} cy={c.y} r={2.5} />)}
                {p.line && at !== null && point && valueOf(point, p.key) !== null && (
                  <circle className={`tr-dot is-read is-${p.key}`} cx={xOf(axis, at)} cy={p.yOf(valueOf(point, p.key)!)} r={4.5} />
                )}
              </g>
            ))}
            {ticks.map((i) => <text key={i} x={xOf(axis, i)} y={height - 6} textAnchor="middle">{label(points[i].startMs)}</text>)}
          </svg>
        )}
        {ready && at !== null && point && (
          <div className="sp-tip tr-tip" aria-hidden="true" style={tipOf(axis, at, width)}>
            <b>{point.title}</b>
            {trendWords(point, response).map((words) => <span key={words}>{words[0].toUpperCase() + words.slice(1)}</span>)}
          </div>
        )}
      </div>
      <TrendNote gaps={gaps.length > 0} response={visible.some((m) => m.key === "response") && !waiting ? response : null} dns={visible.some((m) => m.key === "uptime") ? dnsLeftOut : 0} group={!!of} noun={noun} />
    </section>
  );
}

function TrendNote({ gaps, dns, response, group, noun }: { gaps: boolean; dns: number; response: Trend["response"] | null; group: boolean; noun: string }) {
  const words = [
    gaps && "Shaded: not measured.",
    dns > 0 && `Uptime is without ${formatCount(dns, "DNS check")}.`,
    response === "average" && "Response time is the average of the successful checks.",
    response === "typical" && `Response time is the typical good answer${group ? ` of the middle ${noun}` : ""} on each UTC day.`,
  ].filter(Boolean);
  return words.length ? <p className="tr-note">{words.join(" ")}</p> : null;
}
