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
function reachableTextSettings(sms: TextGateSettings): GateSettings {
  return {
    ...sms,
    recipient: undefined,
    recipients: [
      ...getGlobalRecipients(sms).filter(isSmsDestinationAllowed),
      ...getWhatsAppRecipients(sms),
    ],
  };
}

export function channelsForCheck(
  check: GateCheck,
  sources: CoverageSources,
  event: WebhookEvent = "website_down",
): CheckChannels {
  return {
    email: eventAllowedForCheck(sources.email, check, event),
    text: sources.smsAllowed && !!sources.sms
      && eventAllowedForCheck(reachableTextSettings(sources.sms), check, event),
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
  /** Payload rows for bulkUpdateEmailPerCheck. */
  perCheck: Array<{ checkId: string; enabled: true; events?: WebhookEvent[] }>;
}

const withDown = (events: WebhookEvent[] | undefined, defaults: WebhookEvent[]): WebhookEvent[] => {
  if (!events?.length) return defaults;
  return events.includes("website_down") ? events : ["website_down", ...events];
};

/**
 * The smallest settings change after which every target emails someone on down.
 * Only the targets are switched on: a check left off on purpose stays off.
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
    /** The targets are every check the account runs, so checks added later should be on too. */
    isEveryCheck: boolean;
  },
): EmailAlertsPlan | null {
  const isOn = (s: GateSettings | null, c: GateCheck) => eventAllowedForCheck(s, c, "website_down");
  const missing = targets.filter((c) => !isOn(settings, c));
  if (missing.length === 0) return { save: null, perCheck: [] };

  const off = !settings || settings.enabled === false;
  const noAddress = missing.some((c) => collectRecipients(settings ?? {}, c).length === 0);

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
      ...(off ? { checkFilter: { mode: opts.isEveryCheck ? "all" : "include", defaultEvents: events } } : {}),
    };
  }

  const next: GateSettings = { ...settings, ...save };
  const perCheck = missing
    .filter((c) => !isOn(next, c))
    .map((c) => {
      const own = next.perCheck?.[c.id]?.events;
      const events = withDown(own ?? next.events, opts.defaultEvents);
      // Sent only when the list in force leaves Down out.
      return (own ?? next.events ?? []).includes("website_down")
        ? { checkId: c.id, enabled: true as const }
        : { checkId: c.id, enabled: true as const, events };
    });

  return { save, perCheck };
}
