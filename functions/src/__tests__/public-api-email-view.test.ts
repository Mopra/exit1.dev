// What the API says about email alerts must match what email-gate.ts sends.
import test from "node:test";
import assert from "node:assert/strict";

import { eventListAllowsCheck } from "../email-gate";
import { emailEventsUpdate, emailScopeNotice, emailScopeView } from "../public-api-email-view";
import type { EmailSettings, WebhookEvent } from "../types";

const EVENTS: WebhookEvent[] = ["website_down", "website_up", "ssl_error", "ssl_warning"];
const settings = (fields: Record<string, unknown>) => ({ userId: "u", enabled: true, recipients: ["a@example.com"], events: [], ...fields }) as unknown as EmailSettings;
const sent = (s: EmailSettings, id: string, folder?: string) => EVENTS.filter((e) => eventListAllowsCheck(s, { id, folder }, e));

const overrides = {
  perCheck: { own: { enabled: true, events: ["ssl_error"] }, on: { enabled: true }, off: { enabled: false }, listOnly: { events: ["website_up"] } },
  perFolder: { Prod: { enabled: true, recipients: ["ops@example.com"] }, Old: { enabled: false } },
};
const shapes: Record<string, EmailSettings> = {
  "all, app list": settings({ events: EVENTS, checkFilter: { mode: "all", defaultEvents: ["website_down"] }, ...overrides }),
  "all, no app list": settings({ events: ["website_down", "website_up"], checkFilter: { mode: "all" }, ...overrides }),
  "selected": settings({ events: ["website_down"], checkFilter: { mode: "include", defaultEvents: EVENTS }, ...overrides }),
  "no filter": settings({ events: ["website_down"], ...overrides }),
};

for (const [name, s] of Object.entries(shapes)) {
  test(`the view shows what is sent: ${name}`, () => {
    const view = emailScopeView(s);
    assert.deepEqual(view.appliesTo === "all_checks" ? view.events : [], sent(s, "plain"));
    for (const check of view.overrides.checks) assert.deepEqual(check.events, sent(s, check.checkId), check.checkId);
    for (const row of view.overrides.folders) assert.deepEqual(row.events, sent(s, "plain", row.folder), row.folder);
    assert.deepEqual(view.overrides.folders[0].extraRecipients, ["ops@example.com"]);
    assert.equal(emailScopeNotice(s) === null, view.appliesTo === "all_checks");
  });
}

test("changing events changes what is sent, and keeps the mode", () => {
  for (const [name, s] of Object.entries(shapes)) {
    const update = emailEventsUpdate(["ssl_warning"], s);
    const after = { ...s, ...update, checkFilter: s.checkFilter && { ...s.checkFilter, ...update.checkFilter } } as EmailSettings;
    assert.equal(after.checkFilter?.mode, s.checkFilter?.mode, name);
    assert.deepEqual(sent(after, "on"), ["ssl_warning"], name);
    assert.deepEqual(sent(after, "own"), ["ssl_error"], `${name}: a check's own list stays`);
    assert.deepEqual(sent(after, "plain"), s.checkFilter?.mode === "all" ? ["ssl_warning"] : [], name);
  }
  assert.deepEqual(emailEventsUpdate(["website_up"], null), { events: ["website_up"] });
});
