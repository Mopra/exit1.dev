/**
 * Agent signup: an AI agent creates an exit1 account for a person and gets a
 * working token straight away, with no human in the loop.
 *
 *   POST /oauth/agent-signup  { email, agent_name }  (served by mcpOauth)
 *     → Clerk user + users/{uid}.agentSignup + an OAuth token pair
 *     → claim email to the address, carrying a one-time Clerk sign-in ticket
 *
 * The account is "unclaimed" until the owner opens that email and decides on
 * /claim whether the agent keeps access. Until then:
 *   - checks the agent creates carry `agentUnclaimed`, so probes run but no
 *     alert is delivered (verifyAlertable, alert-dns, alert-domain);
 *   - test alerts are refused, and the account stays out of Resend/Day3;
 *   - the agent's token stops working the moment anyone signs in as the user
 *     without claiming (agentTokenAllowed), which closes the pre-account
 *     takeover an agent could otherwise mount with someone else's address.
 * Unclaimed accounts are paused after 7 days and deleted after 30
 * (runAgentSignupExpiry, a VPS cron).
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { createHash } from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { firestore, getClerkClient } from "./init";
import { countChecksForAccount, listCheckFieldsForAccount, listChecksForAccount, updateCheckFields } from "./checks-repo";
import {
  deleteUserDoc,
  getUserById,
  listUsersWithAgentSignupStatus,
  mergeUserFields,
  updateUserFields,
} from "./users-repo";
import { deleteWebhookDoc, listWebhooksForAccount } from "./webhooks-repo";
import { deleteEmailSettings, emailSettingsRef, getEmailSettings } from "./email-settings-repo";
import { FixedWindowRateLimiter, getClientIp } from "./rate-limit";
import { DEFAULT_MCP_SCOPES } from "./mcp-oauth-policy";
import { PUBLIC_API_BASE } from "./mcp-tools";
import type { ApiScope } from "./api-scopes";
// These modules pull in the whole alerting/Resend/BigQuery chain. mcpoauth and
// publicapi import this file, so they load them on first use, not at cold start.
/* eslint-disable @typescript-eslint/no-require-imports */
const emailSend = (): typeof import("./email-send") => require("./email-send");
const emailSuppression = (): typeof import("./email-suppression") => require("./email-suppression");
const checksModule = (): typeof import("./checks") => require("./checks");
const checkHelpers = (): typeof import("./check-helpers") => require("./check-helpers");
const usersModule = (): typeof import("./users") => require("./users");
const clerkWebhook = (): typeof import("./clerk-webhook") => require("./clerk-webhook");

import {
  agentSignupExpiryAction,
  agentTokenAllowed,
  baseMailbox,
  buildClaimEmail,
  buildSignupVolumeEmail,
  emailDomain,
  hasPlusTag,
  isUndeliverableAddress,
  maskAddressesIn,
  MAX_SIGNUPS_PER_MAILBOX_PER_DAY,
  MAX_TAGGED_SIGNUPS_PER_DOMAIN_PER_DAY,
  normalizeSignupEmail,
  PERSON_SIGNUP_HINT,
  sanitizeAgentName,
  shouldSendSignupNotice,
  type AgentSignupState,
  type SignupNoticeState,
} from "./agent-signup-policy";
import { resumedPingFields } from "./heartbeat-resume-policy";
import {
  CLERK_SECRET_KEY_PROD,
  CLERK_SECRET_KEY_DEV,
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
} from "./env";

const APP_ORIGIN = "https://app.exit1.dev";
const SIGNUP_VOLUME_NOTICE_TO = "morten@exit1.dev";
export const AGENT_SIGNUP_CLIENT_ID = "agent-signup";
// Matches the 7-day pause. After that the owner signs in with an email code
// instead, and the app still routes an unclaimed account to /claim.
const CLAIM_TICKET_TTL_SECONDS = 7 * 24 * 60 * 60;
const PAUSED_REASON = "Unclaimed agent account: open the claim email to resume";

