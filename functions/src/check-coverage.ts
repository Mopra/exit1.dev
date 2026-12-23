/**
 * Which channels tell someone when this check goes down?
 *
 * The one place that answers it, per check. Pure: no firestore, no
 * firebase-admin. The coverage sweep (alert-coverage.ts) and the app
 * (src/hooks/useAlertCoverage.ts imports this very file) both call it, so the
 * app cannot promise an alert the delivery path would not send.
 *
 * Judge coverage per CHECK. The sweep's notice only goes to accounts where no
 * check at all has a channel, so an account with email on for four checks out of
 * five never heard about the fifth. One such site was down for 11 days unseen.
 */
import {
  collectRecipients,
  eventAllowedForCheck,
  getGlobalRecipients,
  resolveFolderEntry,
  type GateCheck,
  type GateSettings,
} from "./email-gate";
import { isSmsDestinationAllowed } from "./sms-countries";
import { getWhatsAppRecipients } from "./whatsapp-countries";
import { normalizeEventList } from "./webhook-events";
import type { WebhookEvent, WebhookSettings } from "./types";

type WebhookGate = Pick<WebhookSettings, "events" | "checkFilter">;

/** The SMS settings doc also carries the WhatsApp numbers. */
export type TextGateSettings = GateSettings & {
  whatsappRecipients?: string[];
  whatsappOptInAt?: number;
};

export interface CoverageSources {
  email: GateSettings | null | undefined;
  sms: TextGateSettings | null | undefined;
  /** `smsAlerts` of the account's plan. Without it a filled-in doc sends nothing. */
  smsAllowed: boolean;
  /** Enabled webhooks only. Slack, Discord, Teams, Telegram and the rest are all webhooks. */
  webhooks: WebhookGate[];
}

export interface CheckChannels {
  email: boolean;
  /** SMS or WhatsApp. */
  text: boolean;
  webhook: boolean;
}

export function webhookAppliesToCheck(
  webhook: Pick<WebhookSettings, "checkFilter">,
  checkId: string,
  checkFolder?: string | null,
): boolean {
  const filter = webhook.checkFilter;
  if (!filter || filter.mode !== "include") return true;
  // Match by explicit check ID
  if (Array.isArray(filter.checkIds) && filter.checkIds.includes(checkId)) return true;
  // Match by folder path (exact match or child folder)
  if (checkFolder && Array.isArray(filter.folderPaths)) {
    return filter.folderPaths.some((fp) => checkFolder === fp || checkFolder.startsWith(fp + "/"));
  }
  return false;
}

export function filterWebhooksForEvent<T extends WebhookGate>(
  webhooks: T[] | undefined,
  eventType: WebhookEvent,
  checkId: string,
  checkFolder?: string | null,
): T[] {
  return (webhooks ?? []).filter((webhook) =>
    normalizeEventList(webhook.events).includes(eventType)
    && webhookAppliesToCheck(webhook, checkId, checkFolder));
}

/** Only the numbers a text would really go to: allowed countries, plus opted-in WhatsApp. */
const reachableNumbers = (sms: TextGateSettings): string[] => [
  ...getGlobalRecipients(sms).filter(isSmsDestinationAllowed),
  ...getWhatsAppRecipients(sms),
];

function textReaches(sms: TextGateSettings, check: GateCheck, event: WebhookEvent): boolean {
  const recipients = reachableNumbers(sms);
  // Texts go to the account's numbers only, so numbers on an override do not count.
  return recipients.length > 0 && eventAllowedForCheck({ ...sms, recipients }, check, event);
}

export function channelsForCheck(
  check: GateCheck,
  sources: CoverageSources,
  event: WebhookEvent = "website_down",
): CheckChannels {
  return {
    email: eventAllowedForCheck(sources.email, check, event),
    text: sources.smsAllowed && !!sources.sms && textReaches(sources.sms, check, event),
    webhook: filterWebhooksForEvent(sources.webhooks, event, check.id, check.folder).length > 0,
  };
}

export const tellsSomeone = (c: CheckChannels): boolean => c.email || c.text || c.webhook;

/**
 * Ids of the running checks that can go down with no one told. Paused checks are
 * not watched, and domain-only checks never go down (their expiry mail has its
 * own rules), so neither is listed.
 */
export function silentCheckIds(
  checks: Array<GateCheck & { disabled?: boolean; type?: string }>,
  sources: CoverageSources,
): string[] {
  return checks
    .filter((c) => c.disabled !== true && c.type !== "domain")
    .filter((c) => !tellsSomeone(channelsForCheck(c, sources)))
    .map((c) => c.id);
}

