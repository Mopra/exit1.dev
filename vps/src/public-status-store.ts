/**
 * What the public status feature keeps outside memory: a small state file on
 * the box, and the lookup of which check owners may publish pages.
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import type { Firestore } from '@google-cloud/firestore';
import type { PublicLabel, SlugState, SlugStates } from './public-status.js';

const LABELS: readonly string[] = ['online', 'offline', 'unknown', 'maintenance'];
const isLabel = (v: unknown): v is PublicLabel => typeof v === 'string' && LABELS.includes(v);
const timeOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function serializeStates(states: SlugStates): string {
  return JSON.stringify({ version: 1, slugs: Object.fromEntries(states) });
}

/** Null when the text is not a state file. A broken entry is dropped alone. */
export function parseStates(text: string): Map<string, SlugState> | null {
  let slugs: unknown;
  try {
    const doc = JSON.parse(text) as { version?: unknown; slugs?: unknown } | null;
    if (doc?.version !== 1) return null;
    slugs = doc.slugs;
  } catch {
    return null;
  }
  if (!slugs || typeof slugs !== 'object') return null;
  const out = new Map<string, SlugState>();
  for (const [slug, raw] of Object.entries(slugs as Record<string, Partial<SlugState> | null>)) {
    if (!raw || !isLabel(raw.label) || !isLabel(raw.page) || !isLabel(raw.hub)) continue;
    out.set(slug, {
      label: raw.label,
      since: timeOrNull(raw.since),
      page: raw.page,
      hub: raw.hub,
      pageOwed: raw.pageOwed === true,
      hubOwed: raw.hubOwed === true,
      ackedAt: timeOrNull(raw.ackedAt),
      goneAt: timeOrNull(raw.goneAt),
      refusedInRun: raw.refusedInRun === true,
      realFailures: timeOrNull(raw.realFailures) ?? 0,
      followUpAt: timeOrNull(raw.followUpAt),
    });
  }
  return out;
}

export interface StateFile {
  /** Null on the first ever run, or when the file can not be used. */
  load(): Promise<Map<string, SlugState> | null>;
  save(states: SlugStates): Promise<void>;
}

export function createStateFile(path: string): StateFile {
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error(`[public-status] can not read ${path}, starting fresh:`, err);
        }
        return null;
      }
      const states = parseStates(text);
      if (!states) console.error(`[public-status] ${path} is not a valid state file, starting fresh`);
      return states;
    },
    async save(states) {
      await writeFile(`${path}.tmp`, serializeStates(states));
      await rename(`${path}.tmp`, path);
    },
  };
}

/**
 * The owners among `userIds` whose users doc has `admin: true`. The `public`
 * flag alone is not proof that a check may be shown: same backstop as
 * loadAdminOwners in functions/src/public-monitors.ts.
 */
export async function loadAdminOwners(firestore: Firestore, userIds: readonly string[]): Promise<Set<string>> {
  const admins = new Set<string>();
  if (!userIds.length) return admins;
  const snaps = await firestore.getAll(...userIds.map((uid) => firestore.collection('users').doc(uid)));
  for (const snap of snaps) {
    if (snap.exists && snap.data()?.admin === true) admins.add(snap.id);
  }
  return admins;
}
