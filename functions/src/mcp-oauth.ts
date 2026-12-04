/**
 * OAuth 2.1 authorization server for the remote MCP endpoint.
 *
 * Why we run our own AS instead of pointing clients at Clerk: Clerk authenticates
 * the human, but the tokens MCP clients carry need to be *our* tokens, scoped to
 * our public API, revocable from our dashboard, and mintable for clients we never
 * pre-registered. So Clerk stays the identity provider (the consent page is behind
 * AuthGuard, which means an unauthenticated visitor gets Clerk's sign-up first —
 * exactly the signup path agent onboarding wants) and this module mints, stores
 * and validates the access tokens.
 *
 * Endpoints (served through Firebase Hosting rewrites on app.exit1.dev):
 *   GET  /.well-known/oauth-authorization-server   RFC 8414
 *   GET  /.well-known/oauth-protected-resource     RFC 9728
 *   POST /oauth/register                           RFC 7591 dynamic registration (deprecated by MCP)
 *   GET  /oauth/authorize                          → 302 to the SPA consent page
 *   POST /oauth/token                              authorization_code + refresh_token
 *   POST /oauth/revoke                             RFC 7009
 *
 * Clients identify themselves either with a `mcpc_` id from dynamic registration
 * or with an https URL pointing at a Client ID Metadata Document (mcp-cimd.ts).
 */

import { onRequest, onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { createHash, randomBytes } from "crypto";
import { Timestamp } from "firebase-admin/firestore";
import { firestore } from "./init";
import { FixedWindowRateLimiter, getClientIp } from "./rate-limit";
import { type ApiScope } from "./api-scopes";
import { resolveAccount } from "./team-access";
import {
  DEFAULT_MCP_SCOPES,
  MAX_STATE_LENGTH,
  appendQuery,
  isAccessTokenShape,
  isAllowedRedirectUri,
  isCimdClientId,
  isExpectedResource,
  isLoopbackRedirectUri,
  parseScopes,
  redirectUriMatches,
  verifyPkce,
} from "./mcp-oauth-policy";
import { CimdError, resolveCimdClient } from "./mcp-cimd";
import {
  AGENT_SIGNUP_CLIENT_ID,
  checkAgentToken,
  consumeSystemDailyCounter,
  handleAgentSignup,
  ipCounterKey,
} from "./agent-signup";
import {
  CLERK_SECRET_KEY_PROD,
  CLERK_SECRET_KEY_DEV,
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
} from "./env";

// ── Constants ──

export const ISSUER = "https://app.exit1.dev";
// The endpoint is versioned rather than living at bare /mcp: that path is already
// the dashboard's MCP settings page, and a Hosting rewrite there would shadow it.
export const MCP_RESOURCE_URL = `${ISSUER}/mcp/v1`;
const CONSENT_PAGE = `${ISSUER}/authorize`;

const CLIENTS_COLLECTION = "mcp_oauth_clients";
const REQUESTS_COLLECTION = "mcp_oauth_requests";
const CODES_COLLECTION = "mcp_oauth_codes";
export const MCP_TOKENS_COLLECTION = "mcp_oauth_tokens";
const TOKENS_COLLECTION = MCP_TOKENS_COLLECTION;

// Generous because a first-time user goes signup → onboarding → consent, and
// onboarding includes picking a plan. The request is single-use, grants nothing
// on its own, and still needs the user's own authenticated session to approve.
const AUTH_REQUEST_TTL_MS = 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
// A day, down from 30. An access token can't be recalled once it leaks, so it
// should not live long. It is not shorter still because clients that share one
// token store between processes each refresh on expiry, and the loser of that
// race presents a spent refresh token, which revokes the family. Hourly expiry
// would make that an hourly risk; daily keeps it rare.
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
// Agent-signup tokens keep the old lifetime. Their holders are plain HTTP
// agents and exit1-mcp installs, some of which never refresh or share one
// credentials file between processes, and every use is already re-checked
// against the account's claim state (checkAgentToken).
const PROVISIONAL_ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000;

// `ttlAt` is what the Firestore TTL policies on these collections delete by.
// `expiresAt` stays a number for the code; TTL needs a Timestamp. Docs outlive
// their expiry a little so a replayed code or a reused refresh token is still
// recognised as one instead of looking unknown.
const REQUEST_TTL_GRACE_MS = 24 * 60 * 60 * 1000;
const CODE_TTL_GRACE_MS = 24 * 60 * 60 * 1000;
const TOKEN_TTL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const ROTATED_REFRESH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const REVOKED_ACCESS_RETENTION_MS = 24 * 60 * 60 * 1000;
// A registration nobody finished an authorization with is litter; one in use
// is kept, and each use (a code exchange or a refresh) pushes the date out
// again. Thirty days unused, because a client may cache its client_id and only
// send the user to authorize later.
const UNUSED_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USED_CLIENT_TTL_MS = 400 * 24 * 60 * 60 * 1000;

// Two requests from one client racing to rotate the same refresh token (two
// editor windows sharing a token store) look exactly like theft. Inside this
// window the loser is refused but the family survives; after it, presenting a
// spent refresh token revokes the family.
const REFRESH_RACE_GRACE_MS = 10 * 1000;

function ttlAt(ms: number): Timestamp {
  return Timestamp.fromMillis(ms);
}

const MAX_REDIRECT_URIS = 10;
const MAX_CLIENTS_PER_IP_PER_HOUR = 20;
// Counted per CIMD authorize. A cache miss makes us fetch a URL of the caller's choosing.
const MAX_CIMD_AUTHORIZES_PER_IP_PER_HOUR = 30;
const MAX_AUTHORIZES_PER_IP_PER_HOUR = 60;
// Every accepted authorize and register writes a document for a caller we
// know nothing about. The per-IP limits are per instance and reset when one
// recycles, so these Firestore counters are the real ceiling on what a flood
// can make us write in a day. Real traffic is a few dozen a day.
const MAX_AUTHORIZES_PER_DAY = 3000;
const MAX_REGISTRATIONS_PER_DAY = 1000;
// Per address, also in Firestore and counted BEFORE the shared caps above, so
// one caller runs out long before it can spend everyone's day. The in-memory
// hourly limits cannot do that job: they are per instance.
const MAX_AUTHORIZES_PER_IP_PER_DAY = 300;
const MAX_REGISTRATIONS_PER_IP_PER_DAY = 100;

const registrationLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60 * 1000, maxKeys: 10_000 });
const tokenLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 20_000 });
const cimdLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60 * 1000, maxKeys: 10_000 });
const authorizeLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60 * 1000, maxKeys: 20_000 });