// ----------------------------------------------------------------------------
// Turning email on
// ----------------------------------------------------------------------------

export interface EmailAlertsPlan {
  /** Payload for saveEmailSettings, or null when the saved settings already work. */
  save: {
    recipients: string[];
    enabled: true;
    events: WebhookEvent[];
    checkFilter?: { mode: "all" | "include"; defaultEvents: WebhookEvent[] };
  } | null;
  /**
   * Payload rows for bulkUpdateEmailPerCheck. Send these BEFORE `save`: until the
   * account's email is on they do nothing, so a half-finished click mails no one.
   */
  perCheck: Array<{ checkId: string; enabled: boolean; events?: WebhookEvent[] }>;
}

const withDown = (events: WebhookEvent[] | undefined, defaults: WebhookEvent[]): WebhookEvent[] => {
  if (!events?.length) return defaults;
  return events.includes("website_down") ? events : ["website_down", ...events];
};

/** The events a check would email about once it is on, before it has a list of its own. */
function inheritedEvents(settings: GateSettings, check: GateCheck): WebhookEvent[] | undefined {
  const own = settings.perCheck?.[check.id];
  if (own) return own.events ?? settings.events;
  const folder = resolveFolderEntry(settings, check.folder);
  if (folder) return folder.events ?? settings.events;
  if (settings.checkFilter?.mode === "all") return settings.checkFilter.defaultEvents ?? settings.events;
  return settings.events;
}

/**
 * The smallest settings change after which every target emails someone on down.
 * Only the targets are switched on: a check left off on purpose stays off, and so
 * does one that was ticked while the account's email was off as a whole.
 *
 * Returns null when there is no address to send to.
 */
export function planEmailAlertsOn(
  settings: GateSettings | null,
  targets: GateCheck[],
  opts: {
    /** Used only when the settings hold no address for a target. */
    fallbackRecipient: string;
    defaultEvents: WebhookEvent[];
    /**
     * The account's other checks, which must send no more than they do now. Empty
     * means the targets are all there is, so checks added later should be on too.
     */
    others: GateCheck[];
  },
): EmailAlertsPlan | null {
  const isOn = (s: GateSettings | null, c: GateCheck) => eventAllowedForCheck(s, c, "website_down");
  const missing = targets.filter((c) => !isOn(settings, c));
  if (missing.length === 0) return { save: null, perCheck: [] };

  const off = !settings || settings.enabled === false;
  const noAddress = missing.some((c) => collectRecipients(settings ?? {}, c).length === 0);

  // Someone who chose "selected checks only" keeps that choice.
  const coverLater = opts.others.length === 0 && settings?.checkFilter?.mode !== "include";

  let save: EmailAlertsPlan["save"] = null;
  if (off || noAddress) {
    const saved = getGlobalRecipients(settings ?? {}).map((r) => r.trim()).filter(Boolean);
    const recipients = saved.length > 0 ? saved : [opts.fallbackRecipient.trim()].filter(Boolean);
    if (recipients.length === 0) return null;
    const events = withDown(settings?.events, opts.defaultEvents);
    save = {
      recipients,
      enabled: true,
      events,
      // Settings that were off must not come back on for checks nobody asked about.
      ...(off ? { checkFilter: { mode: coverLater ? "all" : "include", defaultEvents: events } } : {}),
    };
  }

  const next: GateSettings = { ...settings, ...save };
  const perCheck: EmailAlertsPlan["perCheck"] = missing
    .filter((c) => !isOn(next, c))
    .map((c) => {
      const events = withDown(inheritedEvents(settings ?? {}, c), opts.defaultEvents);
      // With no list on its row the check gets the account's, so a list is sent
      // only when that would differ from what the check should have.
      const without = next.perCheck?.[c.id]?.events ?? next.events ?? [];
      const same = without.length === events.length && events.every((e) => without.includes(e));
      return { checkId: c.id, enabled: true, ...(same ? {} : { events }) };
    });

  // Turning the account's email on, or giving it an address, would also wake
  // checks nobody asked about: ones ticked before there was an address.
  if (save) {
    const events = [...new Set([
      ...save.events,
      ...Object.values(settings?.perCheck ?? {}).flatMap((e) => e.events ?? []),
      ...Object.values(settings?.perFolder ?? {}).flatMap((e) => e.events ?? []),
    ])];
    for (const c of opts.others) {
      const woken = events.some((e) => !eventAllowedForCheck(settings, c, e) && eventAllowedForCheck(next, c, e));
      if (woken) perCheck.push({ checkId: c.id, enabled: false });
    }
  }

  return { save, perCheck };
}
