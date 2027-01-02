// The small phrases the verdict is built from. `n` is always the number of days in the period.

import type { SheetKey, VerdictPart } from "./model-types";
import { formatDate, formatAbout, formatDuration, formatNumber } from "./format.ts";
import { MINUTE } from "./spans.ts";

export type Noun = "site" | "monitor";
export type Sentence = VerdictPart[];

export const openSheet = (kind: "compare" | "clean"): VerdictPart["action"] => ({ type: "sheet", sheet: { kind } satisfies SheetKey });

/** "had a clean month" */
export const good = (n: number): string =>
  n === 1 ? "had a clean day" : n === 7 ? "had a clean week" : n === 30 ? "had a clean month" : `had no outage in ${n} days`;

/** The same for a count of none, where "had no outage" would turn into its opposite. */
export const goodAfterNone = (n: number): string => (n === 1 || n === 7 || n === 30 ? good(n) : `had ${n} clean days`);

/** "in these 30 days". One day can be what is left of a longer range, so it is not called a day. */
export const inThese = (n: number): string => (n === 1 ? "in this period" : `in these ${n} days`);

/** "the 30 days before" */
export const daysBefore = (n: number): string => (n === 1 ? "the day before" : `the ${n} days before`);

/** "in the 30 days before" */
export const inDaysBefore = (n: number): string => (n === 1 ? daysBefore(n) : `in ${daysBefore(n)}`);

/** "All 6 sites", and for two "Both sites". */
export const allOf = (count: number, noun: Noun): string => (count === 2 ? `Both ${noun}s` : `All ${formatNumber(count)} ${noun}s`);

/** "these 6 sites" */
export const theseMonitors = (count: number, noun: Noun): string => `these ${formatNumber(count)} ${noun}s`;

/** "4 of 6 sites", "All 6 sites", "None of 6 sites". Never for a single monitor. */
export function someOf(some: number, count: number, noun: Noun): string {
  if (some === count) return allOf(count, noun);
  if (some === 0) return count === 2 ? `Neither ${noun}` : `None of ${formatNumber(count)} ${noun}s`;
  return `${formatNumber(some)} of ${formatNumber(count)} ${noun}s`;
}

/**
 * A time that may have been longer. Rounded down, or it would claim too much.
 * Three seconds short of 30 days is 30 days: a thousandth is less than we can
 * measure, and never more than half a minute.
 */
export function atLeast(ms: number, say: (ms: number) => string = formatDuration): string {
  if (ms < MINUTE) return "an unknown time";
  const unit = say !== formatDuration || ms < 48 * 60 * MINUTE ? MINUTE : 60 * MINUTE;
  return `at least ${say(Math.floor((ms + Math.min(MINUTE / 2, ms / 1000)) / unit) * unit)}`;
}

/** "began on 30 Nov". Null: we did not see it begin. */
export const began = (sinceMs: number | null, timeZone: string): string => (sinceMs === null ? "began earlier" : `began on ${formatDate(sinceMs, timeZone)}`);

/** "about 15 min", or "at least 15 min" when an outage in it was cut short. */
export const roughly = (ms: number, cut: boolean): string => (cut ? atLeast(ms) : formatAbout(ms));

/** After "for". Under a minute is a limit already, so it gets no "up to". */
export const upTo = (ms: number): string => (ms < MINUTE ? formatDuration(ms) : `up to ${formatDuration(ms)}`);

/** Whether the difference can be told. With a lower limit now only "more" is certain, with one before only "less". */
export function canCompare(nowMs: number, beforeMs: number, cut: boolean, beforeCut = false): boolean {
  const more = nowMs - beforeMs;
  return !(cut && beforeCut) && (!cut || more >= 2 * MINUTE) && (!beforeCut || more <= -2 * MINUTE);
}

/** "39 min more than in the 30 days before". Under 2 minutes is no difference worth a word. */
export function compared(nowMs: number, beforeMs: number, n: number, cut = false): Sentence {
  const difference = nowMs - beforeMs;
  if (Math.abs(difference) < 2 * MINUTE) return [{ text: `about the same as ${inDaysBefore(n)}` }];
  return [
    { text: `${cut ? atLeast(difference) : formatDuration(Math.abs(difference))} ${difference < 0 ? "less" : "more"}`, action: openSheet("compare") },
    { text: ` than ${inDaysBefore(n)}` },
  ];
}

/** Sentences to one line, with a space between them that is never part of a link. */
export function joinSentences(sentences: readonly Sentence[]): VerdictPart[] {
  return sentences.filter((s) => s.length).flatMap((s, i): VerdictPart[] => {
    if (i === 0) return s;
    return s[0].action ? [{ text: " " }, ...s] : [{ ...s[0], text: ` ${s[0].text}` }, ...s.slice(1)];
  });
}