// ── Types ──

interface OAuthClientDoc {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
  lastUsedAt?: number;
  ttlAt?: Timestamp;
}

interface AuthRequestDoc {
  clientId: string;
  clientName: string;
  /** Domain that published the client's metadata document; null for registered clients. */
  clientHost?: string | null;
  redirectUri: string;
  codeChallenge: string;
  scopes: ApiScope[];
  state: string | null;
  resource: string | null;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
  ttlAt?: Timestamp;
}

interface AuthCodeDoc {
  codeHash: string;
  clientId: string;
  /** Carried from the request so CIMD clients need no lookup at the token endpoint. */
  clientName?: string;
  userId: string;
  /** Team member who consented inside the owner's account (userId), if any. */
  memberUid?: string | null;
  redirectUri: string;
  codeChallenge: string;
  scopes: ApiScope[];
  resource: string | null;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  ttlAt?: Timestamp;
}

export interface OAuthTokenDoc {
  tokenHash: string;
  type: "access" | "refresh";
  userId: string;
  /** Team member the token acts for inside the owner's account (userId), if any. */
  memberUid?: string | null;
  clientId: string;
  clientName: string;
  scopes: ApiScope[];
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
  lastUsedAt?: number;
  /** When a refresh token was spent by rotation (it is `revoked` from then on). */
  rotatedAt?: number;
  ttlAt?: Timestamp;
  /** Set on refresh tokens so rotating one can invalidate its predecessor's family. */
  familyId?: string;
  /** Minted by agent signup; only usable while agent-signup.ts says so. */
  provisional?: boolean;
}

// ── Helpers ──

function hashToken(token: string): string {
  const pepper = process.env.API_KEY_PEPPER || "";
  return createHash("sha256").update(pepper + token).digest("hex");
}

/**
 * Strip the function-name prefix that direct cloudfunctions.net invocations add,
 * so the same handler works behind a Hosting rewrite and when called directly.
 */
function normalizePath(req: { path?: string; url?: string }): string {
  const raw = (req.path || req.url || "/").split("?")[0];
  const stripped = raw.replace(/^\/mcpOauth/, "");
  const trimmed = stripped.replace(/\/+$/, "");
  return trimmed || "/";
}

function sendJson(res: { status: (n: number) => { json: (b: unknown) => void } }, status: number, body: unknown): void {
  res.status(status).json(body);
}

function oauthError(
  res: { status: (n: number) => { json: (b: unknown) => void } },
  status: number,
  error: string,
  description: string
): void {
  sendJson(res, status, { error, error_description: description });
}

// ── Token issuance / validation (shared with the public API) ──

async function issueTokenPair(params: {
  userId: string;
  memberUid?: string | null;
  clientId: string;
  clientName: string;
  scopes: ApiScope[];
  familyId?: string;
  provisional?: boolean;
}): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const now = Date.now();
  const accessTtlMs = params.provisional ? PROVISIONAL_ACCESS_TOKEN_TTL_MS : ACCESS_TOKEN_TTL_MS;
  const accessToken = `ek_at_${randomBytes(32).toString("hex")}`;
  const refreshToken = `ek_rt_${randomBytes(32).toString("hex")}`;
  const familyId = params.familyId || randomBytes(16).toString("hex");

  const batch = firestore.batch();
  const accessRef = firestore.collection(TOKENS_COLLECTION).doc();
  const refreshRef = firestore.collection(TOKENS_COLLECTION).doc();

  batch.set(accessRef, {
    tokenHash: hashToken(accessToken),
    type: "access",
    userId: params.userId,
    memberUid: params.memberUid ?? null,
    clientId: params.clientId,
    clientName: params.clientName,
    scopes: params.scopes,
    createdAt: now,
    expiresAt: now + accessTtlMs,
    ttlAt: ttlAt(now + accessTtlMs + TOKEN_TTL_GRACE_MS),
    revoked: false,
    familyId,
    ...(params.provisional ? { provisional: true } : {}),
  } satisfies OAuthTokenDoc);

  batch.set(refreshRef, {
    tokenHash: hashToken(refreshToken),
    type: "refresh",
    userId: params.userId,
    memberUid: params.memberUid ?? null,
    clientId: params.clientId,
    clientName: params.clientName,
    scopes: params.scopes,
    createdAt: now,
    expiresAt: now + REFRESH_TOKEN_TTL_MS,
    ttlAt: ttlAt(now + REFRESH_TOKEN_TTL_MS + TOKEN_TTL_GRACE_MS),
    revoked: false,
    familyId,
    ...(params.provisional ? { provisional: true } : {}),
  } satisfies OAuthTokenDoc);

  await batch.commit();

  return {
    accessToken,
    refreshToken,
    expiresIn: Math.floor(accessTtlMs / 1000),
  };
}

export interface ResolvedBearer {
  userId: string;
  /** Team member the token acts for; the public API re-checks their membership. */
  memberUid: string | null;
  scopes: ApiScope[];
  clientId: string;
  tokenDocId: string;
  /** The account is an agent signup nobody has claimed yet (alerts are held). */
  accountUnclaimed: boolean;
}

