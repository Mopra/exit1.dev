// Every shape below is a real one from check_history_new, with names and addresses replaced.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CauseCode } from "../account-report-types";
import { causeOf, httpStatus } from "../report-cause";
import { BlockedAddressError } from "../ssrf-guard";
import { evaluateResponseValidation, type ResponseValidation } from "../response-validation";

const SHAPES: Array<[CauseCode, number | null, string | null]> = [
  ["timeout", -1, "CONNECT timeout after 15000ms"],
  ["timeout", -1, "TTFB timeout after 15000ms"],
  ["timeout", -1, "TLS timeout after 15000ms"],
  ["timeout", -1, "TCP connect timed out after 10000ms"],
  ["timeout", -1, "WebSocket handshake timed out after 10000ms"],
  ["timeout", 0, "connect ETIMEDOUT 203.0.113.9:443"],
  ["server_error", 500, "HTTP 500: Internal Server Error"],
  ["server_error", 500, "HTTP 500: INKApi Error"],
  ["server_error", 520, "HTTP 520: <none>"],
  ["server_error", 597, "HTTP 597: Unknown"],
  ["gateway", 502, "HTTP 502: Bad Gateway"],
  ["gateway", 502, "WebSocket upgrade failed: HTTP 502"],
  ["gateway", 503, "HTTP 503: Service Temporarily Unavailable"],
  ["gateway", 504, "HTTP 504: Gateway Time-out"],
  ["origin_unreachable", 521, "HTTP 521: <none>"],
  ["origin_unreachable", 522, "Expected redirect but got HTTP 522"],
  ["origin_unreachable", 523, "HTTP 523"],
  ["origin_unreachable", 525, "HTTP 525: Origin SSL Handshake Error"],
  ["origin_unreachable", 526, "HTTP 526: <none>"],
  ["origin_unreachable", 530, "HTTP 530: <none>"],
  ["not_found", 404, "HTTP 404: Not Found"],
  ["denied", 401, "Unexpected status code: 401"],
  ["denied", 403, "Unexpected status code: 403"],
  ["rate_limited", 429, "HTTP 429: Too Many Requests"],
  ["unexpected_status", 302, "Unexpected status code: 302"],
  ["unexpected_status", 405, "HTTP 405: Method Not Allowed"],
  ["unexpected_status", 200, "Expected redirect but got HTTP 200"],
  ["refused", 0, "connect ECONNREFUSED 203.0.113.9:443"],
  ["refused", 0, "recvmsg ECONNREFUSED"],
  ["reset", 0, "read ECONNRESET"],
  ["reset", 0, "socket hang up"],
  ["reset", 0, "Client network socket disconnected before secure TLS connection was established"],
  ["reset", 0, "write EPROTO C0BC7F:error:0A000438:SSL routines:ssl3_read_bytes:tlsv1 alert internal error:../deps/openssl/ssl/record/rec_layer_s3.c:916:SSL alert number 80\n"],
  ["dns", 0, "queryA ENOTFOUND www.example.com"],
  ["dns", 0, "queryA ENODATA example.com"],
  ["dns", 0, "queryA ESERVFAIL example.com"],
  ["dns", 0, "queryA ETIMEOUT example.com"],
  ["dns", 0, "queryA ECONNREFUSED example.com"],
  ["dns", 0, "getaddrinfo EAI_AGAIN example.com"],
  ["cert_expired", 0, "certificate has expired"],
  ["cert_invalid", 0, "self-signed certificate"],
  ["cert_invalid", 0, "self-signed certificate in certificate chain"],
  ["cert_invalid", 0, "unable to verify the first certificate"],
  ["cert_invalid", 0, "Hostname/IP does not match certificate's altnames: Host: example.com. is not in the cert's altnames: DNS:example.org"],
  ["content", 200, "Response did not contain expected text: \"Opening hours\""],
  ["content", 200, "JSONPath $.status expected \"ok\", got \"degraded\""],
  ["content", 404, "JSONPath validation failed: response body is not valid JSON"],
  ["ping", 0, "Ping failed: Command failed: ping -c 3 -W 10 example.com\n"],
  ["heartbeat", 0, "No heartbeat ping received in 421s (expected every 300s)"],
  ["unreachable", 0, "connect EHOSTUNREACH 203.0.113.9:443"],
  ["unreachable", 0, "connect ENETUNREACH 2001:db8::9:443"],
  ["too_slow", 200, "Response time 1900ms exceeded limit of 1500ms"],
  // Unclear, so we say nothing.
  ["other", 0, ""],
  ["other", null, null],
  // Our own failure, not the customer's.
  ["our_error", 0, "alertSettings(user_x) timed out after 15000ms"],
];

