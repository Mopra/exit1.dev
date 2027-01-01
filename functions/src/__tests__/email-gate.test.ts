import test from "node:test";
import assert from "node:assert/strict";

import {
  eventAllowedForCheck,
  eventListAllowsCheck,
  collectRecipients,
  resolveFolderEntry,
  type GateCheck,
  type GateSettings,
} from "../email-gate";

const CHECK = { id: "check-1", folder: null };
const DOWN = "website_down" as const;
const UP = "website_up" as const;

/** A document that WOULD deliver: recipient, event listed, filter set to all. */
const working = (over: Partial<GateSettings> = {}): GateSettings => ({
  enabled: true,
  recipients: ["ops@example.com"],
  events: [DOWN, UP],
  checkFilter: { mode: "all" },
  ...over,
});

// ── The default that silently swallows everything ───────────────────────────
//
// This is the bug the whole alert-coverage effort exists for: 'include' is what
// the app writes by default, and it means "only checks I ticked". A document that
// looks completely configured delivers nothing.

test("no settings document means no delivery", () => {
  assert.equal(eventAllowedForCheck(null, CHECK, DOWN), false);
  assert.equal(eventAllowedForCheck(undefined, CHECK, DOWN), false);
});

test("mode 'include' with no per-check entry does NOT deliver", () => {
  const s = working({ checkFilter: { mode: "include" } });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
});

test("absent checkFilter behaves like 'include' and does NOT deliver", () => {
  const s = working({ checkFilter: undefined });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
});

test("mode 'all' delivers a listed event", () => {
  assert.equal(eventAllowedForCheck(working(), CHECK, DOWN), true);
});

test("mode 'all' does not deliver an event that is not listed", () => {
  const s = working({ events: [UP] });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
});

test("mode 'all' prefers checkFilter.defaultEvents over the global list", () => {
  const s = working({ events: [DOWN, UP], checkFilter: { mode: "all", defaultEvents: [UP] } });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
  assert.equal(eventAllowedForCheck(s, CHECK, UP), true);
});

// ── Recipients ──────────────────────────────────────────────────────────────

test("a document with no recipient never delivers, however it is configured", () => {
  assert.equal(eventAllowedForCheck(working({ recipients: [] }), CHECK, DOWN), false);
  assert.equal(eventAllowedForCheck(working({ recipients: undefined }), CHECK, DOWN), false);
});

test("the legacy single `recipient` field still counts", () => {
  const s = working({ recipients: undefined, recipient: "legacy@example.com" });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), true);
});

test("enabled:false kills delivery outright", () => {
  assert.equal(eventAllowedForCheck(working({ enabled: false }), CHECK, DOWN), false);
});

test("a per-check recipient is enough on its own, with no global recipient", () => {
  const s = working({
    recipients: [],
    perCheck: { "check-1": { enabled: true, recipients: ["oncall@example.com"] } },
  });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), true);
});

test("collectRecipients merges all three scopes and dedupes case-insensitively", () => {
  const s = working({
    recipients: ["Ops@Example.com"],
    perFolder: { Production: { recipients: ["folder@example.com"] } },
    perCheck: { "check-1": { recipients: ["ops@example.com", "extra@example.com"] } },
  });
  assert.deepEqual(collectRecipients(s, { id: "check-1", folder: "Production" }), [
    "Ops@Example.com",
    "folder@example.com",
    "extra@example.com",
  ]);
});

// ── Precedence ──────────────────────────────────────────────────────────────

test("perCheck.enabled true delivers even in 'include' mode", () => {
  const s = working({
    checkFilter: { mode: "include" },
    perCheck: { "check-1": { enabled: true } },
  });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), true);
});

test("perCheck.enabled false blocks even in 'all' mode", () => {
  const s = working({ perCheck: { "check-1": { enabled: false } } });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
});

test("perCheck.events narrows what an enabled check delivers", () => {
  const s = working({
    checkFilter: { mode: "include" },
    perCheck: { "check-1": { enabled: true, events: [UP] } },
  });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
  assert.equal(eventAllowedForCheck(s, CHECK, UP), true);
});

test("a perCheck entry with no `enabled` key falls through to the filter mode", () => {
  const s = working({
    checkFilter: { mode: "include" },
    perCheck: { "check-1": { recipients: ["x@example.com"] } },
  });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
});

