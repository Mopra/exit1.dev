import test from "node:test";
import assert from "node:assert/strict";

import { CHECK_STATUS_FILTERS, sanitizeCheck, sanitizeDomainExpiry } from "../public-api-check-view";

// sanitizeCheck is the allowlist between a check document and an API client.
// These tests pin the exact set of fields it returns, so an internal field
// (the owner's userId, request headers with secrets, alert bookkeeping) can
// only reach a client by a deliberate change here.

const T0 = 1_760_000_000_000;

const PUBLIC_FIELDS = [
  "id", "name", "url", "status", "lastChecked", "responseTime", "lastStatusCode", "type",
  "checkFrequency", "region", "folder", "severity", "lastError", "lastStatusChange", "regions",
  "disabled", "maintenanceMode", "maintenanceUntil", "maintenanceScheduledStart", "maintenanceRecurring",
  "sslCertificate", "domainExpiry", "lastPingAt", "createdAt", "updatedAt",
];

const fullDoc = () => ({
  id: "c1",
  userId: "user_secret",
  name: "API",
  url: "https://api.example.com/health",
  status: "online",
  lastChecked: T0,
  responseTime: 120,
  lastStatusCode: 200,
  type: "rest_endpoint",
  checkFrequency: 5,
  checkRegion: "vps-eu-1",
  folder: "prod/api",
  severity: "P2",
  lastError: null,
  lastStatusChange: T0 - 1000,
  disabled: false,
  createdAt: T0 - 5000,
  updatedAt: T0 - 10,
  // Internal: none of these may come out.
  requestHeaders: { Authorization: "Bearer secret" },
  requestBody: "{\"password\":\"secret\"}",
  responseValidation: { containsText: ["ok"] },
  httpMethod: "POST",
  expectedStatusCodes: [200],
  userTier: "pro",
  orderIndex: 3,
  nextCheckAt: T0 + 60_000,
  consecutiveFailures: 2,
  pendingDownEmail: true,
  sslAlertedState: "warning",
  urlHash: "abc",
  createdBy: "user_secret",
  accountId: "acct_secret",
  targetIp: "10.0.0.1",
  heartbeatToken: "tok_secret",
});

test("the output holds exactly the public fields", () => {
  const out = sanitizeCheck(fullDoc());
  assert.deepEqual(Object.keys(out).sort(), [...PUBLIC_FIELDS].sort());
});

test("internal fields such as userId are not in the output", () => {
  const out = sanitizeCheck(fullDoc()) as Record<string, unknown>;
  for (const field of [
    "userId", "accountId", "createdBy", "requestHeaders", "requestBody", "responseValidation", "httpMethod",
    "expectedStatusCodes", "userTier", "orderIndex", "nextCheckAt", "consecutiveFailures", "pendingDownEmail",
    "sslAlertedState", "urlHash", "targetIp", "heartbeatToken", "checkRegion",
  ]) {
    assert.equal(field in out, false, field);
  }
  assert.equal(JSON.stringify(out).includes("secret"), false);
});

test("a full check maps field by field", () => {
  assert.deepEqual(sanitizeCheck(fullDoc()), {
    id: "c1",
    name: "API",
    url: "https://api.example.com/health",
    status: "online",
    lastChecked: T0,
    responseTime: 120,
    lastStatusCode: 200,
    type: "rest_endpoint",
    checkFrequency: 5,
    region: "vps-eu-1",
    folder: "prod/api",
    severity: "P2",
    lastError: null,
    lastStatusChange: T0 - 1000,
    regions: { primary: "vps-eu-1", peer: null, regionsTotal: 1, regionsDown: 0, confirmedDown: false },
    disabled: false,
    maintenanceMode: false,
    maintenanceUntil: null,
    maintenanceScheduledStart: null,
    maintenanceRecurring: null,
    sslCertificate: null,
    domainExpiry: null,
    lastPingAt: undefined,
    createdAt: T0 - 5000,
    updatedAt: T0 - 10,
  });
});