test("every known error shape gives its code", () => {
  for (const [cause, status, error] of SHAPES) assert.equal(causeOf(error, status), cause, `${status} ${error}`);
});

const ROOT = join(__dirname, "../../..");
const sources = new Map<string, string>();

/** The text as the code writes it: fails when the template is no longer in that file. */
function written(file: string, template: string, ...values: Array<string | number>): string {
  if (!sources.has(file)) sources.set(file, readFileSync(join(ROOT, file), "utf8"));
  assert.ok(sources.get(file)!.includes(template), file + " no longer writes: " + template);
  const left = [...values];
  const text = template.slice(1, -1).replace(/\$\{[^}]*\}/g, () => String(left.shift()));
  assert.equal(left.length, 0);
  assert.doesNotMatch(text, /undefined/);
  return text;
}

test("every failed content rule is content, in the words of the rule check itself", () => {
  const failing: Array<[RegExp, string, ResponseValidation]> = [
    [/^Response did not contain expected text/, "{}", { containsText: ["hours"] }],
    [/^Response did not contain any of/, "{}", { containsText: ["a", "b"], containsTextMode: "any" }],
    [/^Response contained forbidden text/, "HTTP 503: ETIMEDOUT", { notContainsText: ["etimedout"] }],
    [/^JSONPath validation failed/, "<html>", { jsonPath: "$.a" }],
    [/^JSONPath \$\.a did not match/, "{}", { jsonPath: "$.a", jsonPathOperator: "exists" }],
    [/^JSONPath \$\.a expected/, '{"a":1}', { jsonPath: "$.a", expectedValue: 2 }],
    [/^Unsupported or invalid JSONPath/, "{}", { jsonPath: "$..a" }],
    [/^2 JSON assertions failed/, "{}", { jsonAssertions: [{ path: "$.a", operator: "exists" }, { path: "$.b", operator: "exists" }] }],
    [/^No JSON assertion passed/, "{}", { jsonAssertions: [{ path: "$.a", operator: "exists" }, { path: "$.b", operator: "exists" }], jsonAssertionsMode: "any" }],
  ];
  for (const [shape, body, rules] of failing) {
    const { passed, reason } = evaluateResponseValidation(body, rules);
    assert.equal(passed, false);
    assert.match(reason ?? "", shape);
    assert.equal(causeOf(reason ?? null, 200), "content", reason);
  }
  const broken = evaluateResponseValidation('{"a":', { jsonPath: "$.a" }, { bytes: 5, why: "broken" });
  assert.equal(causeOf(broken.reason ?? null, 200), "content", broken.reason);
});

test("texts of the probes, taken from the code that writes them", () => {
  const utils = "functions/src/check-utils.ts";
  const cases: Array<[CauseCode, number, string]> = [
    ["content", 200, written(utils, "'Response validation failed: expected text not found in response'")],
    ["dns", -1, written(utils, "`${stage} timeout after ${timeoutMs}ms`", "DNS", 15000)],
    ["timeout", -1, written(utils, "`${stage} timeout after ${timeoutMs}ms`", "CONNECT", 15000)],
    ["timeout", -1, written(utils, "`Request timed out after ${totalTimeoutMs}ms`", 15000)],
    ["timeout", -1, written(utils, "`TCP connect timed out after ${timeoutMs}ms`", 10000)],
    ["timeout", -1, written(utils, "`WebSocket handshake timed out after ${timeoutMs}ms`", 10000)],
    ["dns", 0, written(utils, "`Domain not found (NXDOMAIN): ${domain}`", "example.com")],
    ["dns", 0, written(utils, "`DNS query failed for ${rt}: ${errMsg}`", "A", "queryA ECONNREFUSED example.com")],
    ["dns", 0, written("functions/src/dns-cache.ts", '"DNS resolve timeout"')],
    ["dns", 0, written("functions/src/dns-cache.ts", "`DNS resolution failed for ${hostname}`", "example.com")],
    ["ping", 0, written(utils, "`Ping failed: ${error.message}`", "Command failed: ping -c 3 -W 10 example.com")],
    // Our own failure: the program did not start.
    ["our_error", 0, written(utils, "`Ping failed: ${error.message}`", "spawn ping EAGAIN")],
    ["unexpected_status", 302, written(utils, "`Unexpected status code: ${httpResult.statusCode}`", 302)],
  ];
  cases.push(["too_slow", 200, written(utils, "`Response time ${result.responseTime}ms exceeded limit of ${limitMs}ms`", 1900, 1500)]);
  for (const file of ["functions/src/checks.ts", "vps/src/runner.ts"]) {
    cases.push(["heartbeat", 0, written(file, "`No heartbeat ping received in ${Math.round(elapsed / 1000)}s (expected every ${Math.round(checkFreqMs / 1000)}s)`", 421, 300)]);
  }
  for (const [cause, status, text] of cases) assert.equal(causeOf(text, status), cause, text);
});

