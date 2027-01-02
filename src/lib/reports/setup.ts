// The question a first visit opens with: which monitor do you want to see? Pure.

import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import type { FolderGroup } from "../scope-options";
import type { PeriodChoice } from "./model-types";
import { choosePeriod } from "./period.ts";
import { outagesOf, runsIn } from "./spans.ts";

/** More would push the folders out of sight. */
const MAX_TROUBLED = 5;

/** Monitors that were down in the period, the latest first. */
export function troubledIn(report: AccountReport, checks: readonly Website[], choice: PeriodChoice): Website[] {
  const period = choosePeriod(report, choice, []);
  if (!period.n) return [];
  return checks
    .flatMap((check) => {
      const last = outagesOf(report, check.id).filter((o) => runsIn(o, period)).at(-1);
      return last ? [{ check, endMs: last.endMs }] : [];
    })
    .sort((a, b) => b.endMs - a.endMs)
    .slice(0, MAX_TROUBLED)
    .map((t) => t.check);
}

/** The start of a long list: folders and monitors both count as a row. `more` says that something is left out. */
export function firstRows(groups: readonly FolderGroup[], rows: number): { groups: FolderGroup[]; more: boolean } {
  const out: FolderGroup[] = [];
  let left = rows;
  for (const group of groups) {
    if (left <= 0) return { groups: out, more: true };
    left--;
    const checks = group.checks.slice(0, left);
    left -= checks.length;
    out.push(checks.length === group.checks.length ? group : { ...group, checks });
    if (checks.length < group.checks.length) return { groups: out, more: true };
  }
  return { groups: out, more: false };
}
