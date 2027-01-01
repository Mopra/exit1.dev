// The rules for the document a new check starts as.
import test from "node:test";
import assert from "node:assert/strict";

import {
  NO_DOMAIN_IN_INPUT,
  addRefusal,
  domainAlreadyMonitored,
  domainCheckUrl,
  heartbeatCheckUrl,
  newCheckDocument,
  newCheckHttpSettings,
  newDomainExpiry,
  unsupportedDomain,
  type NewCheckFacts,
  type NewCheckInput,
} from "../check-create-plan";
import { singleAddLimits, bulkAddLimits } from "../check-limits-policy";
import type { CheckType } from "../check-helpers";
import { directRequires, impureRequires } from "./pure-imports";

const NOW = 1_800_000_000_000;
const SITE = "https://acme-shop.dev";

const facts = (extra: Partial<NewCheckFacts> = {}): NewCheckFacts => ({
  uid: "user_1",
  tier: "pro",
  now: NOW,
  type: "website",
  name: "Shop",
  url: SITE,
  decision: { ok: true, checkFrequency: 5, checkRegion: "vps-eu-1", checkRegionOverride: null, dnsRecordTypes: ["A"] },
  adminFields: {},
  ...extra,
});
const document = (input: NewCheckInput = {}, extra: Partial<NewCheckFacts> = {}) => newCheckDocument(input, facts(extra));

// ── Refusals ────────────────────────────────────────────────────────────────

test("an account at its cap or over a rate limit is told which", () => {
  const limits = singleAddLimits(50);
  const cases = [
    ["cap", "You have reached the maximum of 50 checks for your plan. Please delete some checks or upgrade your plan to add more."],
    ["minute", "Rate limit exceeded: Maximum 10 checks per minute. Please wait before adding more."],
    ["hour", "Rate limit exceeded: Maximum 100 checks per hour. Please wait before adding more."],
    ["day", "Rate limit exceeded: Maximum 500 checks per day. Please wait before adding more."],
  ] as const;
  for (const [reason, words] of cases) {
    assert.deepEqual(addRefusal(reason, limits), { ok: false, code: "resource-exhausted", reason: words });
  }
  assert.match(addRefusal("cap", bulkAddLimits(1000)).reason, /maximum of 1000 checks/);
});

test("domain refusals", () => {
  assert.deepEqual(NO_DOMAIN_IN_INPUT, {
    ok: false,
    code: "invalid-argument",
    reason: 'Could not extract a domain. Enter a bare domain like "example.com".',
  });
  assert.deepEqual(unsupportedDomain("TLD not supported"), { ok: false, code: "invalid-argument", reason: "TLD not supported" });
  assert.equal(unsupportedDomain(undefined).reason, "Domain not supported");
  assert.equal(unsupportedDomain("").reason, "Domain not supported");
  assert.deepEqual(domainAlreadyMonitored("acme-shop.dev", "Shop"), {
    ok: false,
    code: "already-exists",
    reason: 'Domain "acme-shop.dev" is already monitored on check "Shop"',
  });
});

test("synthetic urls and the expiry state a domain check starts with", () => {
  assert.equal(heartbeatCheckUrl("abc123"), "heartbeat://abc123");
  assert.equal(domainCheckUrl("acme-shop.dev"), "domain://acme-shop.dev");
  assert.deepEqual(newDomainExpiry("acme-shop.dev", NOW, [30, 14, 7, 1]), {
    enabled: true,
    domain: "acme-shop.dev",
    status: "unknown",
    lastCheckedAt: 0,
    nextCheckAt: NOW,
    consecutiveErrors: 0,
    alertThresholds: [30, 14, 7, 1],
    alertsSent: [],
  });
});

// ── Request settings ────────────────────────────────────────────────────────

test("request settings: only types that send an HTTP request have them", () => {
  const http: CheckType[] = ["website", "rest_endpoint", "llm", "redirect"];
  const other: CheckType[] = ["tcp", "udp", "ping", "websocket", "dns", "heartbeat", "domain"];
  for (const type of http) assert.ok(newCheckHttpSettings(type, {}), type);
  for (const type of other) assert.equal(newCheckHttpSettings(type, { httpMethod: "GET" }), null, type);
});

test("request settings: the defaults of each type", () => {
  const defaults = (type: CheckType) => newCheckHttpSettings(type, {})!;
  assert.deepEqual(defaults("website"), {
    httpMethod: "GET",
    expectedStatusCodes: [200, 201, 202, 204, 301, 302, 303, 307, 308, 401, 403],
    requestHeaders: {},
    requestBody: "",
    responseValidation: {},
    cacheControlNoCache: false,
    ignoreSslErrors: false,
  });
  assert.equal(defaults("rest_endpoint").httpMethod, "GET");
  assert.deepEqual(defaults("rest_endpoint").expectedStatusCodes, [200, 201, 202, 204, 401, 403]);
  assert.equal(defaults("llm").httpMethod, "POST");
  assert.deepEqual(defaults("llm").expectedStatusCodes, [200]);
  assert.deepEqual(defaults("redirect").expectedStatusCodes, [301, 302, 303, 307, 308]);
});

