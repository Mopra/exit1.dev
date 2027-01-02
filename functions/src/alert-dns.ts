import * as logger from "firebase-functions/logger";
import { CheckSeverity, Website, WebhookEvent, WebhookSettings, DnsChange, EmailSettings } from "./types";
import { firestore } from "./init";
import { getEmailRecipientsForCheck } from "./alert-helpers";
import { eventListAllowsCheck } from "./email-gate";
import { deliverEmailAlert, capEmailRecipients, sendDnsChangeEmail } from "./alert-email";
import {
  DISCORD_NO_MENTIONS,
  dispatchPayloadWebhooks,
  escapeSlack,
  isTelegramChatLinked,
  lateNote,
  postWebhook,
  registerPayloadWebhookSender,
  TELEGRAM_UNLINKED_ERROR,
} from "./alert-webhook";
import { filterWebhooksForEvent } from "./check-coverage";
import { listEnabledWebhooksForAccount } from "./webhooks-repo";
import { isTeamsUrl } from "./webhook-events";
import {
  PAGERDUTY_EVENTS_URL,
  buildPagerDutyEnvelope,
  extractPagerDutyRoutingKey,
  buildOpsgenieDelivery,
  getIncidentDedupKey,
  mapEventToPagerDuty,
  mapEventToOpsgenie,
} from "./alert-incident";
import {
  PUSHOVER_API_URL,
  buildPushoverFormBody,
  extractPushoverCredentials,
  mapEventToPushoverPriority,
} from "./alert-pushover";
import { sendTelegramAlert } from "./alert-telegram";
import { guardedFetch } from "./guarded-fetch";

interface DnsAlertPayload {
  event: WebhookEvent;
  checkId: string;
  checkName: string;
  checkSeverity?: CheckSeverity;
  domain: string;
  changes: DnsChange[];
  timestamp: number;
}

/**
 * The records of a DNS check changed. A lookup that fails is not reported here:
 * it takes the check down, and that is website_down on every channel.
 */
export async function triggerDnsRecordAlert(
  check: Website,
  changes: DnsChange[],
): Promise<void> {
  if (check.agentUnclaimed) return; // see Website.agentUnclaimed
  const hasMissing = changes.some(c => c.changeType === 'missing');
  const event: WebhookEvent = hasMissing ? 'dns_record_missing' : 'dns_record_changed';

  const payload: DnsAlertPayload = {
    event,
    checkId: check.id,
    checkName: check.name,
    ...(check.severity != null ? { checkSeverity: check.severity } : {}),
    domain: check.url,
    changes,
    timestamp: Date.now(),
  };

  await dispatchDnsWebhooks(check, event, payload);
  await dispatchDnsEmail(check, event, changes);

  logger.info(`DNS record alert sent for ${check.url}`, {
    checkId: check.id, event, changesCount: changes.length,
  });
}

/**
 * Email a DNS record-change alert to the check's recipients.
 *
 * DNS checks have no dedicated DNS event in the email-settings UI, so a
 * record-change email rides the check's existing `website_down` subscription:
 * if the user gets outage emails for this check, they also get DNS-change
 * emails. Gating is the same rule as the status-alert emails:
 * eventListAllowsCheck in email-gate.ts. Throttle/budget guards come from
 * deliverEmailAlert, keyed on the DNS event so they bucket separately from
 * outage emails.
 */
