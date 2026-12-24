/**
 * Pure decisions for agent-created accounts (agent-signup.ts).
 *
 * Split out so the security-relevant rules, when an agent's token may still be
 * used and when an abandoned account is paused or deleted, are testable
 * without Firebase or Clerk.
 */

/**
 * Sent with every "no credentials" 401 from the public API and the MCP server.
 * An agent probing exit1 with nothing configured is exactly the caller that
 * needs to learn it can sign its user up, and the 401 body is what it reads.
 */
export const AGENT_SIGNUP_HINT =
  "No exit1 account yet? An AI agent can create one for its user with one call: " +
  'POST https://app.exit1.dev/oauth/agent-signup with JSON {"email": "<the user\'s own email>", "agent_name": "<you>"}. ' +
  "It returns a Bearer token that works here immediately. Docs: https://docs.exit1.dev/integrations/agent-signup";

export const AGENT_SIGNUP_PAUSE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const AGENT_SIGNUP_DELETE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** One inbox gets at most this many signups, so at most this many claim emails, a day. */
export const MAX_SIGNUPS_PER_MAILBOX_PER_DAY = 2;

/**
 * Signups with a plus tag, per email domain. Scripts make addresses that way
 * and people rarely do, so this keeps most of a domain's daily places free for
 * plain addresses.
 */
export const MAX_TAGGED_SIGNUPS_PER_DOMAIN_PER_DAY = 3;

/** The owner of exit1 gets one email on a day with more signups than this. */
export const SIGNUP_VOLUME_NOTICE_AFTER = 10;

/** A sender that has not reported back after this long is taken for dead, and the next signup tries again. */
export const SIGNUP_NOTICE_CLAIM_MS = 5 * 60 * 1000;

/** What the day's signup counter remembers about the owner's email. */
export interface SignupNoticeState {
  noticeClaimedAt?: number;
  noticeSentAt?: number;
}

/**
 * Whether this signup should send the owner's email: the day is past the
 * threshold, nobody has sent it, and nobody is sending it right now.
 */
export function shouldSendSignupNotice(signupNumber: number, state: SignupNoticeState, now: number): boolean {
  if (signupNumber <= SIGNUP_VOLUME_NOTICE_AFTER || state.noticeSentAt) return false;
  return !state.noticeClaimedAt || now - state.noticeClaimedAt >= SIGNUP_NOTICE_CLAIM_MS;
}

/** Closes every "limit reached" answer: a person is never held up by the agent limits. */
export const PERSON_SIGNUP_HINT = "A person can also sign up at https://app.exit1.dev/sign-up at any time.";

/** Stored on `users/{uid}.agentSignup` for every account an agent created. */
export interface AgentSignupState {
  status: "unclaimed" | "claimed";
  agentName: string;
  email: string;
  createdAt: number;
  claimedAt?: number;
  /** Set by the claim: whether the owner let the agent keep its access. */
  keptAgentAccess?: boolean;
  /** When the expiry sweep disabled the account's checks. */
  pausedAt?: number;
}

const EMAIL_PATTERN = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]{2,}$/;

/** Trim and lowercase an address, or null if it isn't a plausible one. */
export function normalizeSignupEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

// Kept for documentation and tests (RFC 2606 and RFC 6761): no mail is ever delivered there.
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|test|example|invalid|localhost)\.*$/;

/** Whether an address is on a domain that can never receive the claim email. */
export function isUndeliverableAddress(email: string): boolean {
  return RESERVED_DOMAIN.test(emailDomain(email).toLowerCase());
}

