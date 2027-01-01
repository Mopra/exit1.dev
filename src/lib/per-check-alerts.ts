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
 * Stored entries as the pages should show them: what is really sent. An entry with
 * no `enabled` does not decide anything in 'all' mode. The default types go out
 * (eventListAllowsCheck in functions/src/email-gate.ts), so those show as on, and
 * the next click saves that whole visible list with `enabled: true`. In 'include'
 * mode such an entry sends nothing and stays as it is. Returns the same object when
 * nothing changes.
 */
export const showSentEvents = <T extends {
  events?: WebhookEvent[];
  perCheck?: Record<string, PerCheckEntry>;
  checkFilter?: { mode?: string; defaultEvents?: WebhookEvent[] };
}>(settings: T): T => {
  if (settings.checkFilter?.mode !== 'all' || !settings.perCheck) return settings;
  const sent = settings.checkFilter.defaultEvents ?? settings.events ?? [];
  if (sent.length === 0) return settings;
  const perCheck = { ...settings.perCheck };
  let changed = false;
  for (const [id, entry] of Object.entries(perCheck)) {
    if (entry.enabled !== undefined) continue;
    perCheck[id] = { ...entry, enabled: true, events: [...sent] };
    changed = true;
  }
  return changed ? { ...settings, perCheck } : settings;
};
