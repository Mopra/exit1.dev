// The monitor picker's list: every folder with its monitors under it. Pure.

import type { Website } from "../types";
import { getAncestorPaths, normalizeFolder } from "./folder-utils.ts";
import type { Noun } from "./reports/words.ts";
import { addressOf, nameOf } from "./reports/spans.ts";

/** "site" when every monitor is a website. */
export const nounOf = (checks: readonly Website[]): Noun => (checks.every((c) => !c.type || c.type === "website") ? "site" : "monitor");

export interface FolderGroup {
  /** Null for the monitors without a folder, which come last. */
  path: string | null;
  /** Monitors in it, subfolders included. */
  count: number;
  /** Those right in it. */
  checks: Website[];
}

export function folderGroups(checks: readonly Website[]): FolderGroup[] {
  const groups = new Map<string | null, FolderGroup>();
  const group = (path: string | null): FolderGroup => {
    let found = groups.get(path);
    if (!found) groups.set(path, (found = { path, count: 0, checks: [] }));
    return found;
  };
  for (const check of checks) {
    const path = normalizeFolder(check.folder);
    for (const p of path ? [...getAncestorPaths(path), path] : [null]) group(p).count++;
    group(path).checks.push(check);
  }
  return [...groups.values()].sort((a, b) => (a.path === null ? 1 : b.path === null ? -1 : a.path.localeCompare(b.path)));
}

/**
 * A folder's name finds the folder and all its monitors. Otherwise a monitor is
 * found by its name or address. A heartbeat's address is a secret, so never by that.
 */
export function findInGroups(groups: readonly FolderGroup[], search: string): FolderGroup[] {
  const words = search.trim().toLowerCase();
  if (!words) return [...groups];
  return groups.flatMap((g) => {
    if (g.path?.toLowerCase().includes(words)) return [g];
    const checks = g.checks.filter((c) => `${nameOf(c)} ${addressOf(c) ?? ""}`.toLowerCase().includes(words));
    return checks.length ? [{ ...g, checks }] : [];
  });
}
