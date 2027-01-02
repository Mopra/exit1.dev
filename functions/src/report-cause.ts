// ============================================================================
// REPORT CAUSE (pure)
//
// What a check met when an outage began, as one code. The stored error text
// stays on the server: it can hold addresses, page content and our own words.
//
// Decided when a report is read, not when the row is written, so a better rule
// needs no rebuild of the table. Written against every error shape in 30 days
// of history (2026-12-03 to 2027-01-01).
//
// "other" is the honest answer for anything unclear. The page then says "Down".
// ============================================================================

import type { CauseCode } from "./account-report-types";

/** -1 (timeout) and 0 (no answer) are stored for checks that got no HTTP answer. */
export const httpStatus = (statusCode: number | null): number | null =>
  statusCode !== null && statusCode >= 100 && statusCode <= 599 ? statusCode : null;

const BY_STATUS: Record<number, CauseCode> = {
  401: "denied", 403: "denied", 407: "denied", 451: "denied",
  404: "not_found", 410: "not_found",
  429: "rate_limited",
  502: "gateway", 503: "gateway", 504: "gateway", 524: "gateway",
  // Cloudflare: it answered, but got nowhere with the server behind it.
  521: "origin_unreachable", 522: "origin_unreachable", 523: "origin_unreachable",
  525: "origin_unreachable", 526: "origin_unreachable", 530: "origin_unreachable",
};

/**
 * Checked before the status: the check got its answer and did not like it.
 * Anchored, because the rest of these texts is written by the customer.
 */
const ANSWERED: Array<[RegExp, CauseCode]> = [
  [/^(Response (did not contain|contained forbidden text|validation failed)|JSONPath |Unsupported or invalid JSONPath|No JSON assertion passed|\d+ JSON assertions failed)/, "content"],
  // Slower than the limit the customer set.
  [/^Response time .* exceeded limit/, "too_slow"],
];

/** Without an HTTP answer. The first match wins. */
const UNANSWERED: Array<[RegExp, CauseCode]> = [
  // We refused to check it: BlockedAddressError in ssrf-guard.ts. A literal address, or a name that points to one of our own servers.
  [/^Blocked target: \S+( resolves to \S+)?, which is not a public address \(monitoring server\)/, "target_not_allowed"],
  [/^Blocked target: \S+, which is not a public address \(/, "target_not_allowed"],
  // A name that points to a private address is down for visitors too. A long name can push the reason out of
  // the stored text. Then it is called this as well: a name that points to us is rare.
  [/^Blocked target: \S+ resolves to /, "target_resolves_private"],
  // Our own reads, by their labels in vps/src/runner.ts. Until 2026-12-10 they were stored as the target's failure.
  [/^(alertSettings|getUserTier)\([^()\s]+\) timed out after \d+ms$/, "our_error"],
  // Our ping program did not start.
  [/^Ping failed: spawn /, "our_error"],
  [/^No heartbeat /, "heartbeat"],
  [/^Ping failed/, "ping"],
  // "queryA ECONNREFUSED" is a name server that refused, so lookups go before the network codes.
  [/^DNS (timeout|resolve timeout|resolution failed|query failed)|^Domain not found/, "dns"],
  [/^(query[A-Z]\w* |getaddrinfo )|\bE(NOTFOUND|NODATA|SERVFAIL|AI_AGAIN)\b/, "dns"],
  [/^(\w+ timeout|TCP connect timed out|WebSocket handshake timed out|Request timed out) after |\bETIMEDOUT\b/, "timeout"],
  [/certificate has expired|^Certificate expired|CERT_HAS_EXPIRED/, "cert_expired"],
  [/self[- ]signed certificate|unable to (verify the first|get (local )?issuer) certificate|does not match certificate's altnames|certificate is not yet valid/, "cert_invalid"],
  [/\bECONNREFUSED\b/, "refused"],
  // No route to the host, or to its network.
  [/\bE(HOST|NET)UNREACH\b/, "unreachable"],
  // A TLS alert is the other side ending the handshake.
  [/\b(ECONNRESET|EPIPE)\b|^socket hang up|^Client network socket disconnected|SSL alert number/, "reset"],
];

const firstMatch = (rules: Array<[RegExp, CauseCode]>, text: string): CauseCode | null =>
  rules.find(([pattern]) => pattern.test(text))?.[1] ?? null;

export function causeOf(error: string | null, statusCode: number | null): CauseCode {
  const text = (error ?? "").trim();
  const status = httpStatus(statusCode);
  const answered = firstMatch(ANSWERED, text);
  if (answered) return answered;
  if (status === null) return firstMatch(UNANSWERED, text) ?? "other";
  return BY_STATUS[status] ?? (status >= 500 ? "server_error" : "unexpected_status");
}