test("perCheck wins over perFolder: an enabled folder cannot rescue a disabled check", () => {
  const s = working({
    checkFilter: { mode: "include" },
    perFolder: { Production: { enabled: true } },
    perCheck: { "check-1": { enabled: false } },
  });
  assert.equal(eventAllowedForCheck(s, { id: "check-1", folder: "Production" }, DOWN), false);
});

test("perFolder applies when the check has no entry of its own", () => {
  const s = working({
    checkFilter: { mode: "include" },
    perFolder: { Production: { enabled: true } },
  });
  assert.equal(eventAllowedForCheck(s, { id: "check-1", folder: "Production" }, DOWN), true);
});

test("perFolder.enabled false blocks in 'all' mode", () => {
  const s = working({ perFolder: { Production: { enabled: false } } });
  assert.equal(eventAllowedForCheck(s, { id: "check-1", folder: "Production" }, DOWN), false);
});

// ── Folder inheritance ──────────────────────────────────────────────────────

test("a nested folder inherits its parent's entry", () => {
  const s = working({ checkFilter: { mode: "include" }, perFolder: { Production: { enabled: true } } });
  assert.equal(eventAllowedForCheck(s, { id: "check-1", folder: "Production/APIs" }, DOWN), true);
});

test("an exact folder entry beats the parent", () => {
  const s = working({
    perFolder: { Production: { enabled: true }, "Production/APIs": { enabled: false } },
  });
  assert.equal(eventAllowedForCheck(s, { id: "check-1", folder: "Production/APIs" }, DOWN), false);
});

test("resolveFolderEntry walks up one level at a time", () => {
  const s = working({ perFolder: { A: { enabled: true } } });
  assert.deepEqual(resolveFolderEntry(s, "A/B/C"), { enabled: true });
  assert.equal(resolveFolderEntry(s, "B/C"), undefined);
  assert.equal(resolveFolderEntry(s, null), undefined);
});

// ── Suppression stripping ───────────────────────────────────────────────────
//
// The send path drops bounced addresses at send time. Coverage must see the same
// thing, or a user whose only address bounced is "covered" and never contacted.

import { stripSuppressedRecipients, allRecipientAddresses, getGlobalRecipients } from "../email-gate";

test("a bounced sole recipient makes the document undeliverable", () => {
  const s = working({ recipients: ["bounced@example.com"] });
  const stripped = stripSuppressedRecipients(s, (e) => e === "bounced@example.com");
  assert.equal(eventAllowedForCheck(stripped, CHECK, DOWN), false);
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), true, "the original is untouched");
});

test("stripping removes addresses from every scope and keeps the rest", () => {
  const s = working({
    recipients: ["ok@example.com", "bad@example.com"],
    recipient: "bad@example.com",
    perFolder: { Production: { recipients: ["bad@example.com", "folder@example.com"] } },
    perCheck: { "check-1": { enabled: true, recipients: ["bad@example.com"] } },
  });
  const stripped = stripSuppressedRecipients(s, (e) => e === "bad@example.com");
  assert.deepEqual(stripped.recipients, ["ok@example.com"]);
  assert.equal(stripped.recipient, undefined);
  assert.deepEqual(stripped.perFolder?.Production.recipients, ["folder@example.com"]);
  assert.deepEqual(stripped.perCheck?.["check-1"].recipients, []);
  assert.equal(stripped.perCheck?.["check-1"].enabled, true, "non-recipient fields survive");
});

test("allRecipientAddresses enumerates every scope for the batch lookup", () => {
  const s = working({
    recipients: ["a@example.com"],
    perFolder: { P: { recipients: ["b@example.com"] } },
    perCheck: { c: { recipients: ["c@example.com", "a@example.com"] } },
  });
  assert.deepEqual(allRecipientAddresses(s).sort(), ["a@example.com", "b@example.com", "c@example.com"]);
});

test("getGlobalRecipients prefers the array and falls back to the legacy field", () => {
  assert.deepEqual(getGlobalRecipients({ recipients: ["x@example.com"], recipient: "y@example.com" }), ["x@example.com"]);
  assert.deepEqual(getGlobalRecipients({ recipients: [], recipient: "y@example.com" }), ["y@example.com"]);
  assert.deepEqual(getGlobalRecipients({}), []);
});