// The per-IP limit is best effort. getClientIp (rate-limit.ts) no longer takes
// the caller-supplied X-Forwarded-For entry, but a flood can still come from
// many addresses, and the counter is per instance. The daily caps below don't
// depend on the caller's address and are the real bound on how much mail a
// flood can make exit1 send.
const MAX_SIGNUPS_PER_IP_PER_HOUR = 3;
const MAX_SIGNUPS_PER_DAY = 100;
// Stops one company's inbox being targeted with claim emails.
const MAX_SIGNUPS_PER_DOMAIN_PER_DAY = 20;
// Account lookups (which answer "does this email have an account?") are
// capped separately, so the 409 can't be used for unbounded enumeration.
const MAX_LOOKUPS_PER_DAY = 1000;
// One address may spend this much of the daily budgets above and no more, so a
// single caller can't use them up and switch agent signup off for everyone.
// Counted in Firestore, so it holds across instances and restarts.
const MAX_ATTEMPTS_PER_IP_PER_DAY = 10;
const signupLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60 * 1000, maxKeys: 10_000 });

type ClerkInstance = "prod" | "dev";

interface StoredAgentSignup extends AgentSignupState {
  clerkInstance: ClerkInstance;
}

function clerkFor(instance: ClerkInstance) {
  return getClerkClient(instance);
}

/** Prod when its key is loaded, else dev (local emulator runs). */
function defaultInstance(): ClerkInstance | null {
  if (clerkFor("prod")) return "prod";
  if (clerkFor("dev")) return "dev";
  return null;
}

async function readState(uid: string): Promise<StoredAgentSignup | null> {
  const user = await getUserById(uid);
  const state = user?.agentSignup as StoredAgentSignup | undefined;
  return state ?? null;
}

// ── Token gate (called by resolveBearerToken for agent-signup tokens) ──

/**
 * Whether an agent-signup token may act right now, and whether its account is
 * still unclaimed (new checks are then created with alerts held). Fails closed:
 * if we can't ask Clerk whether someone has signed in, the token doesn't work.
 */
export async function checkAgentToken(uid: string): Promise<{ allowed: boolean; unclaimed: boolean }> {
  const state = await readState(uid);
  if (!state) return { allowed: false, unclaimed: false };
  // Both answers come from stored state alone, no Clerk call needed.
  if (state.status === "claimed") return { allowed: agentTokenAllowed(state, null), unclaimed: false };
  if (state.pausedAt) return { allowed: false, unclaimed: true };

  const clerk = clerkFor(state.clerkInstance);
  if (!clerk) {
    logger.error("Agent token check: no Clerk client for instance", { uid, instance: state.clerkInstance });
    return { allowed: false, unclaimed: true };
  }
  try {
    const user = await clerk.users.getUser(uid);
    return { allowed: agentTokenAllowed(state, user.lastSignInAt ?? null), unclaimed: true };
  } catch (error) {
    logger.warn("Agent token check: Clerk lookup failed, refusing", { uid, error });
    return { allowed: false, unclaimed: true };
  }
}

// ── POST /oauth/agent-signup ──

type HttpReq = { body?: unknown; headers?: Record<string, unknown>; ip?: unknown };
type HttpRes = { status: (n: number) => { json: (b: unknown) => void } };

type IssueTokens = (params: {
  userId: string;
  clientId: string;
  clientName: string;
  scopes: ApiScope[];
  provisional: boolean;
}) => Promise<{ accessToken: string; refreshToken: string; expiresIn: number }>;

function fail(res: HttpRes, status: number, error: string, description: string): void {
  res.status(status).json({ error, error_description: description });
}

function failLimit(res: HttpRes, description: string): void {
  fail(res, 429, "temporarily_unavailable", `${description} ${PERSON_SIGNUP_HINT}`);
}

const utcDay = () => new Date().toISOString().slice(0, 10);
const dailyCounterRef = (name: string, day: string) => firestore.collection("system_counters").doc(`${name}_${day}`);