// Every MCP tool call validates the token twice — once at the MCP endpoint, once
// again when that endpoint calls the public API — so an uncached lookup doubles
// the Firestore reads for the whole flow. The TTL is short enough that a
// revocation takes effect within a minute, which is the property that matters:
// "revoke" has to actually mean revoked, not "revoked in five minutes".
const BEARER_CACHE_TTL_MS = 60 * 1000;
const PROVISIONAL_BEARER_CACHE_TTL_MS = 10 * 1000;
const BEARER_CACHE_MAX = 5000;
const bearerCache = new Map<string, { resolved: ResolvedBearer; expiresAt: number }>();

// Tokens we looked up and found unknown, revoked or expired. None of those can
// become valid again, so remembering them briefly is safe, and it stops a
// client retrying a dead token from costing a Firestore read every time.
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const NEGATIVE_CACHE_MAX = 5000;
const negativeBearerCache = new Map<string, number>();

function rememberInvalidBearer(hash: string): void {
  if (negativeBearerCache.size >= NEGATIVE_CACHE_MAX) negativeBearerCache.clear();
  negativeBearerCache.set(hash, Date.now() + NEGATIVE_CACHE_TTL_MS);
}

/** Drop cached entries for a user so a revoke takes effect immediately. */
function invalidateBearerCacheForUser(userId: string): void {
  for (const [key, entry] of bearerCache) {
    if (entry.resolved.userId === userId) {
      bearerCache.delete(key);
    }
  }
}

/**
 * True when this token was validated moments ago and is still in the positive
 * cache. No I/O: callers use it to wave a known-good token past a rate limit.
 */
export function isBearerTokenCached(token: string): boolean {
  if (!isAccessTokenShape(token)) return false;
  const cached = bearerCache.get(hashToken(token));
  return !!cached && cached.expiresAt > Date.now();
}

/**
 * Validate a Bearer access token. Returns null for anything not currently valid —
 * unknown, revoked, expired, or a refresh token presented as an access token.
 */
export async function resolveBearerToken(token: string): Promise<ResolvedBearer | null> {
  // Anything that isn't shaped like a token we mint can't be in the store.
  if (!isAccessTokenShape(token)) return null;

  const hash = hashToken(token);

  const invalidUntil = negativeBearerCache.get(hash);
  if (invalidUntil) {
    if (invalidUntil > Date.now()) return null;
    negativeBearerCache.delete(hash);
  }

  const cached = bearerCache.get(hash);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      return cached.resolved;
    }
    bearerCache.delete(hash);
  }

  const snap = await firestore
    .collection(TOKENS_COLLECTION)
    .where("tokenHash", "==", hash)
    .limit(1)
    .get();

  if (snap.empty) {
    rememberInvalidBearer(hash);
    return null;
  }

  const doc = snap.docs[0];
  const data = doc.data() as OAuthTokenDoc;

  if (data.type !== "access" || data.revoked || data.expiresAt <= Date.now()) {
    rememberInvalidBearer(hash);
    return null;
  }

  let accountUnclaimed = false;
  if (data.provisional) {
    const gate = await checkAgentToken(data.userId);
    if (!gate.allowed) return null;
    accountUnclaimed = gate.unclaimed;
  }

  const resolved: ResolvedBearer = {
    userId: data.userId,
    memberUid: data.memberUid ?? null,
    scopes: (data.scopes || []) as ApiScope[],
    clientId: data.clientId,
    tokenDocId: doc.id,
    accountUnclaimed,
  };

  // Never cache past the token's own expiry. Agent-signup tokens get a short
  // TTL: a claim or sign-in that cuts the agent off can't reach this cache on
  // other instances, so this bounds how long a cut-off agent keeps working.
  const ttl = data.provisional ? PROVISIONAL_BEARER_CACHE_TTL_MS : BEARER_CACHE_TTL_MS;
  const expiresAt = Math.min(Date.now() + ttl, data.expiresAt);
  if (expiresAt > Date.now()) {
    bearerCache.set(hash, { resolved, expiresAt });
    if (bearerCache.size > BEARER_CACHE_MAX) {
      bearerCache.clear();
    }
  }

  return resolved;
}

/** Header value that tells an MCP client where to find our authorization server. */
export function buildWwwAuthenticate(errorDescription?: string): string {
  const parts = [
    `Bearer realm="exit1"`,
    `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`,
  ];
  if (errorDescription) {
    parts.push(`error="invalid_token"`, `error_description="${errorDescription.replace(/"/g, "")}"`);
  }
  return parts.join(", ");
}

// ── HTTP handlers ──

