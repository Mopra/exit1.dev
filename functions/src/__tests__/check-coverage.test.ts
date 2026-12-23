import test from "node:test";
import assert from "node:assert/strict";

import {
  channelsForCheck,
  planEmailAlertsOn,
  silentCheckIds,
  type CoverageSources,
  type TextGateSettings,
} from "../check-coverage";
import { eventAllowedForCheck, type GateCheck, type GateSettings } from "../email-gate";
import type { WebhookEvent, WebhookSettings } from "../types";

const DEFAULTS: WebhookEvent[] = ["website_down", "website_up", "ssl_error"];
const a: GateCheck = { id: "a", folder: null };
const b: GateCheck = { id: "b", folder: "Clients/Acme" };
const none: CoverageSources = { email: null, sms: null, smsAllowed: true, webhooks: [] };
const hook = (over: Partial<WebhookSettings> = {}) =>
  ({ events: ["website_down"], ...over }) as Pick<WebhookSettings, "events" | "checkFilter">;

/** What most accounts had: an address saved, checks ticked one by one. */
const selectedOnly = (ids: string[]): GateSettings => ({
  enabled: true,
  recipients: ["ops@example.com"],
  events: DEFAULTS,
  checkFilter: { mode: "include" },
  perCheck: Object.fromEntries(ids.map((id) => [id, { enabled: true }])),
});

test("the incident: email on for the other checks does not cover this one", () => {
  const email = selectedOnly(["a", "c", "d", "e"]);
  const checks = ["a", "missed", "c", "d", "e"].map((id) => ({ id, folder: null }));
  assert.deepEqual(silentCheckIds(checks, { ...none, email }), ["missed"]);
});

test("nothing set up: every running check is silent, paused and domain-only are not listed", () => {
  assert.deepEqual(
    silentCheckIds([a, { ...b, disabled: true }, { id: "d", type: "domain" }, { id: "p", type: "ping" }], none),
    ["a", "p"],
  );
});

test("email for all checks covers them, except one switched off", () => {
  const email: GateSettings = {
    enabled: true, recipients: ["ops@example.com"], events: DEFAULTS,
    checkFilter: { mode: "all" }, perCheck: { b: { enabled: false } },
  };
  assert.deepEqual(silentCheckIds([a, b], { ...none, email }), ["b"]);
});

test("email on a parent folder covers the checks in it", () => {
  const email: GateSettings = { ...selectedOnly([]), perFolder: { Clients: { enabled: true } } };
  assert.deepEqual(silentCheckIds([a, b], { ...none, email }), ["a"]);
});

test("a webhook counts only for its events, checks and folders", () => {
  const silent = (w: ReturnType<typeof hook>) => silentCheckIds([a, b], { ...none, webhooks: [w] });
  assert.deepEqual(silent(hook()), []);
  assert.deepEqual(silent(hook({ events: ["ssl_error"] })), ["a", "b"]);
  assert.deepEqual(silent(hook({ checkFilter: { mode: "include", checkIds: ["a"] } })), ["b"]);
  assert.deepEqual(silent(hook({ checkFilter: { mode: "include", folderPaths: ["Clients"] } })), ["a"]);
});

test("Telegram is a webhook like the others", () => {
  assert.equal(channelsForCheck(a, { ...none, webhooks: [hook({ webhookType: "telegram" })] }).webhook, true);
});

test("texts need a plan with SMS and a number we really send to", () => {
  const sms = (over: Partial<TextGateSettings>): TextGateSettings =>
    ({ enabled: true, events: DEFAULTS, checkFilter: { mode: "all" }, ...over });
  const text = (s: TextGateSettings, smsAllowed = true) => channelsForCheck(a, { ...none, sms: s, smsAllowed }).text;

  assert.equal(text(sms({ recipients: ["+4512345678"] })), true);
  assert.equal(text(sms({ recipients: ["+4512345678"] }), false), false);
  assert.equal(text(sms({ recipients: ["+27821234567"] })), false, "no SMS to South Africa");
  assert.equal(text(sms({ whatsappRecipients: ["+27821234567"], whatsappOptInAt: 1 })), true);
  assert.equal(text(sms({ whatsappRecipients: ["+27821234567"] })), false, "no WhatsApp without consent");
});

// ── Turning email on ────────────────────────────────────────────────────────

/** Apply a plan the way saveEmailSettings and bulkUpdateEmailPerCheck do. */
function apply(settings: GateSettings | null, plan: ReturnType<typeof planEmailAlertsOn>): GateSettings {
  assert.ok(plan);
  const next: GateSettings = { ...settings, ...plan.save, perCheck: { ...settings?.perCheck } };
  for (const { checkId, ...patch } of plan.perCheck) {
    next.perCheck![checkId] = { ...next.perCheck![checkId], ...patch };
  }
  return next;
}
const opts = { fallbackRecipient: "me@example.com", defaultEvents: DEFAULTS, isEveryCheck: false };
const down = (s: GateSettings, c: GateCheck) => eventAllowedForCheck(s, c, "website_down");

test("every way to be silent is fixed for the target and leaves the other check alone", () => {
  const all = { mode: "all" as const };
  const cases: Record<string, GateSettings | null> = {
    "no settings": null,
    "switched off as a whole": { ...selectedOnly([]), enabled: false, checkFilter: all },
    "only a per-check stub, no address": { recipient: "", enabled: false, events: ["website_down"], perCheck: {} },
    "not ticked": selectedOnly([]),
    "old document without a filter": { ...selectedOnly([]), checkFilter: undefined },
    "ticked, but not for Down": { ...selectedOnly([]), perCheck: { a: { enabled: true, events: ["website_up"] } } },
    "ticked with no events": { ...selectedOnly([]), perCheck: { a: { enabled: true, events: [] } } },
    "Down not in the account's events": { ...selectedOnly(["a"]), events: ["ssl_error"] },
  };
  for (const [name, settings] of Object.entries(cases)) {
    const next = apply(settings, planEmailAlertsOn(settings, [a], opts));
    assert.equal(down(next, a), true, name);
    assert.equal(down(next, b), false, `${name}: b was not asked for`);
  }
});

test("one switched off under 'all checks' comes back on", () => {
  const settings: GateSettings = {
    ...selectedOnly([]), checkFilter: { mode: "all" }, perCheck: { a: { enabled: false } },
  };
  const plan = planEmailAlertsOn(settings, [a], opts);
  assert.deepEqual(plan, { save: null, perCheck: [{ checkId: "a", enabled: true }] });
  assert.equal(down(apply(settings, plan), a), true);
});

test("saved addresses and chosen events are kept", () => {
  const settings: GateSettings = {
    ...selectedOnly([]), enabled: false, recipients: ["x@example.com", "y@example.com"], events: ["website_down"],
  };
  const plan = planEmailAlertsOn(settings, [a], opts);
  assert.deepEqual(plan?.save?.recipients, ["x@example.com", "y@example.com"]);
  assert.deepEqual(plan?.save?.events, ["website_down"]);
});

test("first time, for every check: later checks are covered too", () => {
  const plan = planEmailAlertsOn(null, [a, b], { ...opts, isEveryCheck: true });
  assert.equal(plan?.save?.checkFilter?.mode, "all");
  assert.deepEqual(plan?.perCheck, []);
  assert.equal(down(apply(null, plan), { id: "later" }), true);
});

test("nothing to do and no address", () => {
  assert.deepEqual(planEmailAlertsOn(selectedOnly(["a"]), [a], opts), { save: null, perCheck: [] });
  assert.equal(planEmailAlertsOn(null, [a], { ...opts, fallbackRecipient: "" }), null);
});
