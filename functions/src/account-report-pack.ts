// How the rows of a report are written into its cache document. Pure.
//
// The largest account on 2027-01-02 (701 checks, 181 days) is 1.1 MB as plain
// rows, packed with gzip. Firestore takes 1 MiB. Most of it is the speed of each
// day, which packs far better as one list per figure.

import type { ReportRow, StoredOutage } from "./account-report-policy";
import type { SlaSegmentState } from "./sla-math";

/** Bump CACHE_VERSION (account-report-repo.ts) when this changes. */
export interface PackedRow {
  id: string;
  first: number | null;
  last: number | null;
  days: number[];
  partial: Array<[day: number, coveredToMs: number]>;
  segments: Array<[state: SlaSegmentState, startMs: number, lengthMs: number]>;
  outages: StoredOutage[];
  held: number[];
  speed: { day: number[]; typical: number[]; slow: (number | null)[]; firstByte: (number | null)[] };
}

export const packRow = (row: ReportRow): PackedRow => ({
  id: row.checkId,
  first: row.firstDay,
  last: row.lastDay,
  days: row.daysWithRows,
  partial: row.partialDays.map((p) => [p.day, p.coveredToMs]),
  segments: row.segments.map((s) => [s.state, s.startMs, s.endMs - s.startMs]),
  outages: row.outages,
  held: row.held,
  // Each day as its distance from the one before: nearly always 1.
  speed: {
    day: row.speedDays.map((s, i, all) => s.day - (i > 0 ? all[i - 1].day : 0)),
    typical: row.speedDays.map((s) => s.typicalMs),
    slow: row.speedDays.map((s) => s.slowMs),
    firstByte: row.speedDays.map((s) => s.firstBytePercent),
  },
});

export function unpackRow(packed: PackedRow): ReportRow {
  const { speed } = packed;
  let day = 0;
  return {
    checkId: packed.id,
    firstDay: packed.first,
    lastDay: packed.last,
    daysWithRows: packed.days,
    partialDays: packed.partial.map(([d, coveredToMs]) => ({ day: d, coveredToMs })),
    segments: packed.segments.map(([state, startMs, lengthMs]) => ({ state, startMs, endMs: startMs + lengthMs })),
    outages: packed.outages,
    held: packed.held,
    speedDays: speed.day.map((step, i) => {
      day += step;
      return { day, typicalMs: speed.typical[i], slowMs: speed.slow[i], firstBytePercent: speed.firstByte[i] };
    }),
  };
}