async function handleRegister(
  req: { body?: unknown; headers?: Record<string, unknown>; ip?: unknown },
  res: { status: (n: number) => { json: (b: unknown) => void } }
): Promise<void> {
  const ip = getClientIp(req);
  const decision = registrationLimiter.consume(`reg:${ip}`, MAX_CLIENTS_PER_IP_PER_HOUR);
  if (!decision.allowed) {
    oauthError(res, 429, "temporarily_unavailable", "Too many client registrations. Try again later.");
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const rawUris = body.redirect_uris;

  if (!Array.isArray(rawUris) || rawUris.length === 0) {
    oauthError(res, 400, "invalid_redirect_uri", "redirect_uris is required and must be a non-empty array");
    return;
  }
  if (rawUris.length > MAX_REDIRECT_URIS) {
    oauthError(res, 400, "invalid_redirect_uri", `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed`);
    return;
  }

  const redirectUris = rawUris.filter(isAllowedRedirectUri);
  if (redirectUris.length !== rawUris.length) {
    oauthError(
      res,
      400,
      "invalid_redirect_uri",
      "redirect_uris must be https:// or http://localhost (no fragments)"
    );
    return;
  }

  // Public clients only. We never issue a client_secret, so a leaked registration
  // buys an attacker nothing without also controlling a registered redirect URI.
  const authMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
  if (authMethod !== "none") {
    oauthError(res, 400, "invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) are supported");
    return;
  }

  const clientName =
    typeof body.client_name === "string" && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : "MCP client";

  if (
    !(await consumeSystemDailyCounter(`mcp_oauth_register_ip_${ipCounterKey(ip)}`, MAX_REGISTRATIONS_PER_IP_PER_DAY))
  ) {
    oauthError(res, 429, "temporarily_unavailable", "Too many client registrations from this address today.");
    return;
  }
  if (!(await consumeSystemDailyCounter("mcp_oauth_register", MAX_REGISTRATIONS_PER_DAY))) {
    logger.error("MCP OAuth registration hit its daily cap", { cap: MAX_REGISTRATIONS_PER_DAY });
    oauthError(res, 429, "temporarily_unavailable", "Client registration is at today's limit. Try again tomorrow.");
    return;
  }

  const clientId = `mcpc_${randomBytes(16).toString("hex")}`;
  const now = Date.now();

  await firestore.collection(CLIENTS_COLLECTION).doc(clientId).set({
    clientId,
    clientName,
    redirectUris,
    createdAt: now,
    ttlAt: ttlAt(now + UNUSED_CLIENT_TTL_MS),
  } satisfies OAuthClientDoc);

  logger.info("MCP OAuth client registered", { clientId, clientName, redirectUris });

  sendJson(res, 201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: DEFAULT_MCP_SCOPES.join(" "),
  });
}

type OAuthRequest = Parameters<Parameters<typeof onRequest>[0]>[0];
type OAuthResponse = Parameters<Parameters<typeof onRequest>[0]>[1];

/** A client as the authorize endpoint sees it, however it identified itself. */
interface ResolvedClient {
  clientName: string;
  redirectUris: string[];
  clientHost: string | null;
}

async function resolveClient(clientId: string, ip: string): Promise<ResolvedClient | { error: string }> {
  if (isCimdClientId(clientId)) {
    if (!cimdLimiter.consume(`cimd:${ip}`, MAX_CIMD_AUTHORIZES_PER_IP_PER_HOUR).allowed) {
      return { error: "Too many authorization attempts. Try again later." };
    }
    try {
      const client = await resolveCimdClient(clientId);
      return { ...client, clientHost: new URL(clientId).hostname };
    } catch (error) {
      const message = error instanceof CimdError ? error.message : "Could not load the client metadata document";
      logger.warn("MCP OAuth CIMD client rejected", { clientId, message });
      return { error: message };
    }
  }

  // Registered ids are Firestore doc ids. One containing a slash would be read
  // as a nested path and throw, so anything off-pattern stops here.
  if (!/^mcpc_[a-f0-9]+$/.test(clientId)) return { error: "Unknown client_id" };
  const snap = await firestore.collection(CLIENTS_COLLECTION).doc(clientId).get();
  if (!snap.exists) return { error: "Unknown client_id" };
  const data = snap.data() as OAuthClientDoc;
  return { clientName: data.clientName, redirectUris: data.redirectUris, clientHost: null };
}

async function handleAuthorize(req: OAuthRequest, res: OAuthResponse): Promise<void> {
  const q = req.query || {};
  const clientId = typeof q.client_id === "string" ? q.client_id : "";
  const redirectUri = typeof q.redirect_uri === "string" ? q.redirect_uri : "";
  const responseType = typeof q.response_type === "string" ? q.response_type : "";
  const codeChallenge = typeof q.code_challenge === "string" ? q.code_challenge : "";
  const codeChallengeMethod = typeof q.code_challenge_method === "string" ? q.code_challenge_method : "";
  const state = typeof q.state === "string" ? q.state : null;
  const resource = typeof q.resource === "string" ? q.resource : null;

  if (!clientId) {
    oauthError(res, 400, "invalid_request", "client_id is required");
    return;
  }
  // Checked before anything is fetched or stored. It is echoed back in the
  // redirect, so an over-long one is refused here, not truncated.
  if (state !== null && state.length > MAX_STATE_LENGTH) {
    oauthError(res, 400, "invalid_request", `state must be at most ${MAX_STATE_LENGTH} characters`);
    return;
  }

  const ip = getClientIp(req);
  if (!authorizeLimiter.consume(`authz:${ip}`, MAX_AUTHORIZES_PER_IP_PER_HOUR).allowed) {
    oauthError(res, 429, "temporarily_unavailable", "Too many authorization attempts. Try again later.");
    return;
  }

  const client = await resolveClient(clientId, ip);
  if ("error" in client) {
    oauthError(res, 400, "invalid_client", client.error);
    return;
  }

  // Redirect URI must match a registered one (exactly, bar the loopback port).
  // Everything below this point may redirect errors back to the client; above
  // it we must render them, since an unvalidated redirect_uri is attacker-controlled.
  if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
    oauthError(res, 400, "invalid_request", "redirect_uri does not match a registered URI for this client");
    return;
  }

  // A malformed request is answered by redirect only when the callback is on
  // the user's own machine. Anyone can register a client with a callback on a
  // site they run, and a redirect would then make a link on our domain bounce
  // a visitor there with no sign-in and no click.
  const rejectRequest = (error: string, description: string): void => {
    if (isLoopbackRedirectUri(redirectUri)) {
      res.redirect(appendQuery(redirectUri, { error, error_description: description, state, iss: ISSUER }));
    } else {
      oauthError(res, 400, error, description);
    }
  };

  if (responseType !== "code") {
    rejectRequest("unsupported_response_type", "response_type must be code");
    return;
  }
  if (!codeChallenge || codeChallengeMethod !== "S256") {
    rejectRequest("invalid_request", "PKCE with code_challenge_method=S256 is required");
    return;
  }
  if (codeChallenge.length > 128) {
    rejectRequest("invalid_request", "code_challenge is too long");
    return;
  }
  if (!isExpectedResource(resource, MCP_RESOURCE_URL)) {
    rejectRequest("invalid_target", `resource must be ${MCP_RESOURCE_URL}`);
    return;
  }

  if (
    !(await consumeSystemDailyCounter(`mcp_oauth_authorize_ip_${ipCounterKey(ip)}`, MAX_AUTHORIZES_PER_IP_PER_DAY))
  ) {
    oauthError(res, 429, "temporarily_unavailable", "Too many authorization attempts from this address today.");
    return;
  }
  if (!(await consumeSystemDailyCounter("mcp_oauth_authorize", MAX_AUTHORIZES_PER_DAY))) {
    logger.error("MCP OAuth authorize hit its daily cap", { cap: MAX_AUTHORIZES_PER_DAY });
    oauthError(res, 429, "temporarily_unavailable", "Authorization is at today's limit. Try again tomorrow.");
    return;
  }

  const scopes = parseScopes(q.scope);
  const now = Date.now();

  const requestRef = await firestore.collection(REQUESTS_COLLECTION).add({
    clientId,
    clientName: client.clientName,
    clientHost: client.clientHost,
    redirectUri,
    codeChallenge,
    scopes,
    state,
    resource,
    createdAt: now,
    expiresAt: now + AUTH_REQUEST_TTL_MS,
    ttlAt: ttlAt(now + AUTH_REQUEST_TTL_MS + REQUEST_TTL_GRACE_MS),
  } satisfies AuthRequestDoc);

  // Hand off to the SPA. Passing an opaque request id (rather than the raw
  // params) means the consent page can't be used to smuggle altered scopes or a
  // swapped redirect_uri past the validation we just did.
  //
  // The id goes in the PATH, not a query string: when the visitor isn't signed
  // in yet, AuthGuard stashes `location` and the login flow replays only
  // `pathname`. A query param would be dropped and the consent page would load
  // with nothing to approve.
  res.redirect(`${CONSENT_PAGE}/${requestRef.id}`);
}

