// The email alert settings as a public API client sees them, and what a change
// of `events` must write so that it changes the mail. Pure.
//
// Follows the precedence in email-gate.ts: in 'all' mode the sender reads
// checkFilter.defaultEvents before the top-level `events`, and the app always
// saves defaultEvents.
import type { EmailSettings, WebhookEvent } from "./types";
import { normalizeEventList } from "./webhook-events";

type Override = { enabled?: boolean; events?: WebhookEvent[]; recipients?: string[] };

/**
 * The events an email list can hold. The DNS record events are for webhooks:
 * mail about a DNS change follows website_down, so a list naming them would
 * look configured and change nothing.
 */
export function emailEventList(events: unknown): WebhookEvent[] {
  return normalizeEventList(events).filter((event) => !event.startsWith('dns_'));
}

/** The event list in force for a check with no list of its own. */
function eventsInForce(settings: EmailSettings): WebhookEvent[] {
  const filter = settings.checkFilter;
  return (filter?.mode === 'all' ? filter.defaultEvents : undefined) ?? settings.events ?? [];
}

function overrideView(entry: Override, settings: EmailSettings) {
  return {
    // null: no switch of its own, so it follows the account settings.
    enabled: typeof entry.enabled === 'boolean' ? entry.enabled : null,
    // What is sent, not what is stored: a list without a switch is not used.
    events: entry.enabled === true
      ? entry.events ?? settings.events ?? []
      : entry.enabled === false || settings.checkFilter?.mode !== 'all' ? [] : eventsInForce(settings),
    // Mailed on top of the account's recipients.
    extraRecipients: entry.recipients ?? [],
  };
}

export function emailScopeView(settings: EmailSettings) {
  const checks = Object.entries((settings.perCheck ?? {}) as Record<string, Override>);
  const folders = Object.entries((settings.perFolder ?? {}) as Record<string, Override>);
  return {
    events: eventsInForce(settings),
    // 'selected_checks': only checks and folders switched on below get mail.
    appliesTo: settings.checkFilter?.mode === 'all' ? 'all_checks' as const : 'selected_checks' as const,
    overrides: {
      checks: checks.map(([checkId, entry]) => ({ checkId, ...overrideView(entry, settings) })),
      folders: folders.map(([folder, entry]) => ({ folder, ...overrideView(entry, settings) })),
    },
  };
}

/** Said after a change, so "saved" is not read as "every check sends mail". */
export function emailScopeNotice(settings: EmailSettings): string | null {
  if (settings.checkFilter?.mode === 'all') return null;
  return 'Email alerts on this account are limited to selected checks and folders, listed under overrides. ' +
    'Other checks send no email. The owner can change this under Emails in the app.';
}

/** The fields that change `events`: also the list the sender reads, when the account has one. */
export function emailEventsUpdate(
  events: WebhookEvent[],
  existing: EmailSettings | null,
): { events: WebhookEvent[]; checkFilter?: { defaultEvents: WebhookEvent[] } } {
  return {
    events,
    // Merged into the stored filter, so its mode stays.
    ...(existing?.checkFilter?.defaultEvents ? { checkFilter: { defaultEvents: events } } : {}),
  };
}