/**
 * Count one against a per-UTC-day cap kept in Firestore; false once the cap is
 * reached. `alsoSet` adds fields to the same write, decided from the new count
 * and what the counter already holds, so it costs nothing extra.
 */
async function countAgainstDailyCap(
  name: string,
  day: string,
  max: number,
  alsoSet?: (count: number, stored: FirebaseFirestore.DocumentData) => Record<string, unknown>
): Promise<boolean> {
  const ref = dailyCounterRef(name, day);
  return firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const stored = (snap.exists && snap.data()) || {};
    const count = (Number(stored.count) || 0) + 1;
    if (count > max) return false;
    const expiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    tx.set(ref, { count, expiresAt, ...alsoSet?.(count, stored) }, { merge: true });
    return true;
  });
}

/**
 * Count one against a per-UTC-day cap; false once the cap is reached. Shared
 * with the OAuth endpoints (mcp-oauth.ts), whose in-memory limits reset with
 * every instance.
 */
export async function consumeSystemDailyCounter(name: string, max: number): Promise<boolean> {
  return countAgainstDailyCap(name, utcDay(), max);
}

function consumeDailyCounter(key: string, max: number): Promise<boolean> {
  return consumeSystemDailyCounter(`agent_signup_${key}`, max);
}

/** Doc-id-safe stand-in for something we count by but don't want to store. */
function hashedCounterKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/** Doc-id-safe stand-in for a caller's address. */
export function ipCounterKey(ip: string): string {
  return hashedCounterKey(ip);
}

/** What went wrong, for the log. An Error's message is lost when the object itself is logged. */
function describeError(error: unknown): { message: string; code?: unknown; provider?: unknown } {
  const { code, provider } = (error ?? {}) as { code?: unknown; provider?: unknown };
  return { message: maskAddressesIn(error instanceof Error ? error.message : String(error)), code, provider };
}

const SIGNUPS_COUNTER = "agent_signup_signups";

/**
 * Send the owner's email. The caller has claimed it on the day's counter, so
 * nobody else is sending. A failure gives the claim back for the next signup.
 * The key covers a send that went through but was never recorded.
 *
 * Never throws: a failed notice must not cost anyone their signup.
 */
async function sendSignupVolumeNotice(day: string): Promise<void> {
  let outcome: SignupNoticeState = { noticeClaimedAt: 0 };
  try {
    await emailSend().sendTransactionalEmail({
      to: SIGNUP_VOLUME_NOTICE_TO,
      ...buildSignupVolumeEmail(day),
      idempotencyKey: `agent-signup-volume-${day}`,
      category: "internal",
    });
    outcome = { noticeSentAt: Date.now() };
  } catch (error) {
    logger.error("Agent signup: volume notice failed", { day, error: describeError(error) });
  }
  await dailyCounterRef(SIGNUPS_COUNTER, day)
    .set(outcome, { merge: true })
    .catch((error: unknown) => logger.warn("Agent signup: volume notice state not saved", { day, error: describeError(error) }));
}

