// The rules for editing a stored check, stage by stage.
import test from "node:test";
import assert from "node:assert/strict";

import {
  DELETE_FIELD,
  planCheckUpdate,
  refuseUpdateInput,
  resolveUpdateTarget,
  startCheckUpdate,
  updatePayload,
  type CheckUpdateInput,
  type StoredCheck,
  type UpdatePlan,
  type UpdateTarget,
} from "../check-update-plan";
import type { Refusal } from "../check-field-rules";
import type { CheckType } from "../check-helpers";
import type { Tier } from "../config";
import { directRequires, impureRequires } from "./pure-imports";

const TIERS: Tier[] = ["free", "indie", "nano", "pro"];
const NOW = 1_800_000_000_000;
const SITE = "https://acme-shop.dev";
const website: StoredCheck = { type: "website", url: SITE, name: "Shop", checkFrequency: 5, checkRegion: "vps-eu-1" };

const reasonOf = (result: Refusal | { ok: true } | null): string => (result && !result.ok ? result.reason : "");
const codeOf = (result: Refusal | { ok: true } | null): string => (result && !result.ok ? result.code : "");

/** The types as the handler works them out. Every type in these tests is a known one. */
const typesOf = (stored: StoredCheck, input: CheckUpdateInput) => ({
  existingType: stored.type as CheckType,
  targetType: (input.type ?? stored.type) as CheckType,
});

const start = (stored: StoredCheck, input: CheckUpdateInput, tier: Tier = "pro") =>
  startCheckUpdate(stored, input, { ...typesOf(stored, input), tier });

const target = (stored: StoredCheck, input: CheckUpdateInput, tier: Tier = "pro", heartbeatUrl: string | null = null) =>
  resolveUpdateTarget(stored, input, { ...typesOf(stored, input), tier, heartbeatUrl });

const okTarget = (...args: Parameters<typeof target>): UpdateTarget => {
  const result = target(...args);
  assert.ok(result.ok, reasonOf(result));
  return result;
};

/** All the stages, as the handler runs them. `regionLocked` answers the plan lookup when one is asked for. */
const plan = (
  stored: StoredCheck,
  input: CheckUpdateInput,
  options: { tier?: Tier; regionLocked?: boolean; heartbeatUrl?: string | null } = {},
): Refusal | UpdatePlan => {
  const { tier = "pro", regionLocked = true, heartbeatUrl = null } = options;
  const started = start(stored, input, tier);
  if (!started.ok) return started;
  const resolved = target(stored, input, tier, heartbeatUrl);
  if (!resolved.ok) return resolved;
  return planCheckUpdate(input, {
    ...typesOf(stored, input),
    tier,
    name: started.name,
    target: resolved,
    regionLocked: resolved.regionsAtStake ? regionLocked : false,
    now: NOW,
  });
};

const okPlan = (...args: Parameters<typeof plan>): UpdatePlan => {
  const result = plan(...args);
  assert.ok(result.ok, reasonOf(result));
  return result;
};

// ── Stage 1: the request alone ──────────────────────────────────────────────

test("request: each field is refused in its own words", () => {
  const cases: Array<[CheckUpdateInput, string]> = [
    [{ checkRegionOverride: "mars" }, "Invalid region. Must be one of: vps-eu-1, vps-us-1"],
    [{ checkRegionOverride: 5 }, "Invalid region. Must be one of: vps-eu-1, vps-us-1"],
    [{ responseTimeLimit: "fast" }, "Response time limit must be a positive number in milliseconds"],
    [{ responseTimeLimit: 0 }, "Response time limit must be a positive number in milliseconds"],
    [{ responseTimeLimit: -1 }, "Response time limit must be a positive number in milliseconds"],
    [{ responseTimeLimit: Number.POSITIVE_INFINITY }, "Response time limit must be a positive number in milliseconds"],
    [{ responseTimeLimit: 30001 }, "Response time limit cannot exceed 30000ms"],
    [{ downConfirmationAttempts: "3" }, "Down confirmation attempts must be a number"],
    [{ downConfirmationAttempts: Number.NaN }, "Down confirmation attempts must be a number"],
    [{ downConfirmationAttempts: 0 }, "Down confirmation attempts must be between 1 and 99"],
    [{ downConfirmationAttempts: 100 }, "Down confirmation attempts must be between 1 and 99"],
    [{ severity: 0 }, "Severity must be an integer between 1 (P1) and 5 (P5)"],
    [{ severity: 6 }, "Severity must be an integer between 1 (P1) and 5 (P5)"],
    [{ severity: 2.5 }, "Severity must be an integer between 1 (P1) and 5 (P5)"],
    [{ severity: "2" }, "Severity must be an integer between 1 (P1) and 5 (P5)"],
  ];
  for (const [input, reason] of cases) {
    assert.deepEqual(refuseUpdateInput(input), { ok: false, code: "invalid-argument", reason }, JSON.stringify(input));
  }
});