async function handleToken(
  req: { body?: unknown; headers?: Record<string, unknown>; ip?: unknown },
  res: { status: (n: number) => { json: (b: unknown) => void } }
): Promise<void> {
  const ip = getClientIp(req);
  if (!tokenLimiter.consume(`token:${ip}`, 30).allowed) {
    oauthError(res, 429, "temporarily_unavailable", "Too many token requests. Try again shortly.");
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const grantType = typeof body.grant_type === "string" ? body.grant_type : "";

  if (grantType === "authorization_code") {
    await handleAuthorizationCodeGrant(body, res);
    return;
  }
  if (grantType === "refresh_token") {
    await handleRefreshTokenGrant(body, res);
    return;
  }
  oauthError(res, 400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

async function handleAuthorizationCodeGrant(
  body: Record<string, unknown>,
  res: { status: (n: number) => { json: (b: unknown) => void } }
): Promise<void> {
  const code = typeof body.code === "string" ? body.code : "";
  const clientId = typeof body.client_id === "string" ? body.client_id : "";
  const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
  const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";

  if (!code || !clientId || !redirectUri || !codeVerifier) {
    oauthError(res, 400, "invalid_request", "code, client_id, redirect_uri and code_verifier are required");
    return;
  }

  const snap = await firestore
    .collection(CODES_COLLECTION)
    .where("codeHash", "==", hashToken(code))
    .limit(1)
    .get();

  if (snap.empty) {
    oauthError(res, 400, "invalid_grant", "Authorization code is invalid or expired");
    return;
  }

  const codeDoc = snap.docs[0];
  const codeData = codeDoc.data() as AuthCodeDoc;

  // Client binding and PKCE come first. Whoever passes them holds the verifier,
  // so only the party the code was issued to can reach the replay branch below
  // and revoke tokens with it. A used code found in a log or browser history
  // gets nothing but an error.
  if (codeData.clientId !== clientId || codeData.redirectUri !== redirectUri) {
    oauthError(res, 400, "invalid_grant", "Authorization code was issued to a different client or redirect_uri");
    return;
  }
  if (!verifyPkce(codeVerifier, codeData.codeChallenge)) {
    oauthError(res, 400, "invalid_grant", "PKCE verification failed");
    return;
  }
  if (typeof body.resource === "string" && !isExpectedResource(body.resource, MCP_RESOURCE_URL)) {
    oauthError(res, 400, "invalid_target", `resource must be ${MCP_RESOURCE_URL}`);
    return;
  }

  // Spend the code in a transaction: of two requests arriving together exactly
  // one sees it unused, and the other is treated as the replay it is.
  const outcome = await firestore.runTransaction(async (tx) => {
    const fresh = await tx.get(codeDoc.ref);
    const current = fresh.data() as AuthCodeDoc | undefined;
    if (!fresh.exists || !current) return "invalid" as const;
    if (current.usedAt) return "replay" as const;
    if (current.expiresAt <= Date.now()) return "expired" as const;
    tx.update(codeDoc.ref, { usedAt: Date.now() });
    return "ok" as const;
  });

  if (outcome === "replay") {
    // The code already bought a token pair, so burn what it bought: we can't
    // tell whether the legitimate client or an attacker got there first.
    await revokeTokensForClientAndUser(codeData.clientId, codeData.userId, codeData.memberUid ?? undefined);
    await codeDoc.ref.delete().catch(() => {});
    logger.warn("MCP OAuth code replay detected, revoked tokens", {
      clientId: codeData.clientId,
      userId: codeData.userId,
    });
    oauthError(res, 400, "invalid_grant", "Authorization code has already been used");
    return;
  }
  if (outcome !== "ok") {
    if (outcome === "expired") await codeDoc.ref.delete().catch(() => {});
    oauthError(res, 400, "invalid_grant", "Authorization code is invalid or expired");
    return;
  }

  let clientName = codeData.clientName;
  if (!clientName && !isCimdClientId(clientId)) {
    // Codes minted before clientName was carried on them.
    const clientSnap = await firestore.collection(CLIENTS_COLLECTION).doc(clientId).get();
    clientName = clientSnap.exists ? (clientSnap.data() as OAuthClientDoc).clientName : undefined;
  }

  const tokens = await issueTokenPair({
    userId: codeData.userId,
    memberUid: codeData.memberUid ?? null,
    clientId,
    clientName: clientName || "MCP client",
    scopes: codeData.scopes,
  });

  await touchRegisteredClient(clientId);

  sendJson(res, 200, {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
    scope: codeData.scopes.join(" "),
  });
}

/**
 * Push a registered client's expiry out after it was used. CIMD clients and
 * the agent-signup client have no registration doc.
 */
async function touchRegisteredClient(clientId: string): Promise<void> {
  if (!/^mcpc_[a-f0-9]+$/.test(clientId)) return;
  const usedAt = Date.now();
  await firestore
    .collection(CLIENTS_COLLECTION)
    .doc(clientId)
    .update({ lastUsedAt: usedAt, ttlAt: ttlAt(usedAt + USED_CLIENT_TTL_MS) })
    .catch(() => {});
}

async function handleRefreshTokenGrant(
  body: Record<string, unknown>,
  res: { status: (n: number) => { json: (b: unknown) => void } }
): Promise<void> {
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  const clientId = typeof body.client_id === "string" ? body.client_id : "";

  if (!refreshToken) {
    oauthError(res, 400, "invalid_request", "refresh_token is required");
    return;
  }

  const snap = await firestore
    .collection(TOKENS_COLLECTION)
    .where("tokenHash", "==", hashToken(refreshToken))
    .limit(1)
    .get();

  if (snap.empty) {
    oauthError(res, 400, "invalid_grant", "Refresh token is invalid");
    return;
  }

  const doc = snap.docs[0];
  const data = doc.data() as OAuthTokenDoc;

  if (data.type !== "refresh" || data.expiresAt <= Date.now()) {
    oauthError(res, 400, "invalid_grant", "Refresh token is invalid or expired");
    return;
  }
  // Agent-signup tokens are exempt: published exit1-mcp versions refresh
  // without a client_id, and there is only one such client.
  if (!clientId && data.clientId !== AGENT_SIGNUP_CLIENT_ID) {
    oauthError(res, 400, "invalid_request", "client_id is required");
    return;
  }
  if (clientId && data.clientId !== clientId) {
    oauthError(res, 400, "invalid_grant", "Refresh token was issued to a different client");
    return;
  }
  if (typeof body.resource === "string" && !isExpectedResource(body.resource, MCP_RESOURCE_URL)) {
    oauthError(res, 400, "invalid_target", `resource must be ${MCP_RESOURCE_URL}`);
    return;
  }

  // An agent cut off from its account must not keep minting fresh pairs.
  if (data.provisional && !data.revoked && !(await checkAgentToken(data.userId)).allowed) {
    oauthError(res, 400, "invalid_grant", "This agent no longer has access to the account");
    return;
  }

  // Rotate in a transaction: the presented token is spent the moment it is
  // accepted, and of two requests arriving together only one is accepted.
  const now = Date.now();
  const outcome = await firestore.runTransaction(async (tx) => {
    const fresh = await tx.get(doc.ref);
    const current = fresh.data() as OAuthTokenDoc | undefined;
    if (!fresh.exists || !current) return "invalid" as const;
    if (current.revoked) {
      const sinceRotation = current.rotatedAt ? now - current.rotatedAt : Infinity;
      return sinceRotation < REFRESH_RACE_GRACE_MS ? ("raced" as const) : ("reused" as const);
    }
    tx.update(doc.ref, {
      revoked: true,
      rotatedAt: now,
      lastUsedAt: now,
      ttlAt: ttlAt(now + ROTATED_REFRESH_RETENTION_MS),
    });
    return "ok" as const;
  });

  if (outcome === "reused") {
    // A spent or revoked refresh token being presented means either a stale
    // client or a stolen one. Kill the family, not guess.
    await revokeTokensForFamily(data.familyId, data.userId);
    logger.warn("MCP OAuth refresh token reuse detected, revoked family", {
      clientId: data.clientId,
      userId: data.userId,
    });
    oauthError(res, 400, "invalid_grant", "Refresh token has been revoked");
    return;
  }
  if (outcome !== "ok") {
    oauthError(res, 400, "invalid_grant", "Refresh token is invalid or was just used");
    return;
  }

  // The access token that came with the spent refresh token goes with it, so
  // rotating also cuts off a copy of the old access token.
  await revokeLiveAccessTokensForFamily(data.familyId, data.userId);

  const tokens = await issueTokenPair({
    userId: data.userId,
    memberUid: data.memberUid ?? null,
    clientId: data.clientId,
    clientName: data.clientName,
    scopes: data.scopes,
    familyId: data.familyId,
    provisional: data.provisional,
  });

  // A connection that only ever refreshes must not lose its registration.
  await touchRegisteredClient(data.clientId);

  sendJson(res, 200, {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
    scope: data.scopes.join(" "),
  });
}

async function handleRevoke(
  req: { body?: unknown },
  res: { status: (n: number) => { json: (b: unknown) => void; send: (b: string) => void } }
): Promise<void> {
  const body = (req.body || {}) as Record<string, unknown>;
  const token = typeof body.token === "string" ? body.token : "";

  // RFC 7009: always 200, even for unknown tokens.
  if (token) {
    const snap = await firestore
      .collection(TOKENS_COLLECTION)
      .where("tokenHash", "==", hashToken(token))
      .limit(1)
      .get();
    if (!snap.empty) {
      const data = snap.docs[0].data() as OAuthTokenDoc;
      await revokeTokensForFamily(data.familyId, data.userId);
    }
  }

  res.status(200).json({});
}

async function revokeTokensForFamily(familyId: string | undefined, userId: string): Promise<void> {
  if (!familyId) return;
  const snap = await firestore
    .collection(TOKENS_COLLECTION)
    .where("userId", "==", userId)
    .where("familyId", "==", familyId)
    .get();
  if (snap.empty) return;
  const batch = firestore.batch();
  snap.docs.forEach((d) => batch.update(d.ref, { revoked: true }));
  await batch.commit();
  invalidateBearerCacheForUser(userId);
}

async function revokeLiveAccessTokensForFamily(familyId: string | undefined, userId: string): Promise<void> {
  if (!familyId) return;
  // Equality filters only, so no composite index is needed, and the result is
  // the one live access token, not every token the family ever had.
  const snap = await firestore
    .collection(TOKENS_COLLECTION)
    .where("userId", "==", userId)
    .where("familyId", "==", familyId)
    .where("type", "==", "access")
    .where("revoked", "==", false)
    .get();
  if (snap.empty) return;
  const batch = firestore.batch();
  const retainUntil = ttlAt(Date.now() + REVOKED_ACCESS_RETENTION_MS);
  snap.docs.forEach((d) => batch.update(d.ref, { revoked: true, ttlAt: retainUntil }));
  await batch.commit();
  invalidateBearerCacheForUser(userId);
}

async function revokeTokensForClientAndUser(clientId: string, userId: string, memberUid?: string): Promise<void> {
  const snap = await firestore
    .collection(TOKENS_COLLECTION)
    .where("userId", "==", userId)
    .where("clientId", "==", clientId)
    .get();
  const docs = memberUid ? snap.docs.filter((d) => (d.data() as OAuthTokenDoc).memberUid === memberUid) : snap.docs;
  if (docs.length === 0) return;
  const batch = firestore.batch();
  docs.forEach((d) => batch.update(d.ref, { revoked: true }));
  await batch.commit();
  invalidateBearerCacheForUser(userId);
}

// ── Metadata documents ──

/**
 * Scopes we advertise in discovery metadata.
 *
 * Deliberately NOT `ALL_SCOPES`. Clients read `scopes_supported` and request the
 * whole list — Claude Code does exactly that — so advertising `checks:delete`
 * meant every first-time user was shown a red "this can permanently delete your
 * monitors" warning on the consent screen for access their agent never asked
 * for. Withholding it from the advertisement is what actually keeps it out of
 * the default grant; the constant below is still honoured if a client names it
 * explicitly.
 */
const ADVERTISED_SCOPES = DEFAULT_MCP_SCOPES;

function authorizationServerMetadata() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    registration_endpoint: `${ISSUER}/oauth/register`,
    revocation_endpoint: `${ISSUER}/oauth/revoke`,
    client_id_metadata_document_supported: true,
    // Not an OAuth standard: lets an agent with no account create one for its
    // user and get a token in a single call. See agent-signup.ts.
    exit1_agent_signup_endpoint: `${ISSUER}/oauth/agent-signup`,
    authorization_response_iss_parameter_supported: true,
    scopes_supported: ADVERTISED_SCOPES,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    service_documentation: "https://docs.exit1.dev/api-reference",
  };
}

function protectedResourceMetadata() {
  return {
    resource: MCP_RESOURCE_URL,
    authorization_servers: [ISSUER],
    scopes_supported: ADVERTISED_SCOPES,
    bearer_methods_supported: ["header"],
    resource_documentation: "https://docs.exit1.dev/integrations/mcp",
  };
}

// ── Function export ──

export const mcpOauth = onRequest({
  maxInstances: 10,
  // Agent signup creates the Clerk user and sends the claim email.
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM],
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }

  const path = normalizePath(req);

  try {
    // RFC 8414 permits the issuer path to be appended to the well-known name, so
    // match on prefix rather than exact equality.
    if (req.method === "GET" && path.startsWith("/.well-known/oauth-authorization-server")) {
      res.set("Cache-Control", "public, max-age=3600");
      res.status(200).json(authorizationServerMetadata());
      return;
    }
    if (req.method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
      res.set("Cache-Control", "public, max-age=3600");
      res.status(200).json(protectedResourceMetadata());
      return;
    }
    if (req.method === "POST" && path === "/oauth/register") {
      await handleRegister(req, res);
      return;
    }
    if (req.method === "GET" && path === "/oauth/authorize") {
      await handleAuthorize(req, res);
      return;
    }
    if (req.method === "POST" && path === "/oauth/token") {
      await handleToken(req, res);
      return;
    }
    if (req.method === "POST" && path === "/oauth/agent-signup") {
      await handleAgentSignup(req, res, issueTokenPair);
      return;
    }
    if (req.method === "POST" && path === "/oauth/revoke") {
      await handleRevoke(req, res);
      return;
    }

    oauthError(res, 404, "not_found", `No OAuth endpoint at ${path}`);
  } catch (error) {
    logger.error("mcpOauth handler failed", { path, error });
    oauthError(res, 500, "server_error", "Unexpected error");
  }
});

