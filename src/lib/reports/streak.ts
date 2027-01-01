// Runs of whole days without an outage. Maintenance does not break one. A day we could not measure does.

import type { DayCell, Streak } from "./model-types";

const runs = (c: DayCell): boolean => !c.partial && (c.state === "c" || c.state === "m");

/** Runs that reach the first loaded day may be longer than we can see. One that begins with the monitor is not. */
const isOpen = (fromIndex: number, olderThanHistory: boolean): boolean => fromIndex === 0 && olderThanHistory;

/** The longest run among these cells. The first one wins a tie. */
export function bestStreak(cells: readonly DayCell[], olderThanHistory: boolean): Streak {
  let best: Streak = { days: 0, fromIndex: cells[0]?.index ?? 0, open: false };
  let days = 0;
  for (const c of cells) {
    days = runs(c) ? days + 1 : 0;
    const fromIndex = c.index - days + 1;
    if (days > best.days) best = { days, fromIndex, open: isOpen(fromIndex, olderThanHistory) };
  }
  return best;
}

/** The run up to now, over all loaded days. Today adds nothing yet, but an outage today ends it. `ended`: it does not reach now. */
export function currentStreak(cells: readonly DayCell[], olderThanHistory: boolean, ended = false): Streak {
  const last = cells[cells.length - 1];
  const none: Streak = { days: 0, fromIndex: last?.index ?? 0, open: false };
  if (!last || ended || last.state === "x") return none;
  let i = last.partial ? cells.length - 2 : cells.length - 1;
  let days = 0;
  for (; i >= 0 && runs(cells[i]); i--) days++;
  return days ? { days, fromIndex: cells[i + 1].index, open: isOpen(cells[i + 1].index, olderThanHistory) } : none;
}
