// Callables that look up the tier in Clerk must bind both Clerk keys. Without
// them the lookup fails in production and the caller is judged by an old tier.
import test from "node:test";
import assert from "node:assert/strict";
import { installFakeClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const checks = require("../checks") as typeof import("../checks");
const email = require("../email") as typeof import("../email");
const logNotes = require("../log-notes") as typeof import("../log-notes");
const sms = require("../sms") as typeof import("../sms");
const webhooks = require("../webhooks") as typeof import("../webhooks");
/* eslint-enable @typescript-eslint/no-require-imports */

const boundSecrets = (fn: unknown): string[] =>
  ((fn as { __endpoint: { secretEnvironmentVariables?: { key: string }[] } }).__endpoint.secretEnvironmentVariables ?? [])
    .map((secret) => secret.key);

const CALLABLES: Record<string, unknown> = {
  updateEmailPerFolder: email.updateEmailPerFolder,
  addLogNote: logNotes.addLogNote,
  updateLogNote: logNotes.updateLogNote,
  sendTestSms: sms.sendTestSms,
  saveWebhookSettings: webhooks.saveWebhookSettings,
  updateWebhookSettings: webhooks.updateWebhookSettings,
  toggleMaintenanceMode: checks.toggleMaintenanceMode,
  scheduleMaintenanceWindow: checks.scheduleMaintenanceWindow,
  setRecurringMaintenance: checks.setRecurringMaintenance,
};

for (const [name, fn] of Object.entries(CALLABLES)) {
  test(`${name} binds both Clerk keys`, () => {
    const bound = boundSecrets(fn);
    assert.ok(bound.includes("CLERK_SECRET_KEY_PROD"), `${name} binds ${bound.join(", ") || "nothing"}`);
    assert.ok(bound.includes("CLERK_SECRET_KEY_DEV"), `${name} binds ${bound.join(", ") || "nothing"}`);
  });
}

test("sendTestSms keeps its Twilio and WhatsApp secrets", () => {
  const bound = boundSecrets(sms.sendTestSms);
  assert.equal(bound.filter((key) => /^(TWILIO|WHATSAPP)_/.test(key)).length, 6);
});