test("request: values in range, null and fields left out all pass", () => {
  const cases: CheckUpdateInput[] = [
    {},
    { checkRegionOverride: "vps-eu-1" },
    { checkRegionOverride: "vps-us-1" },
    { checkRegionOverride: null },
    { responseTimeLimit: 1 },
    { responseTimeLimit: 30000 },
    { responseTimeLimit: null },
    { downConfirmationAttempts: 1 },
    { downConfirmationAttempts: 99 },
    { downConfirmationAttempts: null },
    { severity: 1 },
    { severity: 5 },
    { severity: null },
    // Not this stage's business.
    { name: "a\nb", url: "not a url", checkFrequency: -5, type: "llm" },
  ];
  for (const input of cases) assert.equal(refuseUpdateInput(input), null, JSON.stringify(input));
});

test("request: the first field in the order region, limit, attempts, severity wins", () => {
  const all = { checkRegionOverride: "mars", responseTimeLimit: -1, downConfirmationAttempts: 0, severity: 9 };
  assert.match(reasonOf(refuseUpdateInput(all)), /Invalid region/);
  assert.match(reasonOf(refuseUpdateInput({ ...all, checkRegionOverride: null })), /Response time limit/);
  assert.match(reasonOf(refuseUpdateInput({ downConfirmationAttempts: 0, severity: 9 })), /Down confirmation/);
});

// ── Stage 2: the name and the plan ──────────────────────────────────────────

test("name: validated only when it changes, and an empty one keeps the stored name", () => {
  const legacy = { ...website, name: "x".repeat(300) };
  const cases: Array<[StoredCheck, unknown, unknown]> = [
    [website, undefined, "Shop"],
    [website, null, "Shop"],
    [website, "Shop", "Shop"],
    [website, "  Shop ", "Shop"],
    [website, "  New shop  ", "New shop"],
    [website, "", "Shop"],
    [website, "   ", "Shop"],
    [website, "a".repeat(200), "a".repeat(200)],
    // A stored name that predates the rules does not block the save that resends it.
    [legacy, "x".repeat(300), "x".repeat(300)],
    [{ ...website, name: "  Padded  " }, "Padded", "  Padded  "],
    // A stored name that is not text counts as empty.
    [{ ...website, name: 42 }, undefined, 42],
    [{ ...website, name: 42 }, "", 42],
    [{ ...website, name: 42 }, "Now text", "Now text"],
  ];
  for (const [stored, name, expected] of cases) {
    const result = start(stored, { name });
    assert.ok(result.ok, reasonOf(result));
    assert.equal(result.name, expected, JSON.stringify(name));
  }
});

test("name: a changed name is held to the rules", () => {
  const cases: Array<[unknown, string]> = [
    ["a".repeat(201), "Name can be at most 200 characters"],
    ["a\nb", "Name cannot contain line breaks or control characters"],
    [42, "Name must be text"],
    [{}, "Name must be text"],
  ];
  for (const [name, reason] of cases) {
    assert.deepEqual(start(website, { name }), { ok: false, code: "invalid-argument", reason });
  }
  // A legacy name is only excused while it stays the same.
  assert.match(reasonOf(start({ ...website, name: "x".repeat(300) }, { name: "y".repeat(300) })), /at most 200/);
});

test("plan: the interval floor of each plan, for a changed interval only", () => {
  const floors: Array<[Tier, number, number]> = [
    ["free", 5, 2],
    ["indie", 1, 0.5],
    ["nano", 0.5, 0.25],
    ["pro", 0.25, 0.1],
  ];
  for (const [tier, allowed, tooShort] of floors) {
    assert.equal(start(website, { checkFrequency: allowed }, tier).ok, true, `${tier} ${allowed}`);
    const refused = start(website, { checkFrequency: tooShort }, tier);
    assert.equal(codeOf(refused), "invalid-argument", `${tier} ${tooShort}`);
    assert.match(reasonOf(refused), /too short/);
    // The stored interval sent back is not a change, even one the plan no longer allows.
    assert.equal(start({ ...website, checkFrequency: tooShort }, { checkFrequency: tooShort }, tier).ok, true);
  }
  assert.equal(reasonOf(start(website, { checkFrequency: "fast" })), "Check interval must be a number of minutes");
  assert.equal(reasonOf(start(website, { checkFrequency: null })), "Check interval must be a number of minutes");
});

