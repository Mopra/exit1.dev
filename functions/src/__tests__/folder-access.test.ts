import test from "node:test";
import assert from "node:assert/strict";

import {
  folderIsGranted,
  grantedFolders,
  parseGrantFolders,
  readGrantFolders,
  safeError,
  safeName,
  safeUrl,
  sharedHistoryStart,
  toSharedCheck,
  toSharedHistoryHour,
} from "../folder-access";

const OWNER = "user_owner";
const GUEST = "user_guest";

test("folder A covers A and its subfolders, never A-old", () => {
  assert.equal(folderIsGranted(["A"], "A"), true);
  assert.equal(folderIsGranted(["A"], "A/sub"), true);
  assert.equal(folderIsGranted(["A"], "A/sub/deep"), true);
  for (const folder of ["A-old", "A old", "AB", "a", "B", "B/A", "", null, undefined, 7]) {
    assert.equal(folderIsGranted(["A"], folder), false, String(folder));
  }
  assert.equal(folderIsGranted(["A/sub"], "A"), false);
});

test("an empty or broken stored list opens nothing", () => {
  for (const raw of [undefined, null, [], "A", { 0: "A" }, [""], ["A", ""], ["A", null], ["A", 5], ["/"], ["A/"], [" A"]]) {
    assert.deepEqual(readGrantFolders(raw), [], JSON.stringify(raw));
  }
  assert.deepEqual(readGrantFolders(["A", "A/sub", "B"]), ["A", "B"]);
  assert.equal(folderIsGranted([], "A"), false);
});

test("the owner's choice is cleaned, and must name a folder", () => {
  assert.deepEqual(parseGrantFolders([" /A/ ", "A/sub", "B\\C", "A"]), ["A", "B/C"]);
  for (const raw of [undefined, null, [], "A", [""], ["/"], ["A", ""], [{}], ["x".repeat(49)]]) {
    assert.throws(() => parseGrantFolders(raw), JSON.stringify(raw));
  }
  assert.throws(() => parseGrantFolders(Array.from({ length: 51 }, (_, i) => `f${i}`)));
});

test("a grant counts only for the two people named in it", () => {
  const grant = { ownerUid: OWNER, memberUid: GUEST, folders: ["A"] };
  assert.deepEqual(grantedFolders(grant, OWNER, GUEST), ["A"]);
  assert.deepEqual(grantedFolders(grant, OWNER, "user_other"), []);
  assert.deepEqual(grantedFolders(grant, "user_other", GUEST), []);
  assert.deepEqual(grantedFolders(null, OWNER, GUEST), []);
  assert.deepEqual(grantedFolders({ ...grant, folders: undefined }, OWNER, GUEST), []);
});

test("addresses lose logins, query strings, fragments and tokens", () => {
  assert.equal(safeUrl("https://example.com/"), "https://example.com");
  assert.equal(safeUrl("https://example.com/health/v2"), "https://example.com/health/v2");
  assert.equal(safeUrl("https://example.com/blog/my-post-about-2026-plans"), "https://example.com/blog/my-post-about-2026-plans");
  assert.equal(safeUrl("https://user:MARKER@example.com:8443/x?key=MARKER#MARKER"), "https://example.com:8443/x");
  assert.equal(safeUrl("tcp://user:MARKER@db.example.com:5432"), "tcp://db.example.com:5432");
  assert.equal(safeUrl("example.com:443"), "example.com");
  assert.equal(safeUrl("heartbeat://0123456789abcdef"), null);
  assert.equal(safeUrl("HEARTBEAT:MARKER"), null);
  assert.equal(safeUrl("not a url"), null);
  assert.equal(safeUrl(undefined), null);
  for (const url of [
    "https://hooks.slack.com" + "/services/T00000000/B00000000/XXXXabcdXXXX1234XXXXzzzz",
    "https://api.telegram.org/bot123456789:AAExampleExample-Example_12345/getMe",
    "https://example.com/ping/3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    "https://example.com/token/abc123",
    "https://example.com/x;session=abc123",
    "https://example.com/%73k_live_4eC39HqLyjWDarjtT1zdp7dc",
    "https://0123456789abcdef0123.example.com/",
  ]) {
    assert.match(safeUrl(url) ?? "", /\[hidden\]/, url);
    assert.doesNotMatch(safeUrl(url) ?? "", /abc123|3f2504e0|AAExample|XXXXabcd|4eC39|0123456789abcdef/, url);
  }
});

test("shorter and wrapped secrets in a path are hidden too", () => {
  for (const [url, secret] of [
    ["https://hooks.zapier.com/hooks/catch/123456/o1abcde/", "o1abcde"],
    ["https://x.webhook.office.com/webhookb2/3f2504e0-4f89-11d3-9a0c-0305e82c3301@9f2504e0-4f89-11d3-9a0c-0305e82c3302/Incoming", "3f2504e0"],
    ["https://example.com/ping/job-3f2504e0-4f89-11d3-9a0c-0305e82c3301", "3f2504e0"],
    ["https://example.com/cron/abc123def456", "abc123def456"],
    ["https://example.com/token/hunter", "hunter"],
    ["https://example.com/token-hunter2", "hunter2"],
    ["https://example.com/key:hunter2/run", "hunter2"],
    ["https://proxy.example.com/https://bob:hunter@inner.example.com/x", "hunter"],
    ["https://example.com/a%252Ftoken%252Fhunter2", "hunter2"],
    ["https://discord.com/api/webhooks/123456789012345678/x", "123456789012345678"],
    ["https://job-3f2504e0-4f89-11d3-9a0c-0305e82c3301.example.com/", "3f2504e0"],
  ]) {
    assert.ok(!(safeUrl(url) ?? "").includes(secret), `${url} gave ${safeUrl(url)}`);
  }
  for (const url of [
    "https://example.com/api/v2/users/42", "https://example.com/index.html", "https://example.com/.well-known/security.txt",
    "https://example.com/2026/12/23/launch-day", "https://example.com/en-US/page2", "https://example.com/auth/login",
    "https://example.com/token/refresh", "https://example.com/caf%C3%A9/men%C3%BC",
  ]) {
    assert.equal(safeUrl(url), url);
  }
});