// ── Callables used by the SPA consent page ──

/**
 * Load an authorization request for display. Returns only what the consent
 * screen needs to render — never the code challenge or the request's internals.
 */
export const getMcpAuthorizationRequest = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");

  const requestId = typeof request.data?.requestId === "string" ? request.data.requestId : "";
  if (!requestId) throw new HttpsError("invalid-argument", "requestId is required");

  const snap = await firestore.collection(REQUESTS_COLLECTION).doc(requestId).get();
  if (!snap.exists) throw new HttpsError("not-found", "Authorization request not found");

  const data = snap.data() as AuthRequestDoc;
  if (data.expiresAt <= Date.now() || data.consumedAt) {
    throw new HttpsError("failed-precondition", "This authorization request has expired. Start over from your AI tool.");
  }

  let redirectHost = data.redirectUri;
  try {
    redirectHost = new URL(data.redirectUri).host;
  } catch {
    /* fall back to the raw string */
  }

  return {
    success: true,
    data: {
      clientName: data.clientName,
      clientHost: data.clientHost ?? null,
      scopes: data.scopes,
      redirectHost,
      expiresAt: data.expiresAt,
    },
  };
});

/**
 * Approve or deny an authorization request. On approval this mints the one-time
 * code and returns the URL the browser should be sent to.
 */
