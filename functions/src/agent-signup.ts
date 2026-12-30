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
import { getClientIp } from "./rate-limit";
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
  buildClaimEmail,
  buildSignupVolumeEmail,
  isUndeliverableAddress,
  maskAddressesIn,
  normalizeSignupEmail,
  sanitizeAgentName,
  shouldSendSignupNotice,
  type AgentSignupState,
} from "./agent-signup-policy";
import {
  AGENT_SIGNUP_LIMITS,
  attemptCounters,
  buildSignupCeilingEmail,
  counterBinding,
  createCounters,
  decideSignupLimit,
  refusalStaysTrue,
  shouldSendCeilingNotice,
  SIGNUP_REFUSAL_WAY_OUT,
  signupNetwork,
  signupRefusal,
  signupRefusalBody,
  signupsDayCounterId,
  upstreamFailureCounterId,
  utcDay,
  withoutTrailingDot,
  type CeilingNoticeState,
  type SignupCounter,
  type SignupGoAhead,
  type SignupLimitDecision,
  type SignupLimitLayer,
  type SignupRefusal,
} from "./agent-signup-limit-policy";
import {
  giveBackSystemCounters,
  mergeSystemCounterFields,
  readSystemCounters,
  transactSystemCounters,
  type CounterDoc,
} from "./system-counters-repo";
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
const SIGNUP_NOTICE_TO = "morten@exit1.dev";
export const AGENT_SIGNUP_CLIENT_ID = "agent-signup";
// Matches the 7-day pause. After that the owner signs in with an email code
// instead, and the app still routes an unclaimed account to /claim.
const CLAIM_TICKET_TTL_SECONDS = 7 * 24 * 60 * 60;
const PAUSED_REASON = "Unclaimed agent account: open the claim email to resume";

// How many refusals one instance remembers (see rememberRefusal).
const REMEMBERED_REFUSALS_MAX = 10_000;
// And for how long. Short, because a full ceiling can open again at any moment.
const REMEMBERED_REFUSAL_MS = 15 * 1000;
// What a caller is told to wait when the counters or Clerk can't be reached.
const UNAVAILABLE_RETRY_SECONDS = 60;
// Tries at the counters before that answer, and the wait between them (grows, with jitter).
const LIMIT_STORE_ATTEMPTS = 4;
const LIMIT_STORE_BACKOFF_MS = 40;
// How long a caller's answer may wait for the owner's email to be sent.
const OWNER_NOTICE_WAIT_MS = 2000;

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
type HttpRes = {
  status: (n: number) => { json: (b: unknown) => void };
  set: (name: string, value: string) => unknown;
};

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

/** 429 with Retry-After, and the same seconds and the way out in the body. */
function refuse(res: HttpRes, refusal: { retryAfterSeconds: number; message: string }): void {
  res.set("Retry-After", String(refusal.retryAfterSeconds));
  res.status(429).json(signupRefusalBody(refusal));
}

/**
 * Count one against a per-UTC-day cap; false once the cap is reached. Shared
 * with the OAuth endpoints (mcp-oauth.ts), whose in-memory limits reset with
 * every instance. Costs one read, and one write unless the cap is reached.
 */
export async function consumeSystemDailyCounter(name: string, max: number): Promise<boolean> {
  const now = Date.now();
  const id = `${name}_${utcDay(now)}`;
  return transactSystemCounters(
    [id],
    (stored) => {
      const count = (Number(stored.get(id)?.count) || 0) + 1;
      return count > max ? { result: false, writes: [] } : { result: true, writes: [{ id, fields: { count } }] };
    },
    now
  );
}

/** Doc-id-safe stand-in for a caller's address. */
export function ipCounterKey(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 24);
}

/** What went wrong, for the log. An Error's message is lost when the object itself is logged. */
function describeError(error: unknown): { message: string; code?: unknown; provider?: unknown } {
  const { code, provider } = (error ?? {}) as { code?: unknown; provider?: unknown };
  // maskAddressesIn hides the name ("j***@site.com"). The domain goes too: on
  // a one person domain it names the person.
  const message = maskAddressesIn(error instanceof Error ? error.message : String(error)).replace(
    /\*\*\*@[^\s@<>"'`()[\],;:]+/g,
    "***@***"
  );
  return { message, code, provider };
}

// ── The stored limits ──

/** The two emails the owner of exit1 can get in a day, and the fields each keeps on the day's counter. */
type OwnerNotice = "volume" | "ceiling";
const NOTICE_FIELDS: Record<OwnerNotice, { claimedAt: string; sentAt: string; failedAt: string }> = {
  volume: { claimedAt: "noticeClaimedAt", sentAt: "noticeSentAt", failedAt: "noticeFailedAt" },
  ceiling: { claimedAt: "ceilingNoticeClaimedAt", sentAt: "ceilingNoticeSentAt", failedAt: "ceilingNoticeFailedAt" },
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * Firestore already retries a transaction that lost a race. When it gives up,
 * or a read fails, try a few more times with a short wait before the caller
 * is told the route is unavailable: a burst of signups is exactly when the
 * counters are contended.
 */
async function withStoreRetries<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= LIMIT_STORE_ATTEMPTS) throw error;
      await sleep(LIMIT_STORE_BACKOFF_MS * attempt * (0.5 + Math.random()));
    }
  }
}

