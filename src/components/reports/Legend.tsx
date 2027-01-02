import type { DayCell, MonitorRow } from "@/lib/reports/model-types";

const WORDS: { state: DayCell["state"]; text: string; shape: string }[] = [
  { state: "c", text: "No outage", shape: "is-first is-last" },
  { state: "x", text: "Down, taller is longer", shape: "is-h3" },
  { state: "m", text: "Maintenance", shape: "is-first is-last" },
  { state: "b", text: "Blocked, not measured", shape: "" },
  { state: "o", text: "No data", shape: "" },
];

/** Only the shapes that are on screen. `partDay`: what to call the day that is not over. */
export function Legend({ rows, partDay, calendar = false, squares = false, states }: {
  rows: MonitorRow[]; partDay: string | null; calendar?: boolean;
  /** The grid of small squares. */
  squares?: boolean;
  /** What is on screen, when that is more than the days of `rows`: the grid shows days outside the period. */
  states?: ReadonlySet<DayCell["state"]>;
}) {
  const seen = new Set<DayCell["state"]>(states ?? ["c"]);
  if (!states) for (const row of rows) for (const cell of row.cells) seen.add(cell.state);
  if (squares) {
    return (
      <ul className="rp-legend dg-legend" aria-label="What the shapes mean">
        {WORDS.filter((w) => seen.has(w.state)).map((w) => (
          <li key={w.state}>
            {w.state === "x"
              ? <span className="dg-keys">{[1, 2, 3].map((step) => <i key={step} className={`dg-key is-x is-h${step}`} />)}</span>
              : <i className={`dg-key is-${w.state}`} />}
            {w.state === "x" ? "Down, brighter is longer" : w.text}
          </li>
        ))}
        {partDay && rows.length > 0 && <li><i className="dg-key is-c is-today" />{partDay}</li>}
      </ul>
    );
  }
  return (
    <ul className={calendar ? "rp-legend rp-month" : "rp-legend"} aria-label="What the shapes mean">
      {WORDS.filter((w) => seen.has(w.state)).map((w) => (
        <li key={w.state}>
          <span className="rp-key"><i className={`rp-day is-${w.state} ${w.shape}`} /></span>
          {w.state === "x" && calendar ? "Down" : w.text}
        </li>
      ))}
      {partDay && rows.length > 0 && <li><span className="rp-key"><i className="rp-day is-c is-first is-last is-today" /></span>{partDay}</li>}
    </ul>
  );
}