test("a bare document gets the defaults", () => {
  assert.deepEqual(sanitizeCheck({ id: "c2", url: "https://example.com" }), {
    id: "c2",
    name: "https://example.com",
    url: "https://example.com",
    status: undefined,
    lastChecked: undefined,
    responseTime: null,
    lastStatusCode: null,
    type: "website",
    checkFrequency: null,
    region: null,
    folder: null,
    severity: null,
    lastError: null,
    lastStatusChange: null,
    regions: { primary: null, peer: null, regionsTotal: 1, regionsDown: 0, confirmedDown: false },
    disabled: false,
    maintenanceMode: false,
    maintenanceUntil: null,
    maintenanceScheduledStart: null,
    maintenanceRecurring: null,
    sslCertificate: null,
    domainExpiry: null,
    lastPingAt: undefined,
    createdAt: undefined,
    updatedAt: undefined,
  });
});

test("maintenanceUntil is shown only while maintenance mode is on", () => {
  assert.equal(sanitizeCheck({ id: "c", maintenanceMode: true, maintenanceExpiresAt: T0 }).maintenanceUntil, T0);
  assert.equal(sanitizeCheck({ id: "c", maintenanceMode: true }).maintenanceUntil, null);
  assert.equal(sanitizeCheck({ id: "c", maintenanceMode: false, maintenanceExpiresAt: T0 }).maintenanceUntil, null);
});

test("a heartbeat url is masked unless the caller may see secrets", () => {
  const doc = { id: "h1", type: "heartbeat", url: "heartbeat://tok_abc", name: "Nightly job", lastPingAt: T0 };
  const hidden = sanitizeCheck(doc);
  assert.equal(hidden.url, "heartbeat://(hidden)");
  assert.equal(hidden.name, "Nightly job");
  assert.equal(hidden.lastPingAt, T0);
  assert.equal(JSON.stringify(hidden).includes("tok_abc"), false);

  const shown = sanitizeCheck(doc, true);
  assert.equal(shown.url, "heartbeat://tok_abc");
});

test("a heartbeat token in the name is never shown, with or without secrets", () => {
  const doc = { id: "h2", type: "heartbeat", url: "heartbeat://tok_abc", name: "heartbeat://tok_abc" };
  assert.equal(sanitizeCheck(doc).name, "Heartbeat");
  assert.equal(sanitizeCheck(doc, true).name, "Heartbeat");
  // No name at all: the name falls back to the url, which is the token.
  const unnamed = sanitizeCheck({ id: "h3", type: "heartbeat", url: "heartbeat://tok_abc" });
  assert.equal(unnamed.name, "Heartbeat");
  assert.equal(JSON.stringify(unnamed).includes("tok_abc"), false);
});

test("a heartbeat url is masked by its scheme even when the type is missing", () => {
  const out = sanitizeCheck({ id: "h4", url: "  HEARTBEAT://tok_abc" });
  assert.equal(out.url, "heartbeat://(hidden)");
  assert.equal(out.lastPingAt, undefined);
  assert.equal(sanitizeCheck({ id: "h5", type: "heartbeat" }).lastPingAt, null);
});

test("sanitizeDomainExpiry shows four fields of an enabled record and nothing else", () => {
  assert.equal(sanitizeDomainExpiry(undefined), null);
  assert.equal(sanitizeDomainExpiry("x"), null);
  assert.equal(sanitizeDomainExpiry({ enabled: false, domain: "example.com" }), null);
  assert.deepEqual(
    sanitizeDomainExpiry({ enabled: true, domain: "example.com", registrar: "Acme", expiryDate: T0, daysUntilExpiry: 30, lastCheckedAt: T0, rawRdap: { secret: 1 } }),
    { domain: "example.com", registrar: "Acme", expiryDate: T0, daysUntilExpiry: 30 },
  );
  assert.deepEqual(sanitizeDomainExpiry({ enabled: true }), { domain: null, registrar: null, expiryDate: null, daysUntilExpiry: null });
  const viaCheck = sanitizeCheck({ id: "c", domainExpiry: { enabled: true, domain: "example.com", rawRdap: { secret: 1 } } });
  assert.deepEqual(viaCheck.domainExpiry, { domain: "example.com", registrar: null, expiryDate: null, daysUntilExpiry: null });
});

test("the status filter accepts five values", () => {
  assert.deepEqual([...CHECK_STATUS_FILTERS].sort(), ["all", "degraded", "offline", "online", "unknown"]);
});