const storedCountIn = (stored: ReadonlyMap<string, CounterDoc>) => (id: string): number => Number(stored.get(id)?.count);

/**
 * Look at the counters without counting, so a try that would be refused is
 * turned away before Clerk is asked about the address, and spends nothing.
 * Also hands back what the day's counter says about the owner's email.
 *
 * Costs one read per counter: 9, or 10 with a plus tag.
 */
async function peekSignupLimits(
  counters: SignupCounter[],
  now: number
): Promise<{ decision: SignupLimitDecision; dayState: CeilingNoticeState }> {
  const stored = await withStoreRetries(() => readSystemCounters(counters.map((counter) => counter.id)));
  return {
    decision: decideSignupLimit(counters, storedCountIn(stored), now),
    dayState: stored.get(signupsDayCounterId(now)) ?? {},
  };
}

type CountOutcome = { decision: SignupLimitDecision; notice: OwnerNotice | null };

/**
 * Count one try: read its counters, let the rule decide, and store the new
 * counts, all in one transaction, so two callers can never both take the last
 * place. A refusal (someone else got there since the peek) writes nothing.
 * When this account is the one that takes the day past the owner's threshold,
 * that email is claimed in the same write.
 *
 * Costs, for an address that turns out to have an account: 3 reads and 3
 * writes. For an account made: 9 reads, and 7 writes (9 when the domain
 * already had an account today). One more of each with a plus tag. A refusal
 * costs the reads only.
 */
async function countSignup(counters: SignupCounter[], now: number): Promise<CountOutcome> {
  const dayId = signupsDayCounterId(now);
  return withStoreRetries(() =>
    transactSystemCounters<CountOutcome>(
      counters.map((counter) => counter.id),
      (stored) => {
        const decision = decideSignupLimit(counters, storedCountIn(stored), now);
        if (!decision.allowed) return { result: { decision, notice: null }, writes: [] };
        const signupNumber = decision.counts[dayId];
        const notice =
          signupNumber !== undefined && shouldSendSignupNotice(signupNumber, stored.get(dayId) ?? {}, now)
            ? "volume"
            : null;
        const writes = Object.entries(decision.counts).map(([id, count]) => ({
          id,
          fields: { count, ...(notice && id === dayId ? { [NOTICE_FIELDS.volume.claimedAt]: now } : {}) },
        }));
        return { result: { decision, notice }, writes };
      },
      now
    )
  );
}

/**
 * Claim the day's ceiling email for this caller. True for exactly one caller
 * until the claim runs out, however many are refused at the same moment.
 * Never throws. Costs one read, and one write for the caller that gets it.
 */
async function claimCeilingNotice(layer: SignupLimitLayer, now: number): Promise<boolean> {
  const dayId = signupsDayCounterId(now);
  try {
    return await transactSystemCounters<boolean>(
      [dayId],
      (stored) =>
        shouldSendCeilingNotice(layer, stored.get(dayId) ?? {}, now)
          ? { result: true, writes: [{ id: dayId, fields: { [NOTICE_FIELDS.ceiling.claimedAt]: now } }] }
          : { result: false, writes: [] },
      now
    );
  } catch (error) {
    logger.warn("Agent signup: ceiling notice not claimed", { error: describeError(error) });
    return false;
  }
}

/**
 * Send the owner's email. The caller has claimed it on the day's counter, so
 * nobody else is sending. After a failure the claim stands until it runs out,
 * then the next signup or refusal tries again with the same key. The key also
 * covers a send that went through but was never recorded.
 *
 * Never throws: a failed notice must not cost anyone their signup.
 */
