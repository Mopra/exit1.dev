import type { WebhookEvent } from '../api/types';

export type PerCheckEntry = { enabled?: boolean; events?: WebhookEvent[]; recipients?: string[] };

/**
 * What to save when someone changes the alert types of one check. The check was
 * on when they did it (an off row turns the check on first), so that is saved
 * with the list. A list alone does not say whether the check is on.
 */
export const perCheckEventsUpdate = (
  entry: PerCheckEntry | undefined,
  events: WebhookEvent[],
): { events: WebhookEvent[]; enabled?: true } =>
  entry?.enabled === false ? { events } : { events, enabled: true };

/**
 * Stored entries as the pages should show them. Older saves left `events` with no
 * `enabled`. In 'all' mode the alert code sends exactly those events
 * (eventListAllowsCheck in functions/src/email-gate.ts), so the check is on. In
 * 'include' mode it sends nothing, and the entry stays as it is. Returns the same
 * object when nothing changes.
 */
export const showOwnEventsAsOn = <T extends { perCheck?: Record<string, PerCheckEntry>; checkFilter?: { mode?: string } }>(
  settings: T,
): T => {
  if (settings.checkFilter?.mode !== 'all' || !settings.perCheck) return settings;
  const perCheck = { ...settings.perCheck };
  let changed = false;
  for (const [id, entry] of Object.entries(perCheck)) {
    if (entry.enabled !== undefined || !entry.events?.length) continue;
    perCheck[id] = { ...entry, enabled: true };
    changed = true;
  }
  return changed ? { ...settings, perCheck } : settings;
};