test("plan: becoming DNS needs a paid plan and the DNS interval floor", () => {
  const toDns = { type: "dns" };
  assert.deepEqual(start(website, toDns, "free"), {
    ok: false,
    code: "permission-denied",
    reason: "DNS monitoring requires a paid plan.",
  });
  assert.equal(start(website, toDns, "indie").ok, true);
  assert.match(reasonOf(start({ ...website, checkFrequency: 1 }, toDns, "nano")), /DNS check interval too short/);
  // A check that is DNS already stays editable on Free.
  assert.equal(start({ ...website, type: "dns" }, { type: "dns", name: "Renamed" }, "free").ok, true);
});

test("plan: a bad name is reported before a plan refusal", () => {
  assert.match(reasonOf(start(website, { name: "a\nb", type: "dns" }, "free")), /line breaks/);
});

test("admin gate: setting the LLM type and keeping it both ask for an admin, nothing else does", () => {
  const gate = { ok: false, code: "permission-denied", reason: "LLM checks are currently in admin-only preview." };
  const toLlm = start(website, { type: "llm" });
  assert.ok(toLlm.ok);
  assert.deepEqual(toLlm.adminOnly, gate);
  const keptLlm = start({ ...website, type: "llm" }, { name: "Renamed" });
  assert.ok(keptLlm.ok);
  assert.deepEqual(keptLlm.adminOnly, gate);

  for (const type of ["website", "rest_endpoint", "tcp", "udp", "ping", "websocket", "redirect", "heartbeat", "domain"]) {
    const result = start({ ...website, type }, { name: "Renamed" });
    assert.ok(result.ok);
    assert.equal(result.adminOnly, null, type);
  }
  const leavesLlm = start({ ...website, type: "llm" }, { type: "website" });
  assert.ok(leavesLlm.ok);
  assert.equal(leavesLlm.adminOnly, null);
});

// ── Stage 3: the type, the url and what the probe does ──────────────────────

test("type: nothing converts into or out of a domain-only check", () => {
  const domain = { type: "domain", url: "domain://acme-shop.dev", name: "Domain" };
  assert.deepEqual(target(domain, { type: "website", url: SITE }), {
    ok: false,
    code: "failed-precondition",
    reason: "Domain-only checks can't be converted to another type. Delete and re-create instead.",
  });
  assert.deepEqual(target(website, { type: "domain" }), {
    ok: false,
    code: "failed-precondition",
    reason: "A check can't be converted into a domain-only check. Create a new domain entry instead.",
  });
});

test("type: a check becomes a heartbeat only when it has a ping url to keep", () => {
  assert.deepEqual(target(website, { type: "heartbeat" }), {
    ok: false,
    code: "failed-precondition",
    reason: "A check can't be converted into a heartbeat check. Create a new heartbeat check instead.",
  });
  const converted = okTarget(website, { type: "heartbeat" }, "pro", "heartbeat://tok");
  assert.equal(converted.url, "heartbeat://tok");
  assert.equal(converted.urlDiffers, true);
});

test("url: which url the check ends up with", () => {
  const heartbeat = { type: "heartbeat", url: "heartbeat://tok", name: "Beat" };
  const domain = { type: "domain", url: "domain://acme-shop.dev", name: "Domain" };
  const cases: Array<[string, StoredCheck, CheckUpdateInput, string | null, unknown, boolean]> = [
    ["no url named", website, {}, null, SITE, false],
    ["null url", website, { url: null }, null, SITE, false],
    ["the stored url resent", website, { url: SITE }, null, SITE, false],
    ["a new url", website, { url: "https://other.example.org" }, null, "https://other.example.org", true],
    ["a domain check ignores the url", domain, { url: "https://other.example.org" }, null, "domain://acme-shop.dev", false],
    ["a heartbeat ignores the url", heartbeat, { url: "https://other.example.org" }, "heartbeat://tok", "heartbeat://tok", false],
    ["a heartbeat's lost url is rebuilt", { ...heartbeat, url: "" }, {}, "heartbeat://tok", "heartbeat://tok", true],
    ["a heartbeat with no token keeps what it has", { ...heartbeat, url: "" }, {}, null, "", false],
  ];
  for (const [label, stored, input, heartbeatUrl, url, urlDiffers] of cases) {
    const result = okTarget(stored, input, "pro", heartbeatUrl);
    assert.equal(result.url, url, label);
    assert.equal(result.urlDiffers, urlDiffers, label);
    assert.equal(result.typeChanged, false, label);
  }
});

