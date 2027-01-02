// The monitor and range a reader chose last. They stand in localStorage under
// the keys and in the form of the page before this one, so choices saved there
// still work, and a tab that is still open on it can read ours. Pure: the
// stored text is passed in.

import type { Scope } from "./reports/model-types";
import type { ReportPeriod } from "./report-url.ts";

export const SCOPE_KEY = "reports-website-filter-v2";
export const RANGE_KEY = "reports-date-range-v2";

/** Null: nothing chosen yet, or nothing we can read. */
export interface ReportMemory {
  scope: Scope | null;
  period: ReportPeriod | null;
}

const FOLDER = "folder:";
const RANGES = new Map<string | null, ReportPeriod>([
  ["1h", { hours: 1 }], ["24h", { hours: 24 }], ["7d", { days: 7 }], ["30d", { days: 30 }], ["60d", { days: 60 }], ["90d", { days: 90 }],
]);

function parse(stored: string | null): string | null {
  try {
    const value: unknown = JSON.parse(stored ?? "null");
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

export function readMemory(storedScope: string | null, storedRange: string | null): ReportMemory {
  const scope = parse(storedScope);
  const saved: Scope | null = !scope ? null
      : scope === "all" ? { kind: "all" }
        : scope.startsWith(FOLDER) ? { kind: "folder", path: scope.slice(FOLDER.length) } : { kind: "check", id: scope };
  // The page before this one opened on 24 hours. Who saved a monitor there and never a range still gets that.
  const unsaved = saved?.kind === "check" ? { hours: 24 } as const : null;
  return { scope: saved, period: RANGES.get(parse(storedRange)) ?? unsaved };
}

export const storedScope = (scope: Scope): string =>
  JSON.stringify(scope.kind === "check" ? scope.id : scope.kind === "folder" ? FOLDER + scope.path : "all");

/** Own dates are not remembered, as before. Null for them. */
export const storedRange = (period: ReportPeriod): string | null =>
  "from" in period ? null : JSON.stringify("hours" in period ? `${period.hours}h` : `${period.days}d`);

/** The last preset, for "Clear dates" and for a monitor picked after several. The hours need one monitor. */
export function lastPreset({ period }: ReportMemory, oneMonitor: boolean): ReportPeriod {
  return period && (oneMonitor || !("hours" in period)) ? period : { days: 30 };
}

/** The period after another choice of monitors in the picker. */
export function periodFor(period: ReportPeriod, memory: ReportMemory, wasOne: boolean, isOne: boolean): ReportPeriod {
  if (!isOne) return "hours" in period ? { days: 30 } : period;
  const gaveWay = !wasOne && "days" in period && memory.period !== null && "hours" in memory.period;
  return gaveWay ? memory.period! : period;
}
