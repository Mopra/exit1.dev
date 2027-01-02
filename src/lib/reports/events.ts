// Which outages belong together. Always worked out over the whole account, so a
// filter never changes what went down together, only what is shown of it.

import type { Outage, OutageEvent } from "./model-types";
import { DAY, lengthOf, MINUTE } from "./spans.ts";

export const JOINT_WINDOW_MS = 5 * MINUTE;
export const CALM_MAX_OUTAGES = 10;
export const CALM_WINDOW_MS = 60 * DAY;

/** A monitor that goes down all the time meets the others by chance, so it never starts a joint event. */
export function isCalm(outages: readonly Outage[], periodEndMs: number): boolean {
  return outages.filter((o) => o.startMs >= periodEndMs - CALM_WINDOW_MS && o.startMs < periodEndMs).length <= CALM_MAX_OUTAGES;
}

const byStart = (a: Outage, b: Outage): number => a.startMs - b.startMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** When each of these was already down as the history begins, that says nothing about when they went down. */
type Known = (o: Outage) => boolean;

/** `o` starts at or after the group's first outage. */
const fits = (o: Outage, group: readonly Outage[]): boolean =>
  o.startMs - group[0].startMs <= JOINT_WINDOW_MS
  && group.some((g) => g.endMs > o.startMs && o.endMs > g.startMs)
  && group.every((g) => g.checkId !== o.checkId);

/** Every outage in exactly one group, the first outage of each group first. */
export function groupOutages(outages: readonly Outage[], calm: (checkId: string) => boolean, startKnown: Known = () => true): Outage[][] {
  const sorted = outages.filter(startKnown).sort(byStart);
  const quiet = sorted.filter((o) => calm(o.checkId));
  const taken = new Set<Outage>();
  const groups: Outage[][] = outages.filter((o) => !startKnown(o)).map((o) => [o]);
  quiet.forEach((anchor, i) => {
    if (taken.has(anchor)) return;
    const group = [anchor];
    for (let j = i + 1; j < quiet.length && quiet[j].startMs - anchor.startMs <= JOINT_WINDOW_MS; j++) {
      if (taken.has(quiet[j]) || !fits(quiet[j], group)) continue;
      group.push(quiet[j]);
      taken.add(quiet[j]);
    }
    groups.push(group);
  });
  const joint = groups.filter((g) => g.length > 1);
  let first = 0; // joint groups before this one began too long ago
  for (const o of sorted) {
    if (calm(o.checkId)) continue;
    while (first < joint.length && o.startMs - joint[first][0].startMs > JOINT_WINDOW_MS) first++;
    let home: Outage[] | undefined;
    for (let k = first; k < joint.length && joint[k][0].startMs <= o.startMs && !home; k++) if (fits(o, joint[k])) home = joint[k];
    if (home) home.push(o);
    else groups.push([o]);
  }
  return groups;
}

/** What the filter leaves of the groups. Most down time first, then newest. `inside`: the time of an outage inside the period, the only part that counts. */
export function toEvents(groups: readonly Outage[][], inScope: (checkId: string) => boolean, inside: (o: Outage) => number = lengthOf): OutageEvent[] {
  const total = (e: OutageEvent): number => e.outages.reduce((sum, o) => sum + inside(o), 0);
  return groups
    .map((group): OutageEvent => {
      const outages = group.filter((o) => inScope(o.checkId)).sort((a, b) => inside(b) - inside(a) || byStart(a, b));
      return {
        id: group[0].id, startMs: Math.min(...outages.map((o) => o.startMs)), outages,
        hidden: group.length - outages.length, longestMs: outages.length ? inside(outages[0]) : 0,
      };
    })
    .filter((e) => e.outages.length > 0)
    .sort((a, b) => total(b) - total(a) || b.startMs - a.startMs || (a.id < b.id ? -1 : 1));
}