test("url: validated when it or the type changes, and only then", () => {
  // A stored url that would no longer pass does not block an unrelated edit.
  const old = { ...website, url: "nope" };
  assert.equal(target(old, { name: "Renamed" }).ok, true);
  assert.equal(target(old, { url: "nope" }).ok, true);

  assert.match(reasonOf(target(website, { url: "not a url" })), /^URL validation failed: /);
  assert.equal(codeOf(target(website, { url: "not a url" })), "invalid-argument");
  assert.match(reasonOf(target(website, { url: "http://127.0.0.1/admin" })), /^URL validation failed: /);
  // The type decides the url's rules: an https url is no TCP endpoint.
  assert.match(reasonOf(target(website, { type: "tcp" })), /^URL validation failed: /);
  assert.equal(target(website, { type: "tcp", url: "tcp://acme-shop.dev:5432" }).ok, true);
});

test("url: one that is not a string is refused in addCheck's words, where a url is read at all", () => {
  const required = { ok: false, code: "invalid-argument", reason: "URL is required" };
  const dns = { type: "dns", url: "acme-shop.dev", name: "Dns" };
  const notStrings: unknown[] = [5, 0, true, false, {}, { href: SITE }, [], [SITE], Array(12).fill("x")];
  for (const url of notStrings) {
    const label = JSON.stringify(url);
    assert.deepEqual(target(website, { url }), required, label);
    assert.deepEqual(target(website, { url, type: "tcp" }), required, label);
    assert.deepEqual(target(dns, { url }), required, label);
    // Stage 1 does not look at the url: the check is read and the name and plan are judged first.
    assert.equal(refuseUpdateInput({ url }), null, label);
    assert.equal(start(website, { url }).ok, true, label);
    assert.match(reasonOf(start(website, { url, name: "x".repeat(500) })), /name/i, label);
  }

  // Null keeps the stored url, and an empty string is still a url that is too short.
  assert.equal(okTarget(website, { url: null }).url, SITE);
  assert.equal(okTarget(website, { url: null }).urlDiffers, false);
  assert.deepEqual(target(website, { url: "" }), {
    ok: false, code: "invalid-argument", reason: "URL validation failed: URL too short (minimum 10 characters)",
  });
});

test("url: a check that ignores the url ignores one that is not a string too", () => {
  const heartbeat = { type: "heartbeat", url: "heartbeat://tok", name: "Beat" };
  const domain = { type: "domain", url: "domain://acme-shop.dev", name: "Domain" };
  for (const url of [5, true, {}, [], ""] as unknown[]) {
    const label = JSON.stringify(url);
    assert.equal(okTarget(heartbeat, { url }, "pro", "heartbeat://tok").url, "heartbeat://tok", label);
    assert.equal(okTarget(domain, { url }).url, "domain://acme-shop.dev", label);
    assert.equal(okTarget(domain, { url }).urlDiffers, false, label);
  }
});

test("url: a stored url that is not a string is refused only when the type changes", () => {
  const broken = { ...website, url: 5 };
  assert.equal(target(broken, { name: "Renamed" }).ok, true);
  assert.deepEqual(target(broken, { type: "tcp" }), { ok: false, code: "invalid-argument", reason: "URL is required" });
});

