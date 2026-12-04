/**
 * Pure HTTP-method policy for the hosted MCP endpoint.
 *
 * Split out of `mcp-server.ts` (which imports firebase-functions and the OAuth
 * store, so it can't be unit-imported) for the same reason as
 * `mcp-oauth-policy.ts`: this one decision has a bill attached, and the comment
 * that used to guard it was wrong for a month.
 */

/** Value for the `Allow` header on a 405, and for CORS `Access-Control-Allow-Methods`. */
export const MCP_ALLOWED_METHODS = "POST, OPTIONS";

/**
 * Whether a request may be handed to the Streamable HTTP transport at all.
 *
 * Only POST qualifies. GET is the one that costs money: Streamable HTTP lets a
 * client open a standalone GET to receive server-initiated messages, and the
 * SDK honours it even with `enableJsonResponse: true` (that flag only shapes
 * POST replies). On Cloud Run the resulting `text/event-stream` sits open until
 * the 120s function timeout, the client reconnects, and a single connected agent
 * pins an instance around the clock. That was the 2026-08-30 Cloud Run cost
 * spike. This server never pushes anything down that stream, so refusing it
 * loses nothing; the spec names 405 as the way to say so, and SDK clients treat
 * that as "no stream offered" rather than an error.
 *
 * DELETE terminates a session and there are none. 405 is the spec answer there
 * too. OPTIONS is answered before this check as a CORS preflight.
 */
export function isMcpTransportMethod(method: string): boolean {
  return method.toUpperCase() === "POST";
}

/**
 * Stops one address guessing bearer tokens against the MCP endpoint.
 *
 * Every well-formed token that isn't in the cache costs a Firestore read, and
 * a random one never will be. Failures are counted per address; past the limit
 * the endpoint answers 429 without looking anything up until the window ends.
 * Valid tokens are never counted, so a busy agent is unaffected.
 */
export class InvalidTokenGuard {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000
  ) {}

  isBlocked(ip: string, now = Date.now()): boolean {
    const entry = this.failures.get(ip);
    if (!entry) return false;
    if (now > entry.resetAt) {
      this.failures.delete(ip);
      return false;
    }
    return entry.count >= this.limit;
  }

  recordFailure(ip: string, now = Date.now()): void {
    const entry = this.failures.get(ip);
    if (entry && now <= entry.resetAt) {
      entry.count += 1;
      return;
    }
    if (this.failures.size >= this.maxKeys) this.failures.clear();
    this.failures.set(ip, { count: 1, resetAt: now + this.windowMs });
  }
}
