import test from "node:test";
import assert from "node:assert/strict";

import { getRouteName, getRequiredScope, parseBigQueryTimestamp } from "../public-api-routes";

// The route name picks the rate limit bucket and, through getRequiredScope, the
// scope a credential must hold. Both tables below were produced by running the
// code as it stood before the functions moved out of public-api.ts, and are
// frozen here: a change to either is a change to who may call what.

const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

// Every name getRouteName can return, with the scope it needs per method (in METHODS order).
const SCOPE_BY_ROUTE: Record<string, readonly [string, string, string, string, string]> = {
  account_get:           ["checks:read", "checks:read", "checks:read", "checks:read", "checks:read"],
  alerts_default:        ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_email_get:      ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_email_test:     ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_email_update:   ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_webhook_create: ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_webhook_delete: ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_webhook_test:   ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  alerts_webhooks_list:  ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"],
  checks_create:         ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_delete:         ["checks:delete", "checks:delete", "checks:delete", "checks:delete", "checks:delete"],
  checks_detail:         ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_history:        ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_list:           ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_stats:          ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_status:         ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_toggle:         ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  checks_update:         ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  default:               ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  status_pages_snapshot: ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  sla_reports_detail:    ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
  sla_reports_list:      ["checks:read", "checks:write", "checks:write", "checks:read", "checks:read"],
};

// Method and path pairs: [route name, required scope] per method (in METHODS order).
const ROUTES: Record<string, readonly (readonly [string, string])[]> = {
  "/v1/public/checks": [
    ["checks_list", "checks:read"],
    ["checks_create", "checks:write"],
    ["checks_list", "checks:write"],
    ["checks_list", "checks:read"],
    ["checks_list", "checks:read"],
  ],
  "/v1/public/checks/status": [
    ["checks_status", "checks:read"],
    ["checks_detail", "checks:write"],
    ["checks_update", "checks:write"],
    ["checks_detail", "checks:read"],
    ["checks_delete", "checks:delete"],
  ],
  "/v1/public/checks/abc": [
    ["checks_detail", "checks:read"],
    ["checks_detail", "checks:write"],
    ["checks_update", "checks:write"],
    ["checks_detail", "checks:read"],
    ["checks_delete", "checks:delete"],
  ],
  "/v1/public/checks/abc/history": [
    ["checks_history", "checks:read"],
    ["checks_history", "checks:write"],
    ["checks_history", "checks:write"],
    ["checks_history", "checks:read"],
    ["checks_history", "checks:read"],
  ],
  "/v1/public/checks/abc/stats": [
    ["checks_stats", "checks:read"],
    ["checks_stats", "checks:write"],
    ["checks_stats", "checks:write"],
    ["checks_stats", "checks:read"],
    ["checks_stats", "checks:read"],
  ],
  "/v1/public/checks/abc/toggle": [
    ["checks_toggle", "checks:read"],
    ["checks_toggle", "checks:write"],
    ["checks_toggle", "checks:write"],
    ["checks_toggle", "checks:read"],
    ["checks_toggle", "checks:read"],
  ],
  "/v1/public/checks/abc/regenerate-token": [
    ["default", "checks:read"],
    ["default", "checks:write"],
    ["default", "checks:write"],
    ["default", "checks:read"],
    ["default", "checks:read"],
  ],
  "/v1/public/checks/abc/accept-baseline": [
    ["default", "checks:read"],
    ["default", "checks:write"],
    ["default", "checks:write"],
    ["default", "checks:read"],
    ["default", "checks:read"],
  ],
  "/v1/public/account": [
    ["account_get", "checks:read"],
    ["account_get", "checks:read"],
    ["account_get", "checks:read"],
    ["account_get", "checks:read"],
    ["account_get", "checks:read"],
  ],
  "/v1/public/account/extra": [
    ["default", "checks:read"],
    ["default", "checks:write"],
    ["default", "checks:write"],
    ["default", "checks:read"],
    ["default", "checks:read"],
  ],
  "/v1/public/sla-reports": [
    ["sla_reports_list", "checks:read"],
    ["sla_reports_list", "checks:write"],
    ["sla_reports_list", "checks:write"],
    ["sla_reports_list", "checks:read"],
    ["sla_reports_list", "checks:read"],
  ],
  "/v1/public/sla-reports/r1": [
    ["sla_reports_detail", "checks:read"],
    ["sla_reports_detail", "checks:write"],
    ["sla_reports_detail", "checks:write"],
    ["sla_reports_detail", "checks:read"],
    ["sla_reports_detail", "checks:read"],
  ],
  "/v1/public/status-pages/p1/snapshot": [
    ["status_pages_snapshot", "checks:read"],
    ["status_pages_snapshot", "checks:write"],
    ["status_pages_snapshot", "checks:write"],
    ["status_pages_snapshot", "checks:read"],
    ["status_pages_snapshot", "checks:read"],
  ],
  "/v1/public/alerts": [
    ["alerts_default", "alerts:read"],
    ["alerts_default", "alerts:write"],
    ["alerts_default", "alerts:write"],
    ["alerts_default", "alerts:write"],
    ["alerts_default", "alerts:write"],
  ],
  "/v1/public/alerts/email": [
    ["alerts_email_get", "alerts:read"],
    ["alerts_email_get", "alerts:write"],
    ["alerts_email_update", "alerts:write"],
    ["alerts_email_get", "alerts:write"],
    ["alerts_email_get", "alerts:write"],
  ],
  "/v1/public/alerts/email/test": [
    ["alerts_email_test", "alerts:read"],
    ["alerts_email_test", "alerts:write"],
    ["alerts_email_test", "alerts:write"],
    ["alerts_email_test", "alerts:write"],
    ["alerts_email_test", "alerts:write"],
  ],
  "/v1/public/alerts/webhooks": [
    ["alerts_webhooks_list", "alerts:read"],
    ["alerts_webhook_create", "alerts:write"],
    ["alerts_webhooks_list", "alerts:write"],
    ["alerts_webhooks_list", "alerts:write"],
    ["alerts_webhooks_list", "alerts:write"],
  ],
  "/v1/public/alerts/webhooks/w1": [
    ["alerts_webhook_delete", "alerts:read"],
    ["alerts_webhook_delete", "alerts:write"],
    ["alerts_webhook_delete", "alerts:write"],
    ["alerts_webhook_delete", "alerts:write"],
    ["alerts_webhook_delete", "alerts:write"],
  ],
  "/v1/public/alerts/webhooks/w1/test": [
    ["alerts_webhook_test", "alerts:read"],
    ["alerts_webhook_test", "alerts:write"],
    ["alerts_webhook_test", "alerts:write"],
    ["alerts_webhook_test", "alerts:write"],
    ["alerts_webhook_test", "alerts:write"],
  ],
  "/v1/public/alerts/sms": [
    ["alerts_default", "alerts:read"],
    ["alerts_default", "alerts:write"],
    ["alerts_default", "alerts:write"],
    ["alerts_default", "alerts:write"],
    ["alerts_default", "alerts:write"],
  ],
  "/v1/public": [
    ["default", "checks:read"],
    ["default", "checks:write"],
    ["default", "checks:write"],
    ["default", "checks:read"],
    ["default", "checks:read"],
  ],
  "/v1/public/unknown": [
    ["default", "checks:read"],
    ["default", "checks:write"],
    ["default", "checks:write"],
    ["default", "checks:read"],
    ["default", "checks:read"],
  ],
};

