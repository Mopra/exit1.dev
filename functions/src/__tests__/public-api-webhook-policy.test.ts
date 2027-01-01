import test from "node:test";
import assert from "node:assert/strict";

import { inferWebhookType, resolveWebhookTarget } from "../public-api-webhook-policy";

test("the platform is read from the host", () => {
  const cases: Record<string, string> = {
    "https://hooks.slack.com/services/T/B/x": "slack",
    "https://api.pumble.com/workspaces/x": "pumble",
    "https://hooks.pumble.com/x": "pumble",
    "https://discord.com/api/webhooks/1/x": "discord",
    "https://ptb.discord.com/api/webhooks/1/x": "discord",
    "https://discordapp.com/api/webhooks/1/x": "discord",
    "https://acme.webhook.office.com/webhookb2/x": "teams",
    "https://prod-12.westeurope.logic.azure.com/workflows/x": "teams",
    "https://default1234.56.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/x": "teams",
    "https://events.pagerduty.com/v2/enqueue?routing_key=k": "pagerduty",
    "https://events.eu.pagerduty.com/v2/enqueue?routing_key=k": "pagerduty",
    "https://api.eu.opsgenie.com/v2/alerts": "opsgenie",
    "https://api.pushover.net/1/messages.json": "pushover",
    "https://example.com/hook": "generic",
    // Only the host counts.
    "https://example.com/?next=discord.com": "generic",
    "https://notdiscord.com/x": "generic",
    "not a url": "generic",
  };
  for (const [url, type] of Object.entries(cases)) assert.equal(inferWebhookType(url), type, url);
});

test("a type the caller names wins, except generic on an address that refuses plain JSON", () => {
  assert.deepEqual(resolveWebhookTarget({ url: "https://chat.example.com/hooks/x", webhookType: "slack" }), { webhookType: "slack", headers: {} });
  const flow = "https://x.01.environment.api.powerplatform.com/powerautomate/x";
  assert.deepEqual(resolveWebhookTarget({ url: flow, webhookType: "generic" }), { webhookType: "generic", headers: {} });
  assert.deepEqual(
    resolveWebhookTarget({ url: "https://events.pagerduty.com/v2/enqueue?routing_key=k", webhookType: "generic" }),
    { webhookType: "pagerduty", headers: {} },
  );
});

test("PagerDuty and Pushover without their keys are refused, with or without a type", () => {
  const pd = "https://events.pagerduty.com/v2/enqueue";
  const po = "https://api.pushover.net/1/messages.json";
  for (const webhookType of [undefined, "generic", "pagerduty"]) {
    assert.match((resolveWebhookTarget({ url: pd, webhookType }) as { error: string }).error, /routing_key/);
  }
  for (const url of [po, `${po}?token=t`, `${po}?user=u`]) {
    assert.match((resolveWebhookTarget({ url }) as { error: string }).error, /token=APP_TOKEN&user=USER_KEY/);
  }
  assert.deepEqual(resolveWebhookTarget({ url: `${po}?token=t&user=u` }), { webhookType: "pushover", headers: {} });
});

test("Opsgenie is accepted with its API key only, stored as the header it needs", () => {
  const url = "https://api.opsgenie.com/v2/alerts";
  for (const apiKey of [undefined, "", 5, "a b", "x\r\nHost: y"]) {
    assert.match((resolveWebhookTarget({ url, apiKey }) as { error: string }).error, /apiKey/);
  }
  assert.deepEqual(resolveWebhookTarget({ url, apiKey: " abc-123 " }), {
    webhookType: "opsgenie", headers: { Authorization: "GenieKey abc-123" },
  });
  // Not silently dropped on other types.
  assert.ok("error" in resolveWebhookTarget({ url: "https://example.com/h", apiKey: "abc" }));
});
