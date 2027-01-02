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

/** Whose day it is: the browser's zone, or UTC for pages that show UTC times. */
export type DayZone = 'local' | 'utc';

/**
 * Today as the calendar writes a day: a local midnight that carries the date.
 * With 'utc' the date is the UTC one, which can be the day before or after the
 * date on the wall.
 */
export const calendarToday = (zone: DayZone, now: number = Date.now()): Date => {
  const d = new Date(now);
  return zone === 'utc'
    ? new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
    : new Date(d.getFullYear(), d.getMonth(), d.getDate());
};

/** The date a calendar day carries, as YYYY-MM-DD. Not toISOString(), which shifts it to UTC. */
export const calendarDayKey = (day: Date): string => {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
};

export interface RangeShortcut {
  label: string;
  range: { from: Date; to: Date };
}

/** The first month to show, so that the picked start is in view and no month after `lastDay` takes up room. */
export const openingMonth = (from: Date | undefined, lastDay: Date, months: number): Date => {
  const latest = new Date(lastDay.getFullYear(), lastDay.getMonth() - (months - 1), 1);
  return from && from < latest ? from : latest;
};

/**
 * The calendar's shortcuts. Ones longer than `maxDays` are left out. "Last N days"
 * end on `newestDay`: just after midnight that is yesterday for a page that has
 * nothing of today yet.
 */
export const rangeShortcuts = (today: Date, maxDays?: number, newestDay: Date = today): RangeShortcut[] => {
  const back = (days: number): Date => new Date(newestDay.getFullYear(), newestDay.getMonth(), newestDay.getDate() - days);
  const y = today.getFullYear();
  const m = today.getMonth();
  const shortcuts: RangeShortcut[] = [
    { label: 'Last 7 days', range: { from: back(6), to: newestDay } },
    { label: 'Last 14 days', range: { from: back(13), to: newestDay } },
    { label: 'Last 30 days', range: { from: back(29), to: newestDay } },
    { label: 'This month', range: { from: new Date(y, m, 1), to: today } },
    { label: 'Last month', range: { from: new Date(y, m - 1, 1), to: new Date(y, m, 0) } },
  ];
  return maxDays ? shortcuts.filter(({ range }) => daysInRange(range.from, range.to) <= maxDays) : shortcuts;
};