const segmentsOf = (path: string) => path.split("/").filter(Boolean);

test("every route name has a pinned scope per method", () => {
  for (const [route, scopes] of Object.entries(SCOPE_BY_ROUTE)) {
    METHODS.forEach((method, i) => {
      assert.equal(getRequiredScope(method, route), scopes[i], `${method} ${route}`);
    });
  }
});

test("each method and path maps to its pinned route name and scope", () => {
  for (const [path, rows] of Object.entries(ROUTES)) {
    METHODS.forEach((method, i) => {
      const route = getRouteName(segmentsOf(path), method);
      assert.equal(route, rows[i][0], `${method} ${path}`);
      assert.equal(getRequiredScope(method, route), rows[i][1], `${method} ${path}`);
    });
  }
});

test("the path table reaches every route name, and no name is unpinned", () => {
  const reached = new Set<string>();
  for (const [path, rows] of Object.entries(ROUTES)) {
    METHODS.forEach((method, i) => {
      reached.add(getRouteName(segmentsOf(path), method));
      assert.ok(rows[i][0] in SCOPE_BY_ROUTE, `${rows[i][0]} has no pinned scope`);
    });
  }
  assert.deepEqual([...reached].sort(), Object.keys(SCOPE_BY_ROUTE).sort());
});

test("alert routes never accept a checks scope, and only GET is a read", () => {
  for (const [route, scopes] of Object.entries(SCOPE_BY_ROUTE)) {
    if (!route.startsWith("alerts_")) continue;
    assert.deepEqual([...scopes], ["alerts:read", "alerts:write", "alerts:write", "alerts:write", "alerts:write"], route);
  }
});

test("deleting a check needs checks:delete whatever the method", () => {
  assert.equal(getRouteName(segmentsOf("/v1/public/checks/abc"), "DELETE"), "checks_delete");
  for (const method of METHODS) assert.equal(getRequiredScope(method, "checks_delete"), "checks:delete");
});

test("/checks/status wins over /checks/:id for GET only", () => {
  assert.equal(getRouteName(segmentsOf("/v1/public/checks/status"), "GET"), "checks_status");
  assert.equal(getRouteName(segmentsOf("/v1/public/checks/status"), "PATCH"), "checks_update");
  assert.equal(getRouteName(segmentsOf("/v1/public/checks/status"), "DELETE"), "checks_delete");
});

test("parseBigQueryTimestamp reads the shapes BigQuery returns", () => {
  const T = Date.UTC(2026, 0, 2, 3, 4, 5);
  const iso = new Date(T).toISOString();
  assert.equal(parseBigQueryTimestamp({ value: iso }, "e1", 7), T);
  assert.equal(parseBigQueryTimestamp(new Date(T), "e1", 7), T);
  assert.equal(parseBigQueryTimestamp(T, "e1", 7), T);
  assert.equal(parseBigQueryTimestamp(iso, "e1", 7), T);
});

test("parseBigQueryTimestamp falls back on anything it cannot read", () => {
  for (const bad of [null, undefined, 0, "", -5, NaN, "not a date", { value: "not a date" }, { value: "" }, { value: 5 }, {}, true]) {
    assert.equal(parseBigQueryTimestamp(bad, "e1", 7), 7, String(bad));
  }
  const before = Date.now();
  const now = parseBigQueryTimestamp(null, "e1");
  assert.ok(now >= before && now <= Date.now());
});
