import type { CSSProperties, ReactNode } from "react";
import type { AccountReport } from "@/api/account-report";
import type { CheckReport } from "@/api/types";
import type { DayCell, ReportModel } from "@/lib/reports/model-types";
import { formatDayLong } from "@/lib/reports/format";
import { countedShare, ribbonSummary } from "@/lib/reports-ribbon";
import { DayCursor, DayGroup } from "./DayGroup";
import { usePlayOnce } from "./usePlayOnce";
import "./hero.css";

/*
 * The black panel at the top of the Reports page: one line of small labels,
 * the answer in words, a ribbon of the days and the five numbers. It uses the
 * panel kit of the Checks page (.screen, .panel-label, .led in style.css).
 * Kept in reports/ for now. The client report page may want the same piece.
 */

interface ReportHeroProps {
  /** Small label on the left of the top line, after the lamp. */
  left: ReactNode;
  right?: ReactNode;
  /** Something is down right now: the lamp is red. */
  down?: boolean;
  /** The sentence, and what stands beside it. */
  children: ReactNode;
  ribbon?: ReactNode;
  /** The numbers under the line. */
  stats?: ReactNode;
}

export function ReportHero({ left, right, down = false, children, ribbon, stats }: ReportHeroProps) {
  return (
    <section aria-label="Summary" className="screen rh">
      <div className="rh-top">
        <span className="panel-label rh-lamp">
          <i className="led led-on" style={{ "--led": down ? "var(--destructive)" : "var(--primary)" } as CSSProperties} aria-hidden="true" />
          <span>{left}</span>
        </span>
        {right && <span className="panel-label rh-dim rh-right">{right}</span>}
      </div>
      <div className="rh-say">{children}</div>
      {ribbon}
      {stats && <div id="kpis" className="rh-stats">{stats}</div>}
    </section>
  );
}

type Tone = "up" | "down" | "maintenance" | "none";

function Segments({ tones, share }: { tones: { key: string; tone: Tone; title?: string; partial?: boolean }[]; share?: number }) {
  return tones.map(({ key, tone, title, partial }) => (
    <i
      key={key}
      className={`rh-seg is-${tone}${partial ? " is-today" : ""}`}
      title={title}
      style={partial ? ({ "--share": share } as CSSProperties) : undefined}
    />
  ));
}

const toneOf = (cell: DayCell): Tone => (cell.fresh ? "none" : cell.state === "x" ? "down" : cell.state === "c" ? "up" : cell.state === "m" ? "maintenance" : "none");
const RANK: Record<Tone, number> = { down: 3, up: 2, maintenance: 1, none: 0 };

interface DayRibbonProps {
  model: ReportModel;
  report: AccountReport;
  /** One monitor: a day opens what happened on it. */
  onOpenDay: (checkId: string, index: number) => void;
}

/** One segment per day of the period. Several monitors: a day is red when any of them was down. */
export function DayRibbon({ model, report, onOpenDay }: DayRibbonProps) {
  const { period, rows, solo } = model;
  const [sweep, play] = usePlayOnce<HTMLDivElement>(900);
  const shown = rows.filter((r) => r.status !== "later" && r.cells.length === period.n);
  if (!period.n || !shown.length) return null;
  const share = countedShare(report, period.to - 1);
  const many = period.n > 45 ? " is-many" : "";
  if (solo && shown.length === 1) {
    const row = shown[0];
    return (
     <div ref={sweep} data-play={play} className="rh-sweep">
      <DayGroup
        key={`${period.from}-${period.to}`}
        cells={row.cells}
        label={ribbonSummary(row)}
        className={`rh-ribbon is-open${many}`}
        drawn
        onOpen={(index) => onOpenDay(row.check.id, index)}
      >
        <Segments share={share} tones={row.cells.map((cell) => ({ key: cell.day, tone: toneOf(cell), partial: cell.partial }))} />
        <DayCursor cells={row.cells} />
      </DayGroup>
     </div>
    );
  }
  const tones = Array.from({ length: period.n }, (_, i) => {
    let tone: Tone = "none";
    for (const row of shown) {
      const next = toneOf(row.cells[i]);
      if (RANK[next] > RANK[tone]) tone = next;
    }
    const cell = shown[0].cells[i];
    return { key: cell.day, tone, title: formatDayLong(cell.day), partial: cell.partial };
  });
  return <div ref={sweep} data-play={play} className="rh-sweep" aria-hidden="true"><div className={`rh-ribbon${many}`}><Segments tones={tones} share={share} /></div></div>;
}

/** The last hour or 24 hours of one monitor, one segment per slice of the chart. */
export function SliceRibbon({ report }: { report: CheckReport }) {
  const [sweep, play] = usePlayOnce<HTMLDivElement>(900);
  if (report.slices.length < 2) return null;
  return (
    <div ref={sweep} data-play={play} className="rh-sweep" aria-hidden="true">
      <div className="rh-ribbon">
        <Segments tones={report.slices.map((s) => ({ key: String(s.startMs), tone: s.downMs > 0 ? "down" : s.upMs > 0 ? "up" : "none" }))} />
      </div>
    </div>
  );
}