test("a secret in a name is hidden when it is wrapped or labelled", () => {
  for (const name of [
    "Shop (https://bob:MARKER@example.com/a)", "site:https://bob:MARKER@example.com", "token=MARKER", "Shop key:MARKER",
    "(3f2504e0-4f89-11d3-9a0c-MARKER000000)".replace("MARKER", "abcdef"),
  ]) {
    assert.doesNotMatch(safeName(name), /MARKER|3f2504e0/, `${name} gave ${safeName(name)}`);
  }
  assert.equal(safeName("Shop (https://example.com/a)"), "Shop (https://example.com/a)");
  assert.equal(safeName("API v2: checkout 10:30"), "API v2: checkout 10:30");
});

test("a folder that would be stored but never match is refused", () => {
  assert.throws(() => parseGrantFolders(["/ A"]));
});

test("names are cleaned the same way when they hold an address", () => {
  assert.equal(safeName("Shop front"), "Shop front");
  assert.equal(safeName("Shop / checkout?"), "Shop / checkout?");
  assert.equal(safeName("example.com/a?token=MARKER"), "example.com/a");
  assert.equal(safeName("API https://u:MARKER@example.com/a?k=MARKER"), "API https://example.com/a");
  assert.equal(safeName("heartbeat://MARKER"), "Heartbeat");
  assert.equal(safeName("  "), "Unnamed check");
});

test("errors come from a fixed list, whatever the stored text holds", () => {
  const cases: Array<[string, string]> = [
    ["Response did not contain expected text: \"MARKER timeout HTTP 500\"", "The response did not have the expected content"],
    ["Response contained forbidden text: \"MARKER\"", "The response did not have the expected content"],
    ["2 JSON assertions failed: MARKER", "The response did not have the expected content"],
    ["No heartbeat ping received in 90s (expected every 60s)", "No heartbeat received in time"],
    ["TCP connect timed out after 5000ms MARKER", "Timed out"],
    ["connect ECONNREFUSED 10.0.0.1:443", "Connection refused"],
    ["getaddrinfo ENOTFOUND MARKER.internal", "The domain name could not be looked up"],
    ["HTTP 503: MARKER", "HTTP 503"],
    ["MARKER", "The check failed"],
  ];
  for (const [raw, shown] of cases) assert.equal(safeError(raw), shown, raw);
  assert.equal(safeError(""), null);
  assert.equal(safeError(null), null);
});

test("a check is shown as a fixed set of fields", () => {
  const shown = toSharedCheck("c1", {
    userId: OWNER, name: "Shop", url: "https://example.com", folder: "A", status: "offline",
    lastError: "HTTP 500", responseTime: 12, lastChecked: 34, requestHeaders: { a: "MARKER" }, brandNewField: "MARKER",
  });
  assert.deepEqual(shown, {
    id: "c1", name: "Shop", url: "https://example.com", folder: "A", status: "offline",
    responseTime: 12, lastChecked: 34, lastError: "HTTP 500",
  });
  assert.equal(toSharedCheck("c1", { status: "online", lastError: "HTTP 500" }).lastError, null);
  assert.equal(toSharedCheck("c1", { status: "online", disabled: true }).status, "disabled");
  assert.equal(toSharedCheck("c1", { status: "online", maintenanceMode: true }).status, "maintenance");
  assert.equal(toSharedCheck("c1", { status: "MARKER" }).status, "unknown");
});

test("history starts on a whole hour and never reads more than 7 days", () => {
  const week = 7 * 24 * 60 * 60 * 1000;
  for (const now of [Date.UTC(2026, 11, 23, 12), Date.UTC(2026, 11, 23, 12, 34, 56)]) {
    const start = sharedHistoryStart(now);
    assert.equal(start % (60 * 60 * 1000), 0);
    assert.ok(now - start <= week && now - start > week - 60 * 60 * 1000);
  }
});

test("a history hour carries only the listed fields", () => {
  assert.deepEqual(
    toSharedHistoryHour({ hour_ms: 3600000, down_count: 1, avg_ms: 10.4, last_error: "HTTP 500 MARKER", target_ip: "MARKER" }),
    { hour: 3600000, down: true, avgResponseTime: 10, lastError: "HTTP 500" },
  );
  assert.deepEqual(
    toSharedHistoryHour({ hour_ms: 3600000, down_count: 0, avg_ms: null, last_error: null }),
    { hour: 3600000, down: false, avgResponseTime: null, lastError: null },
  );
  assert.equal(toSharedHistoryHour({ hour_ms: "x" }), null);
});