test("a target we refuse to check, in the words of the guard itself", () => {
  const refused = [
    new BlockedAddressError("203.0.113.9", "203.0.113.9", "monitoring server"),
    new BlockedAddressError("example.com", "203.0.113.9", "monitoring server"),
    new BlockedAddressError("2001:db8::1", "2001:db8::1", "documentation"),
  ];
  // The table keeps the first 200 characters.
  for (const { message } of refused) assert.equal(causeOf(message.slice(0, 200), 0), "target_not_allowed", message);
});

test("a name that points to an address that is not public is an outage of the target", () => {
  for (const error of [
    new BlockedAddressError("example.com", "10.0.0.1", "private"),
    new BlockedAddressError("example.com", "::1", "loopback"),
    // The reason is cut off here.
    new BlockedAddressError(`${"a".repeat(150)}.example.com`, "10.0.0.1", "private"),
  ]) assert.equal(causeOf(error.message.slice(0, 200), 0), "target_resolves_private", error.message);
});

test("our own reads that timed out, by the labels the runner gives them", () => {
  const runner = "vps/src/runner.ts";
  for (const label of ["`alertSettings(${uid})`", "`getUserTier(${uid})`"]) {
    const text = written(runner, "`${label} timed out after ${ms}ms`", written(runner, label, "user_2abC"), 15000);
    assert.equal(causeOf(text, 0), "our_error", text);
  }
});

test("a text that only looks like one of ours is not ours", () => {
  for (const text of [
    "Blocked target", "Blocked target: by policy", "blocked target: 10.0.0.1, which is not a public address (private)",
    "upstream said: Blocked target: 10.0.0.1, which is not a public address (private)",
    "loadSettings(user_x) timed out after 15000ms", "alertSettings() timed out after 15000ms",
    "alertSettings(user_x) timed out after 15000ms at /app/index.js", "Error: getUserTier(user_x) timed out after 15000ms",
  ]) assert.equal(causeOf(text, 0), "other", text);
  // With an HTTP answer the text came from the customer's server.
  assert.equal(causeOf("HTTP 500: alertSettings(user_x) timed out after 15000ms", 500), "server_error");
  assert.equal(causeOf("Blocked target: 10.0.0.1, which is not a public address (private)", 403), "denied");
  assert.equal(causeOf("Ping failed: Command failed: ping -c 3 spawn.example.com", 0), "ping");
});

test("anchored and case sensitive: the same words elsewhere decide nothing", () => {
  assert.equal(causeOf("HTTP 500: Response contained forbidden text: x", 500), "server_error");
  assert.equal(causeOf("HTTP 503: 2 JSON assertions failed: x", 503), "gateway");
  assert.equal(causeOf("response contained forbidden text: x", 200), "unexpected_status");
  assert.equal(causeOf("HTTP 500: DNS timeout", 500), "server_error");
});

test("text the customer or their server wrote never decides", () => {
  assert.equal(causeOf("HTTP 500: connect ECONNREFUSED 10.0.0.1:5432", 500), "server_error");
  assert.equal(causeOf("HTTP 503: TTFB timeout after 5s", 503), "gateway");
  assert.equal(causeOf("HTTP 500: connect EHOSTUNREACH 10.0.0.1:5432", 500), "server_error");
  assert.equal(causeOf("HTTP 500: Response time 9s exceeded limit", 500), "server_error");
  assert.equal(causeOf("Response did not contain expected text: \"certificate has expired\"", 200), "content");
});

test("only an HTTP answer has a status", () => {
  assert.deepEqual([-1, 0, null, 99, 600].map(httpStatus), [null, null, null, null, null]);
  assert.equal(httpStatus(503), 503);
});