test("request settings: API and LLM checks need a known method, a JSON body and status codes", () => {
  const api = { type: "rest_endpoint", url: `${SITE}/api`, name: "Api", httpMethod: "POST" };
  const cases: Array<[StoredCheck, CheckUpdateInput, string]> = [
    [api, { httpMethod: "FETCH" }, "Invalid HTTP method. Must be one of: GET, POST, PUT, PATCH, DELETE, HEAD"],
    // The stored method counts when the update names none.
    [{ ...api, httpMethod: "FETCH" }, { name: "Renamed" }, "Invalid HTTP method. Must be one of: GET, POST, PUT, PATCH, DELETE, HEAD"],
    [api, { requestBody: "{nope" }, "Request body must be valid JSON"],
    [api, { httpMethod: "PUT", requestBody: "{nope" }, "Request body must be valid JSON"],
    [api, { expectedStatusCodes: [] }, "Expected status codes must be a non-empty array"],
    [api, { expectedStatusCodes: "200" }, "Expected status codes must be a non-empty array"],
    [{ ...api, type: "llm" }, { requestBody: "{nope" }, "Request body must be valid JSON"],
  ];
  for (const [stored, input, reason] of cases) {
    assert.deepEqual(target(stored, input), { ok: false, code: "invalid-argument", reason }, JSON.stringify(input));
  }

  const fine: Array<[StoredCheck, CheckUpdateInput]> = [
    [api, { requestBody: "{\"a\":1}" }],
    // A body is only read as JSON for a method that sends one.
    [api, { httpMethod: "GET", requestBody: "{nope" }],
    [api, { requestBody: "" }],
    [api, { expectedStatusCodes: [200] }],
    // No stored method: the default for the type.
    [{ ...api, httpMethod: undefined }, { name: "Renamed" }],
    // Other types are not held to any of it.
    [website, { httpMethod: "FETCH", requestBody: "{nope", expectedStatusCodes: [] }],
  ];
  for (const [stored, input] of fine) assert.equal(target(stored, input).ok, true, JSON.stringify(input));
});

test("precedence: conversion, then url, then request settings", () => {
  assert.match(reasonOf(target(website, { type: "domain", url: "not a url" })), /domain-only/);
  assert.match(reasonOf(target(website, { type: "rest_endpoint", url: "not a url", httpMethod: "FETCH" })), /URL validation/);
});

test("probe: a field that is left out or sent back unchanged changes nothing", () => {
  const stored = {
    ...website,
    httpMethod: "GET",
    expectedStatusCodes: [200, 301],
    requestHeaders: { a: "1" },
    requestBody: "",
    responseValidation: {},
    redirectValidation: null,
    responseTimeLimit: 2000,
    cacheControlNoCache: false,
    ignoreSslErrors: false,
    pingPackets: 3,
    checkRegionOverride: "vps-us-1",
  };
  assert.equal(okTarget(stored, {}).probeChanged, false);
  const resent = Object.fromEntries(Object.entries(stored).filter(([key]) => key !== "checkRegion")) as CheckUpdateInput;
  assert.equal(okTarget(stored, resent).probeChanged, false);
  // Fields that never touch the probe.
  const alertSide = { name: "Renamed", severity: 2, timezone: "UTC", immediateRecheckEnabled: false, downConfirmationAttempts: 3, peerConfirmDisabled: true, public: true, publicSlug: "x", dnsRecordTypes: ["MX"] };
  assert.equal(okTarget(stored, alertSide).probeChanged, false);

  const changes: CheckUpdateInput[] = [
    { url: "https://other.example.org" },
    { type: "redirect" },
    { checkFrequency: 10 },
    { httpMethod: "HEAD" },
    { expectedStatusCodes: [200] },
    { expectedStatusCodes: [301, 200] },
    { requestHeaders: { a: "2" } },
    { requestBody: "x" },
    { responseValidation: { containsText: ["ok"] } },
    { redirectValidation: { expectedTarget: "https://t.example.org" } },
    { responseTimeLimit: 3000 },
    { responseTimeLimit: null },
    { cacheControlNoCache: true },
    { ignoreSslErrors: true },
    { pingPackets: 4 },
    { checkRegionOverride: "vps-eu-1" },
    { checkRegionOverride: null },
  ];
  for (const input of changes) assert.equal(okTarget(stored, input).probeChanged, true, JSON.stringify(input));
});

test("probe: a field the check never had counts as null", () => {
  assert.equal(okTarget(website, { responseTimeLimit: null, redirectValidation: null, checkRegionOverride: null }).probeChanged, false);
  assert.equal(okTarget(website, { cacheControlNoCache: false }).probeChanged, true);
});