test("request settings: what the request names is kept, loose values fall back", () => {
  const named = newCheckHttpSettings("rest_endpoint", {
    httpMethod: "POST",
    expectedStatusCodes: [201],
    requestHeaders: { authorization: "Bearer x" },
    requestBody: "{}",
    responseValidation: { containsText: ["ok"] },
    cacheControlNoCache: true,
    ignoreSslErrors: true,
  });
  assert.deepEqual(named, {
    httpMethod: "POST",
    expectedStatusCodes: [201],
    requestHeaders: { authorization: "Bearer x" },
    requestBody: "{}",
    responseValidation: { containsText: ["ok"] },
    cacheControlNoCache: true,
    ignoreSslErrors: true,
  });

  const loose = newCheckHttpSettings("website", {
    httpMethod: "",
    expectedStatusCodes: [],
    // Only a field that is left out gets the default: null is stored as sent.
    requestHeaders: null,
    requestBody: null,
    responseValidation: null,
    cacheControlNoCache: "yes",
    ignoreSslErrors: 1,
  })!;
  assert.equal(loose.httpMethod, "GET");
  assert.equal(loose.expectedStatusCodes.length, 11);
  assert.equal(loose.requestHeaders, null);
  assert.equal(loose.requestBody, null);
  assert.equal(loose.responseValidation, null);
  assert.equal(loose.cacheControlNoCache, false);
  assert.equal(loose.ignoreSslErrors, false);
  assert.equal(newCheckHttpSettings("website", { expectedStatusCodes: "200" })!.expectedStatusCodes.length, 11);
});

// ── The document ────────────────────────────────────────────────────────────

test("document: a plain website check, field for field and in order", () => {
  const created = document();
  assert.deepEqual(created, {
    url: SITE,
    name: "Shop",
    userId: "user_1",
    userTier: "pro",
    checkRegion: "vps-eu-1",
    checkFrequency: 5,
    consecutiveFailures: 0,
    lastFailureTime: null,
    disabled: false,
    immediateRecheckEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
    downtimeCount: 0,
    lastDowntime: null,
    status: "unknown",
    lastChecked: 0,
    nextCheckAt: NOW,
    type: "website",
    httpMethod: "GET",
    expectedStatusCodes: [200, 201, 202, 204, 301, 302, 303, 307, 308, 401, 403],
    requestHeaders: {},
    requestBody: "",
    responseValidation: {},
    cacheControlNoCache: false,
    ignoreSslErrors: false,
  });
  assert.deepEqual(Object.keys(created).slice(0, 6), ["url", "name", "userId", "userTier", "checkRegion", "checkFrequency"]);
});

test("document: a check without a name is named after its url", () => {
  assert.equal(document({}, { name: undefined }).name, SITE);
  assert.equal(document({}, { name: undefined, type: "heartbeat", url: "heartbeat://abc" }).name, "heartbeat://abc");
});