export const approveMcpAuthorization = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  // A teammate connecting from inside someone's account grants the agent that
  // account, tagged with who consented so removal can cut it off.
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;
  const memberUid = account.isMember ? account.actorUid : null;

  const requestId = typeof request.data?.requestId === "string" ? request.data.requestId : "";
  const approved = request.data?.approved !== false;
  if (!requestId) throw new HttpsError("invalid-argument", "requestId is required");

  const requestRef = firestore.collection(REQUESTS_COLLECTION).doc(requestId);

  // Single-use: consume before doing anything else, in a transaction, so a
  // double-click can't mint two codes for one consent.
  const data = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(requestRef);
    if (!snap.exists) throw new HttpsError("not-found", "Authorization request not found");
    const current = snap.data() as AuthRequestDoc;
    if (current.expiresAt <= Date.now() || current.consumedAt) {
      throw new HttpsError("failed-precondition", "This authorization request has expired. Start over from your AI tool.");
    }
    tx.update(requestRef, { consumedAt: Date.now() });
    return current;
  });

  if (!approved) {
    return {
      success: true,
      redirectTo: appendQuery(data.redirectUri, { error: "access_denied", state: data.state, iss: ISSUER }),
    };
  }

  const code = `ek_ac_${randomBytes(32).toString("hex")}`;
  const now = Date.now();

  await firestore.collection(CODES_COLLECTION).add({
    codeHash: hashToken(code),
    clientId: data.clientId,
    clientName: data.clientName,
    userId: uid,
    memberUid,
    redirectUri: data.redirectUri,
    codeChallenge: data.codeChallenge,
    scopes: data.scopes,
    resource: data.resource,
    createdAt: now,
    expiresAt: now + AUTH_CODE_TTL_MS,
    ttlAt: ttlAt(now + AUTH_CODE_TTL_MS + CODE_TTL_GRACE_MS),
  } satisfies AuthCodeDoc);

  // Attribution: first MCP grant marks where this user came from. Never
  // overwritten: a Pro user connecting an agent later is not an MCP signup.
  // Stamped on the person who consented, not the account they consented in.
  const userRef = firestore.collection("users").doc(account.actorUid);
  const userSnap = await userRef.get();
  const existingOrigin = userSnap.exists ? (userSnap.data() || {}).acquisitionOrigin : undefined;
  await userRef.set(
    {
      ...(existingOrigin ? {} : { acquisitionOrigin: "mcp" }),
      mcpConnectedAt: now,
      mcpLastClientName: data.clientName,
    },
    { merge: true }
  );

  logger.info("MCP authorization approved", { uid, memberUid, clientId: data.clientId, scopes: data.scopes });

  return {
    success: true,
    redirectTo: appendQuery(data.redirectUri, { code, state: data.state, iss: ISSUER }),
  };
});

