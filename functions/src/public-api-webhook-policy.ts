// What a webhook created through the public API must hold before it is saved.
// Pure: takes the request fields, returns the type and headers to store or the
// reason to refuse. The rule: a webhook that can never deliver is not accepted.
import { extractPagerDutyRoutingKey } from "./alert-incident";
import { extractPushoverCredentials } from "./alert-pushover";
import { isTeamsUrl } from "./webhook-events";

export const VALID_WEBHOOK_TYPES = ['slack', 'discord', 'teams', 'pumble', 'pagerduty', 'opsgenie', 'pushover', 'generic'];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const isHost = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** The platform a URL belongs to, or 'generic'. Looks at the host only. */
export function inferWebhookType(url: string): string {
  const host = hostOf(url);
  if (isHost(host, 'hooks.slack.com')) return 'slack';
  if (isHost(host, 'pumble.com')) return 'pumble';
  if (isHost(host, 'discord.com') || isHost(host, 'discordapp.com')) return 'discord';
  if (isTeamsUrl(url)) return 'teams';
  if (isHost(host, 'pagerduty.com')) return 'pagerduty';
  if (isHost(host, 'opsgenie.com')) return 'opsgenie';
  if (isHost(host, 'pushover.net')) return 'pushover';
  return 'generic';
}

// These three refuse plain JSON, so 'generic' on their address never delivers.
const NEEDS_OWN_FORMAT = new Set(['pagerduty', 'opsgenie', 'pushover']);

export type WebhookTarget = { webhookType: string; headers: Record<string, string> } | { error: string };

/** The type and headers to store for a new webhook, or why it is refused. */
export function resolveWebhookTarget(input: { url: string; webhookType?: string; apiKey?: unknown }): WebhookTarget {
  const inferred = inferWebhookType(input.url);
  const webhookType = !input.webhookType || (input.webhookType === 'generic' && NEEDS_OWN_FORMAT.has(inferred))
    ? inferred
    : input.webhookType;

  if (input.apiKey !== undefined && input.apiKey !== null && webhookType !== 'opsgenie') {
    return { error: 'apiKey is only used for opsgenie webhooks' };
  }
  if (webhookType === 'pagerduty' && !extractPagerDutyRoutingKey(input.url)) {
    return { error: 'A PagerDuty webhook needs its integration key in the URL: https://events.pagerduty.com/v2/enqueue?routing_key=YOUR_KEY' };
  }
  if (webhookType === 'pushover' && !extractPushoverCredentials(input.url)) {
    return { error: 'A Pushover webhook needs both keys in the URL: https://api.pushover.net/1/messages.json?token=APP_TOKEN&user=USER_KEY' };
  }
  if (webhookType === 'opsgenie') {
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(apiKey)) {
      return { error: 'An Opsgenie webhook needs your Opsgenie API key in the apiKey field. You can also add it in the dashboard: https://app.exit1.dev/integrations' };
    }
    return { webhookType, headers: { Authorization: `GenieKey ${apiKey}` } };
  }
  return { webhookType, headers: {} };
}
