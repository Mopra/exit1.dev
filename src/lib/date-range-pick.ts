// Rules for picking a date range with two clicks: first the start, then the end.
// Days are local midnights, the way the calendar hands them over.

export interface PickedRange {
  from: Date | undefined;
  to?: Date | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days in a range, both ends included. Rounded, because a clock change makes a day 23 or 25 hours. */
export const daysInRange = (from: Date, to: Date): number =>
  Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1;

/**
 * The range after a click on `day`. A finished or empty range starts over with
 * `day` as the start. An open range gets its end: a click before the start turns
 * the two around, and the same day twice is a range of one day.
 */
export const pickDay = (current: PickedRange | undefined, day: Date): PickedRange => {
  if (!current?.from || current.to) return { from: day, to: undefined };
  return day < current.from ? { from: day, to: current.from } : { from: current.from, to: day };
};

/**
 * The first and last day that can be the other end of an open range, or
 * undefined when every day can be picked.
 */
export const endDayLimits = (
  current: PickedRange | undefined,
  maxDays: number | undefined,
): { first: Date; last: Date } | undefined => {
  if (!maxDays || !current?.from || current.to) return undefined;
  const first = new Date(current.from);
  first.setDate(first.getDate() - (maxDays - 1));
  const last = new Date(current.from);
  last.setDate(last.getDate() + (maxDays - 1));
  return { first, last };
};
