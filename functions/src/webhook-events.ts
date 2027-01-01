import type { WebhookEvent } from './types';

const KNOWN_EVENTS: readonly WebhookEvent[] = [
  'website_down',
  'website_up',
  'website_error',
  'ssl_error',
  'ssl_warning',
  'domain_expiring',
  'domain_expired',
  'domain_renewed',
  // No dns_resolution_failed: a failed lookup takes the check down, and that
  // is website_down on every channel.
  'dns_record_changed',
  'dns_record_missing',
] as const;

const DNS_RECORD_EVENTS: readonly WebhookEvent[] = ['dns_record_changed', 'dns_record_missing'];

export const DNS_EVENTS_NEED_PAID_PLAN = 'DNS record alerts come with the paid plans, like DNS checks.';

/** True when `next` asks for a DNS event the webhook does not have yet. */
export const addsDnsEvents = (next: readonly WebhookEvent[], stored: readonly WebhookEvent[] = []): boolean =>
  next.some((event) => DNS_RECORD_EVENTS.includes(event) && !stored.includes(event));

// The old connector, the old workflow address and, since late 2025, the Power
// Platform address every new Teams workflow gets.
const TEAMS_HOSTS = ['webhook.office.com', 'logic.azure.com', 'api.powerplatform.com'];

/** Is this the address of a Microsoft Teams webhook? Looks at the host only. */
export function isTeamsUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return TEAMS_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

const FALLBACK_MAP: Record<string, WebhookEvent> = {
  down: 'website_down',
  outage: 'website_down',
  offline: 'website_down',
  websitedown: 'website_down',
  site_down: 'website_down',
  up: 'website_up',
  recovery: 'website_up',
  online: 'website_up',
  websiteup: 'website_up',
  site_up: 'website_up',
  error: 'website_error',
  issue: 'website_error',
  problem: 'website_error',
  websiteerror: 'website_error',
  sslerror: 'ssl_error',
  certificateerror: 'ssl_error',
  certerror: 'ssl_error',
  sslexpired: 'ssl_error',
  sslwarning: 'ssl_warning',
  certificatewarning: 'ssl_warning',
  certwarning: 'ssl_warning',
  sslexpiring: 'ssl_warning',
  domainexpiring: 'domain_expiring',
  domainexpired: 'domain_expired',
  domainrenewed: 'domain_renewed',
};

const normalizeKey = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '') // drop separators for legacy labels like "Website Down"
    .replace(/[^a-z0-9]/g, '');

/**
 * Normalize a single webhook event value to the canonical enum used by the system.
 * Returns null if the value can't be mapped to a known event.
 */
export function normalizeEventValue(value?: string | null): WebhookEvent | null {
  if (!value) return null;

  // Already a canonical value
  if ((KNOWN_EVENTS as readonly string[]).includes(value as WebhookEvent)) {
    return value as WebhookEvent;
  }

  const key = normalizeKey(value);
  if (!key) return null;

  if (FALLBACK_MAP[key]) {
    return FALLBACK_MAP[key];
  }

  return null;
}

/**
 * Normalize an arbitrary array of event strings into canonical enum values.
 */
export function normalizeEventList(events: unknown): WebhookEvent[] {
  if (!Array.isArray(events)) {
    return [];
  }

  const deduped = new Set<WebhookEvent>();
  for (const raw of events) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeEventValue(raw);
    if (normalized) {
      deduped.add(normalized);
    }
  }

  return Array.from(deduped);
}

/**
 * Normalize a checkFilter object from untrusted request data.
 * Validates that defaultEvents are known webhook events.
 */
export function normalizeCheckFilter(value: unknown): { mode: 'all' | 'include'; defaultEvents?: WebhookEvent[] } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as { mode?: unknown; defaultEvents?: unknown };
  const mode = raw.mode === 'all' ? 'all' as const : 'include' as const;
  const defaultEvents = Array.isArray(raw.defaultEvents)
    ? raw.defaultEvents
        .filter((e): e is string => typeof e === 'string')
        .map(e => normalizeEventValue(e))
        .filter((e): e is WebhookEvent => e !== null)
    : undefined;
  return { mode, ...(defaultEvents && defaultEvents.length > 0 ? { defaultEvents } : {}) };
}