export async function handleAgentSignup(req: HttpReq, res: HttpRes, issueTokens: IssueTokens): Promise<void> {
  // The address is checked before any limit, so a bad one doesn't use up a try.
  const body = (req.body || {}) as Record<string, unknown>;
  const email = normalizeSignupEmail(body.email);
  if (!email) {
    fail(res, 400, "invalid_request", "email is required and must be a valid address");
    return;
  }
  if (isUndeliverableAddress(email)) {
    fail(
      res,
      400,
      "invalid_request",
      "email must be a real mailbox. The claim link is mailed there, and this domain is reserved for examples and " +
        "can't receive mail. Ask the user for their own address."
    );
    return;
  }

  const ip = getClientIp(req);
  if (!signupLimiter.consume(`signup:${ip}`, MAX_SIGNUPS_PER_IP_PER_HOUR).allowed) {
    failLimit(res, "Too many signups from this address. Try again later.");
    return;
  }
  const agentName = sanitizeAgentName(body.agent_name);

  const instance = defaultInstance();
  const clerk = instance ? clerkFor(instance) : null;
  if (!instance || !clerk || !emailSend().isTransactionalEmailConfigured()) {
    logger.error("Agent signup unavailable: Clerk or email not configured", { instance });
    fail(res, 503, "temporarily_unavailable", "Signup is unavailable right now.");
    return;
  }

  // First of the stored limits: a script's tagged addresses are the bulk of
  // what gets refused, and here that costs one read and spends no other budget.
  if (
    hasPlusTag(email) &&
    !(await consumeDailyCounter(`tagged_${emailDomain(email)}`, MAX_TAGGED_SIGNUPS_PER_DOMAIN_PER_DAY))
  ) {
    failLimit(
      res,
      "Agent signups with a +tag in the address are at today's limit for this email domain. Use the address without the +tag."
    );
    return;
  }

  // Before the shared budgets, so this caller runs out before they do.
  if (!(await consumeDailyCounter(`ip_${ipCounterKey(ip)}`, MAX_ATTEMPTS_PER_IP_PER_DAY))) {
    failLimit(res, "Too many signups from this address today. Try again tomorrow.");
    return;
  }

  if (!(await consumeDailyCounter("lookups", MAX_LOOKUPS_PER_DAY))) {
    failLimit(res, "Agent signups are at today's limit. Try again tomorrow.");
    return;
  }

  // One answer for "has an account" and "is on our suppression list", so the
  // reply can't be used to tell which addresses bounced or complained, and is
  // a weaker test of who has an account.
  const suppressed = (await emailSuppression().getActiveSuppressions([email])).length > 0;
  const existing = suppressed ? null : await clerk.users.getUserList({ emailAddress: [email], limit: 1 });
  if (suppressed || (existing && existing.data.length > 0)) {
    fail(
      res,
      409,
      "account_exists",
      "This email can't be used for agent signup. If it already has an exit1 account, connect to it with OAuth " +
        `instead: add the MCP server ${APP_ORIGIN}/mcp/v1 to your client and sign in, or ask the owner for an API key.`
    );
    return;
  }

  // Before the shared budgets, so tagged copies of one address can't use them up.
  if (!(await consumeDailyCounter(`mailbox_${hashedCounterKey(baseMailbox(email))}`, MAX_SIGNUPS_PER_MAILBOX_PER_DAY))) {
    failLimit(
      res,
      `This mailbox already had ${MAX_SIGNUPS_PER_MAILBOX_PER_DAY} agent signups today, and an address with a +tag ` +
        "counts as the same mailbox. Use the account you already made, or try again tomorrow."
    );
    return;
  }

  const day = utcDay();
  let noticeIsOurs = false;
  if (
    !(await consumeDailyCounter(`domain_${emailDomain(email)}`, MAX_SIGNUPS_PER_DOMAIN_PER_DAY)) ||
    !(await countAgainstDailyCap(SIGNUPS_COUNTER, day, MAX_SIGNUPS_PER_DAY, (count, stored) => {
      // Set on every run: Firestore runs this again when two signups collide.
      noticeIsOurs = shouldSendSignupNotice(count, stored, Date.now());
      return noticeIsOurs ? { noticeClaimedAt: Date.now() } : {};
    }))
  ) {
    failLimit(res, "Agent signups are at today's limit. Try again tomorrow.");
    return;
  }
  if (noticeIsOurs) await sendSignupVolumeNotice(day);

  const now = Date.now();
  const user = await clerk.users.createUser({
    emailAddress: [email],
    skipPasswordRequirement: true,
    // Terms are accepted by the owner on the claim page, not by the agent.
    skipLegalChecks: true,
    publicMetadata: { agentSignup: { status: "unclaimed" } },
  });
  const uid = user.id;

  let tokens: { accessToken: string; refreshToken: string; expiresIn: number };
  try {
    const state: StoredAgentSignup = { status: "unclaimed", agentName, email, createdAt: now, clerkInstance: instance };
    await mergeUserFields(uid, { agentSignup: state, acquisitionOrigin: "agent_signup" });

    tokens = await issueTokens({
      userId: uid,
      clientId: AGENT_SIGNUP_CLIENT_ID,
      clientName: agentName,
      scopes: [...DEFAULT_MCP_SCOPES],
      provisional: true,
    });
  } catch (error) {
    // A Clerk user with no signup state would lock its real owner out (the
    // app sends them to /claim, which finds nothing) and would block a retry
    // with a 409. Undo it.
    logger.error("Agent signup failed after creating the Clerk user, rolling back", { uid, error });
    await clerk.users.deleteUser(uid).catch((e: unknown) => logger.error("Agent signup rollback failed", { uid, e }));
    await deleteUserDoc(uid).catch(() => {});
    throw error;
  }

  // The ticket goes to the inbox only. Handing it to the agent would give it a
  // browser session on an address it hasn't proven it owns.
  let claimEmailSent = false;
  try {
    const ticket = await clerk.signInTokens.createSignInToken({ userId: uid, expiresInSeconds: CLAIM_TICKET_TTL_SECONDS });
    // In the fragment, so it never reaches a server log, and index.html moves
    // it out of the URL before analytics loads.
    const claimUrl = `${APP_ORIGIN}/claim#ticket=${encodeURIComponent(ticket.token)}`;
    const mail = buildClaimEmail({ agentName, email, claimUrl });
    await emailSend().sendTransactionalEmail({
      to: email,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      category: "account",
      meta: { kind: "agent_signup_claim", userId: uid },
    });
    claimEmailSent = true;
  } catch (error) {
    // The owner can still sign in with an email code; the app routes an
    // unclaimed account to /claim either way.
    logger.error("Agent signup: claim email failed", { uid, error: describeError(error) });
  }

  logger.info("Agent signup created account", { uid, agentName, instance, claimEmailSent });

  res.status(201).json({
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
    scope: DEFAULT_MCP_SCOPES.join(" "),
    account: { email, status: "unclaimed", claim_email_sent: claimEmailSent },
    mcp_url: `${APP_ORIGIN}/mcp/v1`,
    api_base: PUBLIC_API_BASE,
    next_steps:
      `Tell the user to open the email sent to ${email} and claim the account. Until they do, checks run but ` +
      "no alerts are delivered and test alerts are refused. The token stops working if the user signs in without " +
      "claiming, and when the account is paused. Unclaimed accounts are paused after 7 days and deleted after 30.",
  });
}