async function sendOwnerNotice(notice: OwnerNotice, now: number): Promise<void> {
  const day = utcDay(now);
  const fields = NOTICE_FIELDS[notice];
  // A failed send leaves the claim standing, so the next try is only made when
  // the claim runs out (SIGNUP_NOTICE_CLAIM_MS). With the mail provider down,
  // the refusals in between cost no write and wait for nothing.
  let outcome: Record<string, number> = { [fields.failedAt]: now };
  try {
    await emailSend().sendTransactionalEmail({
      to: SIGNUP_NOTICE_TO,
      ...(notice === "volume" ? buildSignupVolumeEmail(day) : buildSignupCeilingEmail(day)),
      idempotencyKey: `agent-signup-${notice}-${day}`,
      category: "internal",
    });
    outcome = { [fields.sentAt]: now };
  } catch (error) {
    logger.warn("Agent signup: owner notice failed", { notice, day, error: describeError(error) });
  }
  await mergeSystemCounterFields(signupsDayCounterId(now), outcome).catch((error: unknown) =>
    logger.warn("Agent signup: owner notice state not saved", { notice, day, error: describeError(error) })
  );
}

/**
 * The caller's answer waits for the owner's email only this long. A send that
 * takes longer goes on by itself, and if the instance is stopped under it the
 * claim runs out and the next refusal sends it with the same key.
 */
async function sendOwnerNoticeBriefly(notice: OwnerNotice, now: number): Promise<void> {
  const sending = sendOwnerNotice(notice, now).catch((error: unknown) =>
    logger.warn("Agent signup: owner notice failed", { notice, error: describeError(error) })
  );
  await Promise.race([sending, sleep(OWNER_NOTICE_WAIT_MS)]);
}

// ── What an instance may remember ──
//
// Without this every refused try reads 9 or 10 counters, and one address in a
// loop can read without end. Two memories, both set only by a refusal that was
// just read from the store, and neither ever makes a wait longer:
//
//   - The day's lookups used up: true for everyone until midnight, because
//     nothing ever takes one off that count. Remembered until then.
//   - Any other refusal for 15 seconds, per network AND per counter that was
//     full. Short on purpose: a place counted for a signup that then fails is
//     given back, and so are the tries of a caller Clerk could not serve, so
//     "full" can stop being true at any moment. A try is answered from here
//     only when it would be held against that same counter: the same inbox,
//     the same tagged domain, the same domain, or a counter that holds every
//     address (the network's tries, the route's ceilings). Another address
//     from the same network, which our own refusal texts tell the agent to
//     try, goes to the store. So does another network.
type Remembered = { layer: SignupLimitLayer; resetsAt: number; until: number };
const shortRefusals = new Map<string, Remembered>();
let lookupsRefusal: Remembered | null = null;

export function forgetAgentSignupRefusalsForTests(): void {
  shortRefusals.clear();
  lookupsRefusal = null;
}

/** For the tests: how many short refusals this instance holds. */
export function rememberedAgentSignupRefusalsForTests(): number {
  return shortRefusals.size;
}

function rememberRefusal(refusal: SignupRefusal, network: string, now: number): void {
  if (refusalStaysTrue(refusal.layer)) {
    lookupsRefusal = { layer: refusal.layer, resetsAt: refusal.resetsAt, until: refusal.resetsAt };
    return;
  }
  if (refusal.binding === undefined) return;
  const key = `${network}|${refusal.binding}`;
  // Full: let the oldest go. It costs that caller one more look at the store.
  shortRefusals.delete(key);
  if (shortRefusals.size >= REMEMBERED_REFUSALS_MAX) {
    const oldest = shortRefusals.keys().next();
    if (!oldest.done) shortRefusals.delete(oldest.value);
  }
  shortRefusals.set(key, {
    layer: refusal.layer,
    resetsAt: refusal.resetsAt,
    until: Math.min(refusal.resetsAt, now + REMEMBERED_REFUSAL_MS),
  });
}

/**
 * The refusal this instance still holds for this try, with the wait left now:
 * the day's lookups, or a counter this try would be held against that was
 * full for this network a moment ago. Costs nothing.
 */
function rememberedRefusal(network: string, counters: SignupCounter[], now: number): SignupRefusal | null {
  if (lookupsRefusal && now >= lookupsRefusal.until) lookupsRefusal = null;
  let last: Remembered | null = lookupsRefusal;
  for (const counter of counters) {
    const key = `${network}|${counterBinding(counter)}`;
    const held = shortRefusals.get(key);
    if (!held) continue;
    if (now >= held.until) shortRefusals.delete(key);
    else if (!last || held.resetsAt > last.resetsAt) last = held;
  }
  return last ? signupRefusal(last.layer, last.resetsAt, now) : null;
}