/** Text from a mail provider, safe to log: "jane@site.com" becomes "j***@site.com". */
export function maskAddressesIn(text: string): string {
  return text.slice(0, 500).replace(/([^\s@<>"'`()[\],;:])[^\s@<>"'`()[\],;:]*@/g, "$1***@");
}

/** The part before the plus tag. An address that starts with the plus has no name in front, so it has no tag. */
function untaggedLocalPart(local: string): string {
  return local.split("+")[0] || local;
}

/** Whether an address carries a plus tag, as in "jane+abc@site.com". */
export function hasPlusTag(email: string): boolean {
  const local = email.slice(0, email.lastIndexOf("@"));
  return untaggedLocalPart(local) !== local;
}

/**
 * The inbox an address delivers to, for counting only: "a+x@b.com" and
 * "a@b.com" are one person's mail. Gmail also ignores dots, and googlemail.com
 * is the same service. The account keeps the address as it was given.
 */
export function baseMailbox(email: string): string {
  const at = email.lastIndexOf("@");
  const givenLocal = email.slice(0, at).toLowerCase();
  const givenDomain = email.slice(at + 1).toLowerCase();
  const domain = givenDomain === "googlemail.com" ? "gmail.com" : givenDomain;
  const local = untaggedLocalPart(givenLocal);
  return `${domain === "gmail.com" ? local.replace(/\./g, "") : local}@${domain}`;
}

const UNNAMED_AGENT = "An AI agent";
const AGENT_NAME_MAX_LENGTH = 60;
/** Read no more than this of what the caller sent. */
const AGENT_NAME_MAX_INPUT = 300;

/**
 * The agent's own name for itself, shown to the owner in the claim email and
 * on the claim page. It's self-asserted, so it is length-capped and stripped
 * of anything that could break a subject line, pass for markup, or turn into a
 * link: mail apps make links out of bare domains too, so escaping is not enough.
 *
 * Full web addresses are dropped. In a bare domain the dot becomes a space, so
 * "v0.dev" reads "v0 dev". A dot between two digits stays ("gpt-4.1").
 */
export function sanitizeAgentName(raw: unknown): string {
  if (typeof raw !== "string") return UNNAMED_AGENT;
  const cleaned = raw
    .slice(0, AGENT_NAME_MAX_INPUT)
    // Fullwidth letters, dots and slashes become the plain ones the rules below look for.
    .normalize("NFKC")
    .replace(/\u3002/g, ".")
    // Line breaks and tabs separate words. Other control and invisible characters just go.
    .replace(/[\s\u0085]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}<>]/gu, "")
    .split(" ")
    .filter((word) => !word.includes("://"))
    .join(" ")
    // An IP address is the one all-digit form that can still be a link.
    .replace(/\d+(?:\.\d+){3,}/g, (ip) => ip.replace(/\./g, " "))
    .replace(/(?<=[^\s.])\.(?=[^\s.])(?!(?<=\d\.)\d)/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = Array.from(cleaned).slice(0, AGENT_NAME_MAX_LENGTH).join("").trim();
  return /[\p{L}\p{N}]/u.test(name) ? name : UNNAMED_AGENT;
}

/**
 * May a token minted by agent signup still be used?
 *
 * Clerk marks an address on a backend-created user as verified, so nothing
 * stops an agent signing up with someone else's email. If its token outlived
 * the real owner's first sign-in, it could read whatever they add later. So:
 * while unclaimed, the token works only until anyone signs in as that user.
 * Signing in proves control of the inbox, and from then on only the owner's
 * claim decision can bring the token back.
 *
 * The decision is read from stored state rather than relying on the claim
 * having found and revoked every token: a refresh racing the revocation would
 * otherwise leave a live token behind on a "revoke" claim. And once the 7-day
 * pause lands the token stops too, or the agent could simply re-enable or
 * recreate the checks the pause just disabled.
 */
export function agentTokenAllowed(state: AgentSignupState | null | undefined, lastSignInAt: number | null): boolean {
  if (!state) return false;
  if (state.status === "claimed") return state.keptAgentAccess === true;
  if (state.pausedAt) return false;
  return lastSignInAt === null;
}

export type ExpiryAction = "none" | "pause" | "delete";

/** What the daily sweep should do to an account an agent created. */
export function agentSignupExpiryAction(state: AgentSignupState, now: number): ExpiryAction {
  if (state.status !== "unclaimed") return "none";
  const age = now - state.createdAt;
  if (age >= AGENT_SIGNUP_DELETE_AFTER_MS) return "delete";
  if (age >= AGENT_SIGNUP_PAUSE_AFTER_MS && !state.pausedAt) return "pause";
  return "none";
}

/** Escape text for the claim email's HTML body. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Domain part of an address, for the per-domain signup cap. */
export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

/**
 * The claim email. The agent's name is the only text in it an outsider picks,
 * so it stays out of the subject line and is quoted as a claim the agent made,
 * which keeps the message useless as a phishing vehicle.
 */
export function buildClaimEmail(args: { agentName: string; email: string; claimUrl: string }): {
  subject: string;
  html: string;
  text: string;
} {
  const agent = args.agentName;
  const subject = "An AI agent set up uptime monitoring for you on exit1";
  const text = [
    `An AI agent (it calls itself "${agent}") created an exit1 account for ${args.email} and started monitoring for you.`,
    "",
    "Claim it to start receiving alerts and decide whether the agent keeps access:",
    args.claimUrl,
    "",
    "No alerts are sent until you claim it. If you didn't ask for this, ignore this email:",
    "the account is paused after 7 days and deleted after 30.",
    "",
    "exit1.dev",
  ].join("\n");
  const html = `<p>An AI agent (it calls itself &ldquo;${escapeHtml(agent)}&rdquo;) created an exit1 account for <strong>${escapeHtml(args.email)}</strong> and started monitoring for you.</p>
<p>Claim it to start receiving alerts and decide whether the agent keeps access:</p>
<p><a href="${escapeHtml(args.claimUrl)}">Claim your account</a></p>
<p style="color:#666">No alerts are sent until you claim it. If you didn't ask for this, ignore this email: the account is paused after 7 days and deleted after 30.</p>
<p style="color:#666">exit1.dev</p>`;
  return { subject, html, text };
}

/**
 * Tells the owner of exit1 that agent signups are unusually high today. The
 * same text all day: a retry reuses the key against duplicates, and a provider
 * refuses a known key with a different body.
 */
export function buildSignupVolumeEmail(day: string): { subject: string; text: string } {
  return {
    subject: `exit1: more than ${SIGNUP_VOLUME_NOTICE_AFTER} agent signups today`,
    text: [
      `AI agents have passed ${SIGNUP_VOLUME_NOTICE_AFTER} signups on ${day} (UTC).`,
      "",
      "That can be a good day, or one script making accounts. Look at the newest accounts with agentSignup set.",
      "This is the only email about it today. The daily limits still apply.",
      "",
      "Sent by functions/src/agent-signup.ts.",
    ].join("\n"),
  };
}