// ── Claim callables (the /claim page) ──

/** Where alerts would go today: shown on /claim so nothing the agent set up is hidden. */
async function describeAlertChannels(uid: string): Promise<{ emailRecipients: string[]; webhookHosts: string[] }> {
  const [emailSettings, webhooks] = await Promise.all([
    getEmailSettings(uid),
    listWebhooksForAccount(uid),
  ]);
  const raw: unknown = emailSettings?.recipients;
  const emailRecipients = Array.isArray(raw) ? raw.filter((r): r is string => typeof r === "string") : [];
  const webhookHosts = webhooks.map((w) => {
    try {
      return new URL(String(w.data.url)).host;
    } catch {
      return "webhook";
    }
  });
  return { emailRecipients, webhookHosts };
}

/**
 * A Clerk user that says "unclaimed" but has no Firestore state can only come
 * from a half-finished signup. Clear the flag so the owner isn't stuck on
 * /claim forever. Tries both instances, as the app may be on either.
 */
async function clearOrphanedClaimFlag(uid: string): Promise<void> {
  for (const instance of ["prod", "dev"] as const) {
    const clerk = clerkFor(instance);
    if (!clerk) continue;
    try {
      const user = await clerk.users.getUser(uid);
      const flag = (user.publicMetadata as { agentSignup?: { status?: string } }).agentSignup;
      if (flag?.status === "unclaimed") {
        await clerk.users.updateUserMetadata(uid, { publicMetadata: { agentSignup: null } });
        logger.warn("Cleared orphaned agent-signup flag", { uid, instance });
      }
      return;
    } catch {
      // Not in this instance; try the other.
    }
  }
}