/**
 * Answer a refused caller, and tell the owner when a ceiling did it and
 * nobody has yet today. `dayState` is what the day's counter said when it was
 * last read, or null when it was not: then the store is asked.
 */
async function answerRefusal(
  res: HttpRes,
  refusal: SignupRefusal,
  network: string,
  now: number,
  dayState: CeilingNoticeState | null
): Promise<void> {
  rememberRefusal(refusal, network, now);
  logger.warn("Agent signup refused by a limit", { layer: refusal.layer, retryAfterSeconds: refusal.retryAfterSeconds });
  if (shouldSendCeilingNotice(refusal.layer, dayState ?? {}, now) && (await claimCeilingNotice(refusal.layer, now))) {
    await sendOwnerNoticeBriefly("ceiling", now);
  }
  refuse(res, refusal);
}

/**
 * The counters can't be read or written, also after the retries: refuse with
 * a 503. The signup could not finish anyway (the account and its tokens are
 * stored in the same database a moment later), and the one store error a
 * caller can provoke is contention from a flood, which is when the limit has
 * to hold.
 */
function answerUnavailable(res: HttpRes, what: string, error: unknown): void {
  logger.error(`Agent signup: ${what}, refusing`, { error: describeError(error) });
  res.set("Retry-After", String(UNAVAILABLE_RETRY_SECONDS));
  fail(res, 503, "temporarily_unavailable", `Signup is unavailable right now. Try again in a minute. ${SIGNUP_REFUSAL_WAY_OUT}`);
}

/**
 * Whether a network whose try failed because Clerk failed gets that try back.
 * Yes for its first few such failures of the hour, counted here in the store.
 * After that a failed try stays a try, and the stored network limit (3 an
 * hour, 5 a day) stops the caller with a 429 and that window's Retry-After.
 * Without this cap one network could go on for ever during an outage, and
 * each try takes one of the day's 1000 lookups from everyone.
 *
 * Never throws: when the count can't be stored the try is kept.
 * Costs one read, and one write when the answer is yes.
 */
async function forgiveUpstreamFailure(ip: string, now: number): Promise<boolean> {
  const id = upstreamFailureCounterId(ip, now);
  return withStoreRetries(() =>
    transactSystemCounters<boolean>(
      [id],
      (stored) => {
        const failures = Math.max(0, Math.floor(Number(stored.get(id)?.count)) || 0);
        return failures < AGENT_SIGNUP_LIMITS.upstreamFailuresPerHour
          ? { result: true, writes: [{ id, fields: { count: failures + 1 } }] }
          : { result: false, writes: [] };
      },
      now
    )
  ).catch((error: unknown) => {
    logger.warn("Agent signup: upstream failure not counted, the try is kept", { error: describeError(error) });
    return false;
  });
}

/**
 * Counts that were made for an account that was then not made go back.
 *
 * `counters` says which. Always the per account places: the inbox, the
 * domain and the route's ceilings. The caller's own network and tag tries
 * only when the failure was Clerk's or ours and forgiveUpstreamFailure said
 * yes. The day's lookups never go back: the lookup happened.
 *
 * Never throws. Costs one read and one write per counter given back.
 */
async function giveBackPlaces(counted: SignupGoAhead, counters: SignupCounter[], now: number): Promise<void> {
  const ids = counters
    .filter((counter) => counter.layer !== "lookups" && counter.id in counted.counts)
    .map((counter) => counter.id);
  await withStoreRetries(() => giveBackSystemCounters(ids, now)).catch((error: unknown) =>
    logger.warn("Agent signup: counted places not given back", { error: describeError(error) })
  );
}

const ACCOUNT_EXISTS_TEXT =
  "This email can't be used for agent signup. If it already has an exit1 account, connect to it with OAuth " +
  `instead: add the MCP server ${APP_ORIGIN}/mcp/v1 to your client and sign in, or ask the owner for an API key.`;

/**
 * `clock` is for the tests. The answer to a signup that goes through is the
 * wire contract of the published exit1-mcp package: add to it, never change it.
 */