test("document: the region override is stored only for a pinned check", () => {
  assert.ok(!("checkRegionOverride" in document()));
  const pinned = document({}, {
    decision: { ok: true, checkFrequency: 1, checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1", dnsRecordTypes: ["A"] },
  });
  assert.equal(pinned.checkRegion, "vps-us-1");
  assert.equal(pinned.checkRegionOverride, "vps-us-1");
  assert.equal(pinned.checkFrequency, 1);
  assert.deepEqual(Object.keys(pinned).slice(4, 7), ["checkRegion", "checkRegionOverride", "checkFrequency"]);
});

test("document: when the first probe is due", () => {
  assert.equal(document().nextCheckAt, NOW);
  assert.equal(document({ runImmediately: false }).nextCheckAt, NOW);
  assert.equal(document({ runImmediately: "yes" }).nextCheckAt, NOW);
  // Run inline by the caller: the scheduler waits a full interval (give or take its jitter).
  const later = document({ runImmediately: true }).nextCheckAt as number;
  assert.ok(later > NOW + 4 * 60_000 && later < NOW + 6 * 60_000, String(later - NOW));
  // Domain-only checks are never probed by the uptime scheduler.
  assert.equal(document({}, { type: "domain", url: "domain://acme-shop.dev" }).nextCheckAt, null);
  assert.equal(document({ runImmediately: true }, { type: "domain", url: "domain://acme-shop.dev" }).nextCheckAt, null);
});

test("document: optional settings are stored only when they are usable", () => {
  const cases: Array<[NewCheckInput, Record<string, unknown>]> = [
    [{ responseTimeLimit: 2000 }, { responseTimeLimit: 2000 }],
    [{ responseTimeLimit: null }, {}],
    [{ responseTimeLimit: "2000" }, {}],
    [{ downConfirmationAttempts: 3 }, { downConfirmationAttempts: 3 }],
    [{ downConfirmationAttempts: null }, {}],
    [{ pingPackets: 1 }, { pingPackets: 1 }],
    [{ pingPackets: 5 }, { pingPackets: 5 }],
    [{ pingPackets: 0 }, {}],
    [{ pingPackets: 6 }, {}],
    [{ pingPackets: "3" }, {}],
    [{ severity: 2 }, { severity: 2 }],
    [{ severity: null }, {}],
    [{ timezone: "Europe/Copenhagen" }, { timezone: "Europe/Copenhagen" }],
    [{ timezone: "" }, {}],
    [{ timezone: 5 }, {}],
  ];
  const plain = document();
  for (const [input, stored] of cases) {
    assert.deepEqual(document(input), { ...plain, ...stored }, JSON.stringify(input));
  }
});

test("document: types that send no HTTP request carry no request settings", () => {
  const tcp = document({ httpMethod: "GET", expectedStatusCodes: [200], requestHeaders: { a: "b" } }, { type: "tcp", url: "tcp://acme-shop.dev:443" });
  for (const key of ["httpMethod", "expectedStatusCodes", "requestHeaders", "requestBody", "responseValidation", "cacheControlNoCache", "ignoreSslErrors"]) {
    assert.ok(!(key in tcp), key);
  }
  assert.equal(tcp.type, "tcp");
});

test("document: a redirect rule is kept for redirect checks only", () => {
  const rule = { expectedTarget: "https://to.example.org", matchMode: "exact" };
  assert.deepEqual(document({ redirectValidation: rule }, { type: "redirect" }).redirectValidation, rule);
  assert.deepEqual(
    document({ redirectValidation: { expectedTarget: "https://to.example.org" } }, { type: "redirect" }).redirectValidation,
    { expectedTarget: "https://to.example.org", matchMode: "contains" },
  );
  assert.ok(!("redirectValidation" in document({ redirectValidation: {} }, { type: "redirect" })));
  assert.ok(!("redirectValidation" in document({ redirectValidation: rule }, { type: "website" })));
});

test("document: DNS, heartbeat and domain checks start with their own state", () => {
  const dns = document({}, {
    type: "dns",
    url: "acme-shop.dev",
    decision: { ok: true, checkFrequency: 5, checkRegion: "vps-eu-1", checkRegionOverride: null, dnsRecordTypes: ["A", "MX"] },
  });
  assert.deepEqual(dns.dnsMonitoring, {
    recordTypes: ["A", "MX"], baseline: {}, lastResult: {}, changes: [], autoAccept: false, autoAcceptConsecutiveCount: 0,
  });
  assert.ok(!("dnsMonitoring" in document()));

  const heartbeat = document({}, { type: "heartbeat", url: "heartbeat://abc", heartbeatToken: "abc" });
  assert.equal(heartbeat.heartbeatToken, "abc");
  assert.equal(heartbeat.lastPingAt, null);
  assert.equal(heartbeat.lastPingMetadata, null);
  assert.ok(!("heartbeatToken" in document()));
  assert.ok(!("lastPingAt" in document()));

  const expiry = newDomainExpiry("acme-shop.dev", NOW, [30, 14, 7, 1]);
  const domain = document({}, { type: "domain", url: "domain://acme-shop.dev", domainExpiry: expiry });
  assert.deepEqual(domain.domainExpiry, expiry);
  assert.ok(!("domainExpiry" in document()));
});

test("document: the admin's public fields go last, and nothing public is stored without them", () => {
  const created = document({}, { adminFields: { public: true, publicSlug: "shop" } });
  assert.deepEqual(Object.keys(created).slice(-2), ["public", "publicSlug"]);
  assert.equal(created.public, true);
  assert.ok(!("public" in document()));
  assert.ok(!("publicSlug" in document()));
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the create rules import only other rule modules", () => {
  assert.deepEqual(directRequires("check-create-plan"), ["./check-defaults", "./check-field-rules", "./config"]);
  assert.deepEqual(impureRequires("check-create-plan"), []);
});

test("redirects to follow: kept for every type that sends an HTTP request, left out otherwise", () => {
  for (const type of ["website", "rest_endpoint", "llm", "redirect"] as CheckType[]) {
    assert.equal(document({ maxRedirects: 4 }, { type }).maxRedirects, 4, type);
    assert.equal(document({ maxRedirects: 0 }, { type }).maxRedirects, 0, type);
    for (const input of [{}, { maxRedirects: null }]) assert.equal("maxRedirects" in document(input, { type }), false, type);
  }
  assert.equal("maxRedirects" in document({ maxRedirects: 4 }, { type: "tcp" }), false);
});