export const getAgentClaim = onCall(
  { cors: true, maxInstances: 10, secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV] },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
    const state = await readState(uid);
    if (!state) {
      await clearOrphanedClaimFlag(uid);
      return { success: true, data: { status: "none" } };
    }

    const [count, channels] = await Promise.all([
      countChecksForAccount(uid),
      describeAlertChannels(uid),
    ]);
    return {
      success: true,
      data: {
        status: state.status,
        agentName: state.agentName,
        email: state.email,
        checkCount: count,
        createdAt: state.createdAt,
        ...channels,
      },
    };
  }
);

async function setChecksClaimed(uid: string): Promise<number> {
  const checks = await listChecksForAccount(uid);
  const touched: string[] = [];
  const now = Date.now();
  const batchSize = 400;
  for (let i = 0; i < checks.length; i += batchSize) {
    const batch = firestore.batch();
    for (const check of checks.slice(i, i + batchSize)) {
      const update: { [field: string]: FirebaseFirestore.FieldValue | boolean | number | string | null } = {
        agentUnclaimed: FieldValue.delete(),
      };
      // Undo the expiry sweep's pause, and only that pause.
      if (check.disabled === true && check.disabledReason === PAUSED_REASON) {
        update.disabled = false;
        update.disabledReason = FieldValue.delete();
        update.disabledAt = FieldValue.delete();
        const pingFields = resumedPingFields(check, now);
        // Without a ping the check holds its status, and an old "online" would
        // stay green for a job that never reports again.
        if (pingFields.lastPingAt === null) Object.assign(update, pingFields, { status: "unknown" });
      }
      updateCheckFields(check.id, update, batch);
      touched.push(check.id);
    }
    await batch.commit();
  }
  await Promise.all(touched.map((id) => checksModule().notifyCheckEdit(id, "modified")));
  return touched.length;
}

async function revokeAgentTokens(uid: string): Promise<void> {
  const snap = await firestore
    .collection("mcp_oauth_tokens")
    .where("userId", "==", uid)
    .where("clientId", "==", AGENT_SIGNUP_CLIENT_ID)
    .get();
  const batch = firestore.batch();
  snap.docs.forEach((d) => batch.update(d.ref, { revoked: true }));
  if (!snap.empty) await batch.commit();
}

/**
 * Revoking the agent must also remove where it pointed alerts. Otherwise a
 * webhook or recipient it added while unclaimed would keep receiving every
 * alert for checks the owner adds later.
 */
async function removeAgentAlertChannels(uid: string): Promise<void> {
  const webhooks = await listWebhooksForAccount(uid);
  const batch = firestore.batch();
  webhooks.forEach((w) => deleteWebhookDoc(w.id, batch));
  deleteEmailSettings(uid, batch);
  await batch.commit();
}

async function enableEmailAlertsTo(uid: string, email: string): Promise<void> {
  const ref = emailSettingsRef(uid);
  const now = Date.now();
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? snap.data() || {} : {};
    const recipients: string[] = Array.isArray(existing.recipients) ? existing.recipients : [];
    const merged = recipients.some((r) => r.toLowerCase() === email) ? recipients : [...recipients, email];
    const events: string[] =
      Array.isArray(existing.events) && existing.events.length ? existing.events : ["website_down", "website_up"];
    tx.set(
      ref,
      {
        userId: uid,
        enabled: true,
        recipients: merged,
        events,
        ...(existing.checkFilter ? {} : { checkFilter: { mode: "all" } }),
        updatedAt: now,
        ...(snap.exists ? {} : { createdAt: now }),
      },
      { merge: true }
    );
  });
}