export async function handleAgentSignup(
  req: HttpReq,
  res: HttpRes,
  issueTokens: IssueTokens,
  clock: () => number = Date.now
): Promise<void> {
  // The address is checked before any limit, so a bad one doesn't use up a try.
  const body = (req.body || {}) as Record<string, unknown>;
  const given = normalizeSignupEmail(body.email);
  if (!given) {
    fail(res, 400, "invalid_request", "email is required and must be a valid address");
    return;
  }
  // "jane@site.com." is jane@site.com: one account, one inbox, one count.
  const email = withoutTrailingDot(given);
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

  const now = clock();
  const ip = getClientIp(req);
  const network = signupNetwork(ip);
  const agentName = sanitizeAgentName(body.agent_name);

  const instance = defaultInstance();
  const clerk = instance ? clerkFor(instance) : null;
  if (!instance || !clerk || !emailSend().isTransactionalEmailConfigured()) {
    logger.error("Agent signup unavailable: Clerk or email not configured", { instance });
    fail(res, 503, "temporarily_unavailable", "Signup is unavailable right now.");
    return;
  }

  const perTry = attemptCounters({ email, ip }, now);
  const perAccount = createCounters({ email }, now);

  const remembered = rememberedRefusal(network, [...perTry, ...perAccount], now);
  if (remembered) {
    refuse(res, remembered);
    return;
  }

  // Before the lookup: whoever would be refused is refused here, whether the
  // address has an account or not, and nothing is counted.
  let peek: Awaited<ReturnType<typeof peekSignupLimits>>;
  try {
    peek = await peekSignupLimits([...perTry, ...perAccount], now);
  } catch (error) {
    answerUnavailable(res, "limit counters unavailable", error);
    return;
  }
  if (!peek.decision.allowed) {
    await answerRefusal(res, peek.decision, network, now, peek.dayState);
    return;
  }

  // One answer for "has an account" and "is on our suppression list", so the
  // reply can't be used to tell which addresses bounced or complained, and is
  // a weaker test of who has an account.
  const suppressed = (await emailSuppression().getActiveSuppressions([email])).length > 0;
  const existing = suppressed ? null : await clerk.users.getUserList({ emailAddress: [email], limit: 1 });
  const taken = suppressed || (existing !== null && existing.data.length > 0);

  // Counted before the caller hears anything about the address: a try for an
  // address that has an account, a place on every layer for one that is free.
  let counted: CountOutcome;
  try {
    counted = await countSignup(taken ? perTry : [...perTry, ...perAccount], now);
  } catch (error) {
    answerUnavailable(res, "limit counters unavailable", error);
    return;
  }
  if (!counted.decision.allowed) {
    await answerRefusal(res, counted.decision, network, now, null);
    return;
  }
  if (taken) {
    fail(res, 409, "account_exists", ACCOUNT_EXISTS_TEXT);
    return;
  }
  const places = counted.decision;
  if (counted.notice) await sendOwnerNoticeBriefly(counted.notice, now);

  let user: { id: string };
  try {
    user = await clerk.users.createUser({
      emailAddress: [email],
      skipPasswordRequirement: true,
      // Terms are accepted by the owner on the claim page, not by the agent.
      skipLegalChecks: true,
      publicMetadata: { agentSignup: { status: "unclaimed" } },
    });
  } catch (error) {
    // No account was made, so no place is spent on it.
    const { status, errors } = (error ?? {}) as { status?: number; errors?: Array<{ code?: string }> };
    if (errors?.some((one) => one.code === "form_identifier_exists")) {
      // Two signups for one new address at the same moment: the other one won.
      await giveBackPlaces(places, perAccount, now);
      fail(res, 409, "account_exists", ACCOUNT_EXISTS_TEXT);
    } else if (status === 400 || status === 422) {
      await giveBackPlaces(places, perAccount, now);
      logger.warn("Agent signup: Clerk did not accept the address", { status, error: describeError(error) });
      fail(res, 400, "invalid_request", "email was not accepted. Use the user's own address, written plainly.");
    } else if (status === 401 || status === 403 || status === 404 || status === 429) {
      // Clerk is up and refuses us: a wrong key, a blocked request, our quota.
      // That is ours to fix, and trying again does not help, so the try stays.
      await giveBackPlaces(places, perAccount, now);
      logger.error("Agent signup: Clerk refused our request, check the key and the quota", { status });
      answerUnavailable(res, "Clerk refused our request", error);
    } else {
      // Clerk is failing (5xx, a timeout, no answer), not the caller: its tries
      // go back too, a few times an hour.
      const forgiven = await forgiveUpstreamFailure(ip, now);
      await giveBackPlaces(places, forgiven ? [...perTry, ...perAccount] : perAccount, now);
      answerUnavailable(res, "Clerk could not create the user", error);
    }
    return;
  }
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
    const forgiven = await forgiveUpstreamFailure(ip, now);
    await giveBackPlaces(places, forgiven ? [...perTry, ...perAccount] : perAccount, now);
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