async function dispatchDnsEmail(
  check: Website,
  event: WebhookEvent,
  changes: DnsChange[],
): Promise<void> {
  try {
    const emailDoc = await firestore.collection('emailSettings').doc(check.userId).get();
    if (!emailDoc.exists) return;

    const emailSettings = emailDoc.data() as EmailSettings;
    const emailRecipients = getEmailRecipientsForCheck(emailSettings, check.id, check.folder);
    if (emailSettings.enabled === false || emailRecipients.length === 0) return;

    const GATE_EVENT: WebhookEvent = 'website_down';
    if (!eventListAllowsCheck(emailSettings, { id: check.id, folder: check.folder }, GATE_EVENT)) return;

    const emailFormat = emailSettings.emailFormat || 'html';
    await deliverEmailAlert({
      website: check,
      eventType: event,
      send: async () => {
        // One alert must not mail an unbounded list: hard per-alert ceiling
        // (same rule as the status and SSL alerts in alert.ts).
        const budgeted = capEmailRecipients(check, emailRecipients);
        // Space sends to stay under the provider's rate limit (matches alert.ts).
        for (let i = 0; i < budgeted.length; i++) {
          if (i > 0) await new Promise(resolve => setTimeout(resolve, 600));
          await sendDnsChangeEmail(budgeted[i], check, changes, event, emailFormat);
        }
      },
    });
  } catch (err) {
    logger.error('Failed to dispatch DNS alert email', {
      checkId: check.id, error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * To every webhook that chose this event and covers the check, through the same
 * guards, queue and retries as the status alerts.
 */
async function dispatchDnsWebhooks(check: Website, event: WebhookEvent, payload: DnsAlertPayload): Promise<void> {
  try {
    const rows = await listEnabledWebhooksForAccount(check.userId);
    const webhooks = filterWebhooksForEvent(
      rows.map((row) => ({ ...row.data, id: row.id })), event, check.id, check.folder,
    );
    await dispatchPayloadWebhooks('dns', webhooks, check, event, { ...payload });
  } catch (err) {
    logger.error('Failed to dispatch DNS webhooks', { userId: check.userId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Sends one DNS alert to one webhook. Throws when it was not delivered. */
async function sendDnsWebhook(webhook: WebhookSettings, payload: DnsAlertPayload): Promise<void> {
  if (webhook.webhookType === 'telegram') {
    // Send-time backstop: our bot only messages a chat this account linked.
    if (!(await isTelegramChatLinked(webhook.userId, webhook.url))) throw new Error(TELEGRAM_UNLINKED_ERROR);
    await sendTelegramAlert(webhook.url, dnsTitle(payload), messageLines(payload));
    return;
  }
  if (webhook.webhookType === 'pushover') {
    await sendDnsPushover(webhook, payload);
    return;
  }
  const { url, body } = formatDnsWebhookPayload(webhook, payload);
  await postWebhook(webhook, url, body);
}

registerPayloadWebhookSender('dns', (webhook, payload) => sendDnsWebhook(webhook, payload as unknown as DnsAlertPayload));

const dnsTitle = (payload: DnsAlertPayload): string =>
  payload.event === 'dns_record_missing' ? `DNS records missing: ${payload.domain}` : `DNS records changed: ${payload.domain}`;

const changeLine = (c: DnsChange): string =>
  `${c.recordType} (${c.changeType}): ${c.previousValues.join(', ') || '(none)'} → ${c.newValues.join(', ') || '(none)'}`;

/** The changes as plain lines, and when they were seen if this goes out late. */
const messageLines = (payload: DnsAlertPayload): string[] => {
  const late = lateNote(payload.timestamp);
  return [...payload.changes.map(changeLine), ...(late ? [late] : [])];
};

async function sendDnsPushover(webhook: WebhookSettings, payload: DnsAlertPayload): Promise<void> {
  const credentials = extractPushoverCredentials(webhook.url);
  if (!credentials) throw new Error('Pushover webhook URL is missing token or user key');
  const form = buildPushoverFormBody({
    credentials,
    title: dnsTitle(payload),
    message: messageLines(payload).join('\n'),
    priority: mapEventToPushoverPriority(payload.event, credentials.priority ?? 0, payload.checkSeverity),
    timestampSec: Math.floor(payload.timestamp / 1000),
  });
  const response = await guardedFetch(PUSHOVER_API_URL, {
    method: 'POST',
    // Pushover only accepts form-encoded, so Content-Type comes last.
    headers: { ...webhook.headers, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${body || response.statusText}`);
}

/** The request for a webhook that takes JSON. */
function formatDnsWebhookPayload(webhook: WebhookSettings, payload: DnsAlertPayload): { url: string; body: unknown } {
  const { webhookType, url: webhookUrl } = webhook;
  if (webhookType === 'pagerduty') {
    const routingKey = extractPagerDutyRoutingKey(webhookUrl);
    if (!routingKey) throw new Error('PagerDuty webhook URL is missing the routing_key query parameter');
    const { action, severity } = mapEventToPagerDuty(payload.event);
    const late = lateNote(payload.timestamp);
    return {
      url: PAGERDUTY_EVENTS_URL,
      body: buildPagerDutyEnvelope({
        routingKey,
        eventAction: action,
        dedupKey: getIncidentDedupKey(payload.checkId, payload.event),
        summary: dnsTitle(payload),
        severity,
        source: payload.domain,
        timestamp: payload.timestamp,
        customDetails: {
          domain: payload.domain,
          check: payload.checkName,
          ...(late ? { note: late } : {}),
          changes: payload.changes.map(c => ({
            record_type: c.recordType,
            change_type: c.changeType,
            previous: c.previousValues,
            next: c.newValues,
          })),
        },
      }),
    };
  }
  if (webhookType === 'opsgenie') {
    const { priority, isResolve } = mapEventToOpsgenie(payload.event);
    return buildOpsgenieDelivery({
      baseUrl: webhookUrl,
      message: dnsTitle(payload),
      alias: getIncidentDedupKey(payload.checkId, payload.event),
      description: messageLines(payload).join('\n'),
      priority,
      source: 'exit1.dev',
      tags: ['exit1', 'dns'],
      details: { domain: payload.domain, check: payload.checkName },
      isResolve,
    });
  }

  const isPumble = webhookType === 'pumble' || webhookUrl.includes('api.pumble.com') || webhookUrl.includes('hooks.pumble.com');
  if (isPumble) return { url: webhookUrl, body: formatPumble(payload) };
  const isSlack = webhookType === 'slack' || webhookUrl.includes('hooks.slack.com');
  if (isSlack) return { url: webhookUrl, body: formatSlack(payload) };
  const isDiscord = webhookType === 'discord' || webhookUrl.includes('discord.com') || webhookUrl.includes('discordapp.com');
  if (isDiscord) return { url: webhookUrl, body: formatDiscord(payload) };
  if (webhookType === 'teams' || isTeamsUrl(webhookUrl)) return { url: webhookUrl, body: formatTeams(payload) };
  return { url: webhookUrl, body: payload };
}

function formatPumble(payload: DnsAlertPayload): unknown {
  return { text: `⚠️ ${escapeSlack(dnsTitle(payload))}\n${messageLines(payload).map(escapeSlack).join('\n')}` };
}

function formatSlack(payload: DnsAlertPayload): unknown {
  // Record values come from DNS (TXT records are free text), so none of it may
  // reach Slack as markup or a mention.
  const title = escapeSlack(dnsTitle(payload));
  const body = payload.changes.map(c =>
    `*${escapeSlack(c.recordType)}* (${escapeSlack(c.changeType)}): \`${escapeSlack(c.previousValues.join(', ')) || '(none)'}\` → \`${escapeSlack(c.newValues.join(', ')) || '(none)'}\``
  ).concat(lateNote(payload.timestamp) ?? []).join('\n');
  return {
    text: `:warning: ${title}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `:warning: *${title}*\n${body}` } },
    ],
  };
}

function formatDiscord(payload: DnsAlertPayload): unknown {
  return {
    allowed_mentions: DISCORD_NO_MENTIONS,
    embeds: [{
      title: dnsTitle(payload),
      description: payload.changes.map(c =>
        `**${c.recordType}** (${c.changeType}): \`${c.previousValues.join(', ') || '(none)'}\` → \`${c.newValues.join(', ') || '(none)'}\``
      ).concat(lateNote(payload.timestamp) ?? []).join('\n'),
      color: 0xffa500,
      timestamp: new Date(payload.timestamp).toISOString(),
    }],
  };
}

function formatTeams(payload: DnsAlertPayload): unknown {
  const title = `⚠️ ${dnsTitle(payload)}`;
  const late = lateNote(payload.timestamp);
  return {
    type: 'message',
    summary: title,
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard',
        version: '1.4',
        msteams: { width: 'Full' },
        body: [
          {
            type: 'Container',
            style: 'warning',
            items: [{ type: 'TextBlock', text: title, weight: 'Bolder', size: 'Medium', wrap: true }],
          },
          {
            type: 'FactSet',
            facts: [
              { title: 'Check', value: payload.checkName },
              ...payload.changes.map((c) => ({
                title: `${c.recordType} (${c.changeType})`,
                value: `${c.previousValues.join(', ') || '(none)'} → ${c.newValues.join(', ') || '(none)'}`,
              })),
              ...(late ? [{ title: 'Note', value: late }] : []),
            ],
          },
        ],
      },
    }],
  };
}