test("region: the plan is asked about only when it has no region choice and a region is at stake", () => {
  const pinned = { ...website, checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" };
  for (const tier of TIERS) {
    const choice = tier === "nano" || tier === "pro";
    const named = okTarget(pinned, { checkRegionOverride: "vps-eu-1" }, tier).regionsAtStake;
    const probe = okTarget(pinned, { checkFrequency: 10 }, tier).regionsAtStake;
    const neither = okTarget(pinned, { name: "Renamed" }, tier).regionsAtStake;
    assert.deepEqual(named, choice ? null : ["vps-eu-1", "vps-us-1", "vps-us-1"], tier);
    assert.deepEqual(probe, choice ? null : [undefined, "vps-us-1", "vps-us-1"], tier);
    assert.equal(neither, null, tier);
  }
  // Clearing the override names a region too.
  assert.deepEqual(okTarget(website, { checkRegionOverride: null }, "free").regionsAtStake, [null, undefined, "vps-eu-1"]);
});

// ── Stage 4: the fields to write ────────────────────────────────────────────

test("fields: an edit that leaves the probe alone writes the name and the time, nothing else", () => {
  const result = okPlan(website, { name: "Renamed" });
  assert.deepEqual(result.fields, { name: "Renamed", updatedAt: NOW });
  assert.equal(result.publicRequest, null);
  assert.deepEqual(result.regionFields, {});
  // An empty update still stamps the stored name and the time.
  assert.deepEqual(okPlan(website, {}).fields, { name: "Shop", updatedAt: NOW });
});

test("fields: a probe change also writes the url and puts the check at the front of the schedule", () => {
  assert.deepEqual(okPlan(website, { checkFrequency: 10 }).fields, {
    url: SITE,
    name: "Shop",
    updatedAt: NOW,
    lastChecked: 0,
    nextCheckAt: NOW,
    checkFrequency: 10,
  });
  assert.equal(okPlan(website, { url: "https://other.example.org" }).fields.url, "https://other.example.org");
});

test("fields: a domain-only check is never rescheduled and keeps its url", () => {
  const domain = { type: "domain", url: "domain://acme-shop.dev", name: "Domain", checkFrequency: 5 };
  assert.deepEqual(okPlan(domain, { url: "https://other.example.org", checkFrequency: 10, name: "Mine" }).fields, {
    name: "Mine",
    updatedAt: NOW,
    checkFrequency: 10,
  });
});

test("fields: each setting is written only when the update names it, as it is stored", () => {
  const cases: Array<[CheckUpdateInput, Record<string, unknown>]> = [
    [{ checkFrequency: 5 }, { checkFrequency: 5 }],
    [{ immediateRecheckEnabled: false }, { immediateRecheckEnabled: false }],
    [{ downConfirmationAttempts: 3 }, { downConfirmationAttempts: 3 }],
    [{ downConfirmationAttempts: null }, { downConfirmationAttempts: null }],
    [{ peerConfirmDisabled: true }, { peerConfirmDisabled: true }],
    [{ peerConfirmDisabled: "yes" }, { peerConfirmDisabled: false }],
    [{ type: "website" }, { type: "website" }],
    [{ timezone: "Europe/Copenhagen" }, { timezone: "Europe/Copenhagen" }],
    [{ timezone: "" }, { timezone: null }],
    [{ severity: 2 }, { severity: 2 }],
    [{ severity: null }, { severity: null }],
    [{ dnsRecordTypes: ["MX"] }, {}],
    [{ url: SITE }, {}],
  ];
  for (const [input, written] of cases) {
    assert.deepEqual(okPlan(website, input).fields, { name: "Shop", updatedAt: NOW, ...written }, JSON.stringify(input));
  }

  const probeCases: Array<[CheckUpdateInput, Record<string, unknown>]> = [
    [{ httpMethod: "HEAD" }, { httpMethod: "HEAD" }],
    [{ expectedStatusCodes: [204] }, { expectedStatusCodes: [204] }],
    [{ requestHeaders: { a: "1" } }, { requestHeaders: { a: "1" } }],
    [{ requestBody: "x" }, { requestBody: "x" }],
    [{ responseValidation: { containsText: ["ok"] } }, { responseValidation: { containsText: ["ok"] } }],
    [{ responseTimeLimit: 2000 }, { responseTimeLimit: 2000 }],
    [{ cacheControlNoCache: true }, { cacheControlNoCache: true }],
    [{ ignoreSslErrors: true }, { ignoreSslErrors: true }],
    [{ ignoreSslErrors: 1 }, { ignoreSslErrors: false }],
    [{ pingPackets: 5 }, { pingPackets: 5 }],
    // Out of range or not a number: the probe is rescheduled, the value is not stored.
    [{ pingPackets: 0 }, {}],
    [{ pingPackets: 6 }, {}],
    [{ pingPackets: "3" }, {}],
    [{ redirectValidation: { expectedTarget: "https://t.example.org", matchMode: "exact" } }, { redirectValidation: { expectedTarget: "https://t.example.org", matchMode: "exact" } }],
    [{ redirectValidation: {} }, { redirectValidation: null }],
  ];
  const rescheduled = { url: SITE, name: "Shop", updatedAt: NOW, lastChecked: 0, nextCheckAt: NOW };
  for (const [input, written] of probeCases) {
    assert.deepEqual(okPlan(website, input).fields, { ...rescheduled, ...written }, JSON.stringify(input));
  }
});

test("fields: they keep the order the document update has always had", () => {
  const everything = {
    name: "All", url: "https://all.example.org", checkFrequency: 10, type: "website", httpMethod: "HEAD",
    expectedStatusCodes: [204], requestHeaders: {}, requestBody: "x", responseValidation: {}, redirectValidation: null,
    immediateRecheckEnabled: true, downConfirmationAttempts: 2, peerConfirmDisabled: false, responseTimeLimit: 2500,
    cacheControlNoCache: true, ignoreSslErrors: true, checkRegionOverride: "vps-us-1", pingPackets: 2, timezone: "UTC",
    severity: 5, public: true, publicSlug: "All Of It",
  };
  const result = okPlan(website, everything);
  assert.deepEqual(Object.keys(updatePayload(result, true)), [
    "url", "name", "updatedAt", "lastChecked", "nextCheckAt", "checkFrequency", "immediateRecheckEnabled",
    "downConfirmationAttempts", "peerConfirmDisabled", "responseTimeLimit", "type", "httpMethod", "expectedStatusCodes",
    "requestHeaders", "requestBody", "responseValidation", "redirectValidation", "cacheControlNoCache", "ignoreSslErrors",
    "pingPackets", "timezone", "severity", "public", "publicSlug", "checkRegionOverride", "checkRegion",
  ]);
});

test("dns: becoming DNS starts its state, leaving DNS deletes it, staying DNS leaves it", () => {
  const dns = { type: "dns", url: "acme-shop.dev", name: "Dns", checkFrequency: 5, dnsMonitoring: { recordTypes: ["A"] } };
  const toDns = okPlan(website, { type: "dns", url: "acme-shop.dev", dnsRecordTypes: ["MX", "A"] });
  assert.deepEqual(toDns.fields.dnsMonitoring, {
    recordTypes: ["A", "MX"], baseline: {}, lastResult: {}, changes: [], autoAccept: false, autoAcceptConsecutiveCount: 0,
  });
  const defaulted = okPlan(website, { type: "dns", url: "acme-shop.dev" }).fields.dnsMonitoring as { recordTypes: string[] };
  assert.deepEqual(defaulted.recordTypes, ["A"]);

  assert.deepEqual(plan(website, { type: "dns", url: "acme-shop.dev", dnsRecordTypes: ["BOGUS"] }), {
    ok: false,
    code: "invalid-argument",
    reason: "At least one valid DNS record type is required (A, AAAA, CNAME, MX, TXT, NS, SOA)",
  });

  assert.equal(okPlan(dns, { type: "website", url: SITE }).fields.dnsMonitoring, DELETE_FIELD);
  assert.ok(!("dnsMonitoring" in okPlan(dns, { type: "dns", dnsRecordTypes: ["BOGUS"], name: "Renamed" }).fields));
  assert.ok(!("dnsMonitoring" in okPlan(website, { name: "Renamed" }).fields));
});

test("region: a plan with region choice stores what the update names", () => {
  for (const tier of ["nano", "pro"] as const) {
    assert.deepEqual(okPlan(website, { checkRegionOverride: "vps-us-1" }, { tier }).regionFields, {
      checkRegionOverride: "vps-us-1",
      checkRegion: "vps-us-1",
    });
    // null clears the pin and leaves the region to the scheduler.
    assert.deepEqual(okPlan(website, { checkRegionOverride: null }, { tier }).regionFields, { checkRegionOverride: null });
    assert.deepEqual(okPlan(website, { checkFrequency: 10 }, { tier }).regionFields, {});
  }
});

test("region: a plan without region choice is pinned to vps-eu-1, but only when we are sure of the plan", () => {
  const pinned = { ...website, checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" };
  const eu = { checkRegionOverride: "vps-eu-1", checkRegion: "vps-eu-1" };
  for (const tier of ["free", "indie"] as const) {
    assert.deepEqual(okPlan(pinned, { checkRegionOverride: "vps-us-1" }, { tier }).regionFields, eu);
    assert.deepEqual(okPlan(pinned, { checkRegionOverride: null }, { tier }).regionFields, eu);
    assert.deepEqual(okPlan(pinned, { checkFrequency: 10 }, { tier }).regionFields, eu);
    // Neither a region nor a probe change: both fields stay as they are.
    assert.deepEqual(okPlan(pinned, { name: "Renamed" }, { tier }).regionFields, {});
    // The plan could not be confirmed: nothing moves.
    assert.deepEqual(okPlan(pinned, { checkRegionOverride: "vps-us-1" }, { tier, regionLocked: false }).regionFields, {});
    assert.deepEqual(okPlan(pinned, { checkFrequency: 10 }, { tier, regionLocked: false }).regionFields, {});
  }
});

test("public fields: planned for every caller, written only for an admin", () => {
  const result = okPlan(website, { public: true, publicSlug: "My Shop", name: "Renamed" });
  assert.deepEqual(result.publicRequest, { isPublic: true, publicSlug: "My Shop" });
  assert.deepEqual(updatePayload(result, true), { name: "Renamed", updatedAt: NOW, public: true, publicSlug: "my-shop" });
  assert.deepEqual(updatePayload(result, false), { name: "Renamed", updatedAt: NOW });

  // No public field named: nothing to ask an admin lookup for, and none is written either way.
  const plain = okPlan(website, { name: "Renamed" });
  assert.equal(plain.publicRequest, null);
  assert.deepEqual(updatePayload(plain, true), { name: "Renamed", updatedAt: NOW });
});

test("public fields: a slug that cannot be read is ignored for a non-admin and fails only for an admin", () => {
  // String() throws on this. Planning must not touch it: a non-admin gets a normal save.
  const unreadable = { toString: 1 };
  const result = okPlan(website, { name: "Renamed", publicSlug: unreadable });
  assert.deepEqual(result.publicRequest, { isPublic: undefined, publicSlug: unreadable });
  assert.deepEqual(updatePayload(result, false), { name: "Renamed", updatedAt: NOW });
  assert.throws(() => updatePayload(result, true), TypeError);
});

test("payload: the region fields come last", () => {
  const result = okPlan(website, { public: false, checkRegionOverride: "vps-us-1" });
  assert.deepEqual(Object.keys(updatePayload(result, true)).slice(-3), ["public", "checkRegionOverride", "checkRegion"]);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the update rules import only other rule modules", () => {
  assert.deepEqual(directRequires("check-update-plan"), [
    "./check-defaults",
    "./check-field-rules",
    "./check-limits-policy",
    "./check-name",
    "./config",
  ]);
  assert.deepEqual(impureRequires("check-update-plan"), []);
});

// ── Follow redirects ────────────────────────────────────────────────────────

test("redirects to follow: saved, cleared by null, refused outside 0 to 10", () => {
  assert.equal(okPlan(website, { maxRedirects: 5 }).fields.maxRedirects, 5);
  assert.equal(okPlan({ ...website, maxRedirects: 5 }, { maxRedirects: 0 }).fields.maxRedirects, 0);
  assert.equal(okPlan({ ...website, maxRedirects: 5 }, { maxRedirects: null }).fields.maxRedirects, null);
  assert.equal(reasonOf(refuseUpdateInput({ maxRedirects: 11 })), "maxRedirects must be an integer between 0 and 10");
  assert.equal(codeOf(refuseUpdateInput({ maxRedirects: "5" })), "invalid-argument");
});

test("an old tab that sends no number of redirects changes nothing", () => {
  const { fields } = okPlan({ ...website, maxRedirects: 5 }, { name: "Renamed", url: SITE });
  assert.equal("maxRedirects" in fields, false);
  assert.equal("nextCheckAt" in fields, false);
});

test("a changed number probes again, the form's 0 on a check without one does not", () => {
  assert.equal(okTarget(website, { maxRedirects: 3 }).probeChanged, true);
  assert.equal(okTarget({ ...website, maxRedirects: 3 }, { maxRedirects: 0 }).probeChanged, true);
  assert.equal(okTarget({ ...website, maxRedirects: 3 }, { maxRedirects: 3 }).probeChanged, false);
  for (const stored of [website, { ...website, maxRedirects: null }]) {
    assert.equal(okTarget(stored, { maxRedirects: 0 }).probeChanged, false);
  }
});