// ── An override with events and no `enabled` ────────────────────────────────
//
// The app saved this shape when one alert type was switched off for a check that
// was on through 'all' mode, and then showed every type as off. What the user wanted
// is unknown, so no one may lose a DOWN mail over it: the default types keep going out.

const ownEvents = (mode: "all" | "include" | undefined, entry: NonNullable<GateSettings["perCheck"]>[string], over: Partial<GateSettings> = {}) =>
  working({ events: [DOWN, UP], checkFilter: mode && { mode }, perCheck: { [CHECK.id]: entry }, ...over });

test("events with no enabled: in 'all' mode the default types keep going out", () => {
  const s = ownEvents("all", { events: [UP] });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), true);
  assert.equal(eventAllowedForCheck(s, CHECK, UP), true);
  const narrow = ownEvents("all", { events: [DOWN, UP] }, { checkFilter: { mode: "all", defaultEvents: [UP] } });
  assert.equal(eventAllowedForCheck(narrow, CHECK, DOWN), false);
});

test("the same list saved with enabled: true is followed", () => {
  const s = ownEvents("all", { enabled: true, events: [UP] });
  assert.equal(eventAllowedForCheck(s, CHECK, DOWN), false);
  assert.equal(eventAllowedForCheck(s, CHECK, UP), true);
});

test("events with no enabled: in 'include' mode the check still sends nothing", () => {
  for (const mode of ["include", undefined] as const) {
    assert.equal(eventAllowedForCheck(ownEvents(mode, { events: [DOWN, UP] }), CHECK, DOWN), false, String(mode));
  }
});

test("an entry that names no alert type silences nothing in 'all' mode", () => {
  for (const entry of [{}, { events: [] }, { recipients: ["client@example.com"] }]) {
    assert.equal(eventAllowedForCheck(ownEvents("all", entry), CHECK, DOWN), true, JSON.stringify(entry));
  }
});

test("enabled: false stays off whatever the events say", () => {
  for (const mode of ["all", "include"] as const) {
    assert.equal(eventAllowedForCheck(ownEvents(mode, { enabled: false, events: [DOWN] }), CHECK, DOWN), false, mode);
  }
});

/** The rule as alert.ts and alert-dns.ts carried it inline before it moved here. */
const inlineRule = (s: GateSettings, check: GateCheck, event: typeof DOWN): boolean => {
  const globalAllows = (s.events || []).includes(event);
  const perCheck = s.perCheck?.[check.id];
  const perCheckAllows = perCheck?.events ? perCheck.events.includes(event) : undefined;
  const perFolder = !perCheck ? resolveFolderEntry(s, check.folder) : undefined;
  const perFolderAllows = perFolder?.events ? perFolder.events.includes(event) : undefined;
  const defaultsAllow = s.checkFilter?.defaultEvents ? s.checkFilter.defaultEvents.includes(event) : undefined;
  return perCheck?.enabled === true ? (perCheckAllows ?? globalAllows)
    : perCheck?.enabled === false ? false
    : perFolder?.enabled === true ? (perFolderAllows ?? globalAllows)
    : perFolder?.enabled === false ? false
    : s.checkFilter?.mode === "all" ? (defaultsAllow ?? globalAllows)
    : false;
};

test("every stored shape decides as the inline copies did", () => {
  const lists = [undefined, [], [DOWN], [UP], [DOWN, UP]];
  const entries = [undefined, ...[undefined, true, false].flatMap((enabled) =>
    lists.map((events) => ({ ...(enabled === undefined ? {} : { enabled }), ...(events ? { events } : {}) })))];
  const filters = [undefined, { mode: "include" as const }, ...lists.map((defaultEvents) => ({ mode: "all" as const, ...(defaultEvents ? { defaultEvents } : {}) }))];
  const check = { id: "c1", folder: "Clients/Acme" };
  let compared = 0;
  for (const events of lists) for (const own of entries) for (const folder of entries) for (const checkFilter of filters) {
    const s: GateSettings = {
      events, checkFilter,
      ...(own ? { perCheck: { c1: own } } : {}),
      ...(folder ? { perFolder: { Clients: folder } } : {}),
    };
    compared++;
    assert.equal(eventListAllowsCheck(s, check, DOWN), inlineRule(s, check, DOWN), JSON.stringify(s));
  }
  assert.ok(compared > 5000, String(compared));
});