export const claimAgentAccount = onCall(
  {
    cors: true,
    maxInstances: 10,
    secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM],
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
    const keepAgentAccess = request.data?.keepAgentAccess === true;
    const emailAlerts = request.data?.emailAlerts !== false;

    const state = await readState(uid);
    if (!state) throw new HttpsError("not-found", "This account wasn't created by an agent");
    if (state.status === "claimed") return { success: true };

    // The decision is stored BEFORE tokens are revoked. checkAgentToken reads
    // it, so a token minted by a refresh racing the revocation is dead anyway.
    const now = Date.now();
    await mergeUserFields(uid, {
      // The claim page states that claiming accepts the Terms; the agent never could.
      agentSignup: { status: "claimed", claimedAt: now, termsAcceptedAt: now, keptAgentAccess: keepAgentAccess },
      onboardingCompletedAt: now,
    });

    if (!keepAgentAccess) {
      await revokeAgentTokens(uid);
      await removeAgentAlertChannels(uid);
    }
    if (emailAlerts) await enableEmailAlertsTo(uid, state.email);
    await checkHelpers().notifySettingsEdit(uid);

    const checks = await setChecksClaimed(uid);

    const clerk = clerkFor(state.clerkInstance);
    if (clerk) {
      try {
        await clerk.users.updateUserMetadata(uid, {
          publicMetadata: { agentSignup: { status: "claimed" }, onboardingCompletedAt: now },
        });
        const user = await clerk.users.getUser(uid);
        await clerkWebhook().syncSignupToEmailProviders({
          userId: uid,
          email: state.email,
          firstName: user.firstName,
          lastName: user.lastName,
          createdAt: user.createdAt,
        });
      } catch (error) {
        // The claim itself is done; a stale metadata flag only means one more
        // trip through /claim, which returns straight to the dashboard.
        logger.warn("Agent claim: Clerk/provider follow-up failed", { uid, error });
      }
    }

    logger.info("Agent account claimed", { uid, keepAgentAccess, emailAlerts, checks });
    return { success: true };
  }
);

// ── Expiry (VPS cron) ──

export async function runAgentSignupExpiry(): Promise<void> {
  const now = Date.now();
  const rows = await listUsersWithAgentSignupStatus("unclaimed");
  let paused = 0;
  let deleted = 0;

  for (const row of rows) {
    const state = row.data.agentSignup as StoredAgentSignup;
    const action = agentSignupExpiryAction(state, now);
    try {
      if (action === "pause") {
        const checks = await listChecksForAccount(row.id);
        const batch = firestore.batch();
        const ids: string[] = [];
        for (const c of checks) {
          if (c.disabled === true) continue;
          updateCheckFields(c.id, { disabled: true, disabledReason: PAUSED_REASON, disabledAt: now }, batch);
          ids.push(c.id);
        }
        // pausedAt also stops the agent's token (agentTokenAllowed), so it
        // can't re-enable these or create new checks.
        updateUserFields(row.id, { "agentSignup.pausedAt": now }, batch);
        await batch.commit();
        await Promise.all(ids.map((id) => checksModule().notifyCheckEdit(id, "modified")));
        paused++;
      } else if (action === "delete") {
        // Clerk first: if it fails, the Firestore state survives and tomorrow's
        // sweep retries. Deleting data first would orphan the Clerk user.
        const clerk = clerkFor(state.clerkInstance);
        if (!clerk) throw new Error(`No Clerk client for instance ${state.clerkInstance}`);
        try {
          await clerk.users.deleteUser(row.id);
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
        }
        const checkIds = (await listCheckFieldsForAccount(row.id, [])).map((row) => row.id);
        await usersModule().deleteAllUserData(row.id);
        await Promise.all(checkIds.map((id) => checksModule().notifyCheckEdit(id, "removed")));
        deleted++;
      }
    } catch (error) {
      logger.error("Agent signup expiry failed for user", { uid: row.id, action, error });
    }
  }

  logger.info("Agent signup expiry sweep", { unclaimed: rows.length, paused, deleted });
}