/** List the agent connections a user has authorized, for the dashboard. */
export const listMcpConnections = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  // Owners see every connection in their account; a teammate sees their own.
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;

  // Listed from live refresh tokens, not access tokens. An access token lasts
  // a day, a refresh token 180, so an agent that has been idle is still
  // connected and must stay visible here to be revocable.
  const snap = await firestore
    .collection(TOKENS_COLLECTION)
    .where("userId", "==", uid)
    .where("revoked", "==", false)
    .get();

  const now = Date.now();
  const byClient = new Map<string, { clientId: string; clientName: string; scopes: string[]; createdAt: number; lastUsedAt: number | null }>();
  const lastUsedByClient = new Map<string, number>();

  for (const doc of snap.docs) {
    const data = doc.data() as OAuthTokenDoc;
    if (data.expiresAt <= now) continue;
    if (account.isMember && data.memberUid !== account.actorUid) continue;
    // Any live token of the client says when it last did something.
    if (typeof data.lastUsedAt === "number" && data.lastUsedAt > (lastUsedByClient.get(data.clientId) ?? 0)) {
      lastUsedByClient.set(data.clientId, data.lastUsedAt);
    }
    if (data.type !== "refresh") continue;
    const existing = byClient.get(data.clientId);
    if (!existing || data.createdAt > existing.createdAt) {
      byClient.set(data.clientId, {
        clientId: data.clientId,
        clientName: data.clientName,
        scopes: data.scopes || [],
        createdAt: data.createdAt,
        lastUsedAt: null,
      });
    }
  }
  for (const entry of byClient.values()) {
    entry.lastUsedAt = lastUsedByClient.get(entry.clientId) ?? null;
  }

  return {
    success: true,
    data: Array.from(byClient.values()).sort((a, b) => b.createdAt - a.createdAt),
  };
});

/** Revoke every token issued to one client for the calling user. */
export const revokeMcpConnection = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;

  const clientId = typeof request.data?.clientId === "string" ? request.data.clientId : "";
  if (!clientId) throw new HttpsError("invalid-argument", "clientId is required");

  // A teammate can only disconnect their own agents.
  await revokeTokensForClientAndUser(clientId, uid, account.isMember ? account.actorUid : undefined);
  logger.info("MCP connection revoked", { uid, clientId });
  return { success: true };
});
