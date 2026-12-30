/**
 * Pure rules for the agent signup rate limit (POST /oauth/agent-signup).
 *
 * Given who is signing up, the clock and the stored counts, this decides
 * whether the signup goes on, and what a refused agent is told. It reads no
 * store and sends nothing: agent-signup.ts fetches the counts through
 * system-counters-repo.ts and stores what this module counted.
 *
 * Two groups of counters:
 *
 *   per try (counted for every try that gets an answer about the address):
 *     tagged        plus-tagged addresses per email domain per day
 *     network_hour  tries per network per hour
 *     network_day   tries per network per day
 *     lookups       tries for everyone per day
 *   per account (counted only when an account is made):
 *     mailbox       accounts per inbox per day
 *     domain        accounts per email domain per day
 *     repeat_hour   accounts per hour on domains that already had one today
 *     repeat_day    the same per day
 *     global_hour   accounts for everyone per hour
 *     global_day    accounts for everyone per day
 *
 * The handler looks at all of them before it asks Clerk about the address, and
 * counts in one transaction after. A refusal by these limits counts nothing,
 * so a try that a ceiling turns away does not spend the caller's own network
 * tries. A try that Clerk turns away is still a try: its per account places
 * go back, its per try counts stay. When Clerk itself fails, the caller's
 * network and tag tries go back too.
 *
 * Why these numbers. From 2026-10-12, when the route opened, to 2026-12-30 it
 * made 62 accounts. 55 of them came from one script in five days (the first
 * night in batches, 11 in 54 seconds), through rotating proxies, on 36 inboxes
 * at one free mail provider, most with a random plus tag. It was refused 164
 * times and kept coming back for three days. The other 7 are normal use: a few
 * a month, one address each, mostly on company domains.
 *
 * What refused it then was a limit per address, per inbox and per tagged
 * domain. Each of those has a key the caller picks, so the script changed the
 * key: a new proxy, the next inbox, no tag. And each one opened again at
 * midnight. Nothing counted the route as a whole below 100 a day. So:
 *
 *   - The global ceilings are the layer that holds whatever the caller
 *     changes: 5 an hour, 12 a day. A normal month fits in one day of that.
 *   - One email domain gets 5 accounts a day (it was 20). The domain is the
 *     registrable one from the Public Suffix List, so "a@x.site.com" and
 *     "b@y.site.com" are one domain and a wildcard mail record buys nothing.
 *     That is also the cap on a free mail provider, with no list to keep.
 *     Tags (3 a day per domain) and inboxes (2 a day, tags and Gmail dots
 *     collapsed) are as they were.
 *   - One network gets 3 tries an hour and 5 a day, so a single caller cannot
 *     use up the ceilings alone. Against rotating proxies this does nothing,
 *     and the caller's address is only as good as the proxy chain in front of
 *     the route (getClientIp in rate-limit.ts), so nothing else leans on it.
 *
 * The reserve for new domains. A ceiling for everyone is also a way to shut
 * everyone out: whoever makes 12 accounts in a day closes agent signup until
 * midnight. The script we saw farmed a few mail providers, and real signups
 * come one address at a time on a domain nobody else used that day. So an
 * account on a domain that already got one today is a "repeat", and repeats
 * may take at most 3 of the 5 places an hour and 8 of the 12 a day. The other
 * 2 an hour and 4 a day can only go to the first account of a domain.
 *
 * How far that reaches, measured: a script on k mail providers gets the
 * smallest of 12, 5k and k + 8 accounts a day. That is 5, 10 and 11 for one,
 * two and three providers, so the last place stays free. With four providers
 * it takes all 12, and so does a script that brings a new registrable domain
 * every time. That is accepted: nothing keyed on what the caller picks stops
 * those, the hourly ceiling slows them and the owner gets a mail.
 *
 * The windows are fixed UTC hours and days, not sliding ones. That keeps one
 * small document per counter and makes Retry-After exact, and it leaves the
 * edges open: 10 accounts can be made within moments across an hour boundary
 * (5 at 22:59, 5 at 23:00), and across midnight 5 at 23:59, then 5, 5 and 2 in
 * the first hours of the new day. The worst a patient script gets is 12 a day,
 * 84 a week, where the one in December got 55 in five days.
 *
 * What no limit here stops: someone who makes a few accounts a day from new
 * networks on new domains. That is what normal use looks like too. The cost of
 * such accounts is bounded elsewhere (5 checks until claimed, no alerts, pause
 * after 7 days).
 *
 * The numbers live here and not in config.ts on purpose: config.ts is loaded
 * by every function and by the VPS runners, so a change there means deploying
 * all of them.
 */

import { createHash } from "crypto";
import { getDomain } from "tldts";
import {
  baseMailbox,
  emailDomain,
  hasPlusTag,
  MAX_SIGNUPS_PER_MAILBOX_PER_DAY,
  MAX_TAGGED_SIGNUPS_PER_DOMAIN_PER_DAY,
  SIGNUP_NOTICE_CLAIM_MS,
} from "./agent-signup-policy";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const AGENT_SIGNUP_LIMITS = {
  /** Scripts make addresses with plus tags and people rarely do. */
  taggedPerDomainPerDay: MAX_TAGGED_SIGNUPS_PER_DOMAIN_PER_DAY,
  /** One IPv4 /24 or IPv6 /64. Tries, not accounts: a refused or 409 try counts too. */
  networkPerHour: 3,
  networkPerDay: 5,
  /** Caps how often the route can be asked whether an address has an account. */
  lookupsPerDay: 1000,
  /** One inbox gets at most this many claim emails a day. */
  mailboxPerDay: MAX_SIGNUPS_PER_MAILBOX_PER_DAY,
  /** One company's inboxes can't be flooded with claim emails, and one free mail provider can't be farmed. */
  domainPerDay: 5,
  /** Of the global places, how many may go to a domain that already got an account today. */
  repeatPerHour: 3,
  repeatPerDay: 8,
  /**
   * How often in an hour one network gets its tries back when Clerk fails
   * under it. Past that, a failed try stays a try, so one network can't use up
   * the day's lookups through an outage.
   */
  upstreamFailuresPerHour: 5,
  /** The ceilings for the whole route, whatever the addresses. */
  globalPerHour: 5,
  globalPerDay: 12,
} as const;

export type SignupLimitLayer =
  | "tagged"
  | "network_hour"
  | "network_day"
  | "lookups"
  | "mailbox"
  | "domain"
  | "repeat_hour"
  | "repeat_day"
  | "global_hour"
  | "global_day";

/** One stored count a signup is held against. */
export interface SignupCounter {
  layer: SignupLimitLayer;
  /** Document id in `system_counters`. Carries its window, so a new window is a new document. */
  id: string;
  max: number;
  /** When the window ends and the count starts again (ms). */
  resetsAt: number;
  /** Set on a counter that only applies once this other counter has something in it. */
  onlyAfter?: string;
}

/** "2026-12-23" */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** "2026-12-23T22" */
export function utcHour(now: number): string {
  return new Date(now).toISOString().slice(0, 13);
}

const endOfHour = (now: number): number => (Math.floor(now / HOUR_MS) + 1) * HOUR_MS;
const endOfDay = (now: number): number => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

// ── Network grouping ──

function parseIpv4(text: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((part) => part <= 255) ? parts : null;
}

/** The eight groups of an IPv6 address, or null when the text is not one. */
function parseIpv6(text: string): number[] | null {
  let address = text;
  // "::ffff:192.0.2.7": the tail is an IPv4 address standing for two groups.
  const lastColon = address.lastIndexOf(":");
  if (address.includes(".")) {
    const v4 = parseIpv4(address.slice(lastColon + 1));
    if (!v4 || lastColon < 0) return null;
    const hex = (a: number, b: number) => ((a << 8) | b).toString(16);
    address = `${address.slice(0, lastColon + 1)}${hex(v4[0], v4[1])}:${hex(v4[2], v4[3])}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (half: string): string[] => (half === "" ? [] : half.split(":"));
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

/**
 * The network a caller is counted under: the /24 of an IPv4 address, the /64
 * of an IPv6 address. One customer line usually holds a whole /64, and a
 * script that changes its last number stays inside one /24. Text that is no
 * address is its own group, so callers without one share a single budget.
 */
export function signupNetwork(ip: string): string {
  let text = ip.trim().toLowerCase();
  // A proxy may leave the port on: "192.0.2.7:4711", "[2001:db8::1]:4711".
  text = text.replace(/^\[([^\]]*)\](?::\d+)?$/, "$1").replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, "$1").replace(/%.*$/, "");
  const v4 = parseIpv4(text);
  if (v4) return `${v4[0]}.${v4[1]}.${v4[2]}.0/24`;
  const v6 = parseIpv6(text);
  if (!v6) return text || "unknown";
  // IPv4 written as IPv6 ("::ffff:192.0.2.7") is still that IPv4 address.
  if (v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff) {
    return `${v6[6] >> 8}.${v6[6] & 0xff}.${v6[7] >> 8}.0/24`;
  }
  return `${v6.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

// ── Counters ──

/** Doc-id-safe stand-in for something we count by but don't want to store. */
function hashed(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/**
 * An email domain as part of a document id: hashed, like the inbox and the
 * network, so no domain sits in clear in the store. A one person domain would
 * name that person. The hash is a plain SHA-256 prefix, not a keyed one: a key
 * would be one more secret bound to nine functions, and what it would protect
 * (a domain can be guessed and tried) lives for three days.
 */
function domainIdPart(domain: string): string {
  return hashed(domain);
}

/**
 * The address without a dot after its domain. "jane@site.com." is the same
 * inbox as "jane@site.com" in DNS, so it must not count as another one. The
 * handler uses the result for the account too.
 */
export function withoutTrailingDot(email: string): string {
  return email.replace(/\.+$/, "");
}

/** The inbox as counted: no trailing dot, no tag, no Gmail dots, googlemail.com read as gmail.com. */
export function countedMailbox(email: string): string {
  return baseMailbox(withoutTrailingDot(email.trim().toLowerCase()));
}

/**
 * The email domain as counted: the registrable domain from the Public Suffix
 * List (tldts, as extractDomain in rdap-client.ts does, which can't be
 * imported here because it loads Firestore). "a@mail.site.co.uk" counts under
 * "site.co.uk". A host the list knows nothing about counts as itself.
 */
export function countedDomain(email: string): string {
  const host = emailDomain(countedMailbox(email));
  return getDomain(host) ?? host;
}

const counterId = (key: string, window: string): string => `agent_signup_${key}_${window}`;

/** The day's count of accounts made. It also holds what the owner has been told that day. */
export function signupsDayCounterId(now: number): string {
  return counterId("signups", utcDay(now));
}

/** The day's count of tries that got an answer about an address. */
function lookupsCounterId(now: number): string {
  return counterId("lookups", utcDay(now));
}

/** Where one network's Clerk failures of the hour are counted. */
export function upstreamFailureCounterId(ip: string, now: number): string {
  return counterId(`upfail_${hashed(signupNetwork(ip))}`, utcHour(now));
}

/** What every try is held against, whether the address turns out to be free or not. */
export function attemptCounters(who: { email: string; ip: string }, now: number): SignupCounter[] {
  const limits = AGENT_SIGNUP_LIMITS;
  const day = utcDay(now);
  const network = hashed(signupNetwork(who.ip));
  const counters: SignupCounter[] = [];
  if (hasPlusTag(who.email)) {
    counters.push({
      layer: "tagged",
      id: counterId(`tagged_${domainIdPart(countedDomain(who.email))}`, day),
      max: limits.taggedPerDomainPerDay,
      resetsAt: endOfDay(now),
    });
  }
  counters.push(
    { layer: "network_hour", id: counterId(`net_${network}`, utcHour(now)), max: limits.networkPerHour, resetsAt: endOfHour(now) },
    { layer: "network_day", id: counterId(`net_${network}`, day), max: limits.networkPerDay, resetsAt: endOfDay(now) },
    { layer: "lookups", id: lookupsCounterId(now), max: limits.lookupsPerDay, resetsAt: endOfDay(now) }
  );
  return counters;
}

/** What an account is held against once the address is known to be free. */
export function createCounters(who: { email: string }, now: number): SignupCounter[] {
  const limits = AGENT_SIGNUP_LIMITS;
  const day = utcDay(now);
  const domainId = counterId(`domain_${domainIdPart(countedDomain(who.email))}`, day);
  return [
    { layer: "mailbox", id: counterId(`mailbox_${hashed(countedMailbox(who.email))}`, day), max: limits.mailboxPerDay, resetsAt: endOfDay(now) },
    { layer: "domain", id: domainId, max: limits.domainPerDay, resetsAt: endOfDay(now) },
    { layer: "repeat_hour", id: counterId("repeats", utcHour(now)), max: limits.repeatPerHour, resetsAt: endOfHour(now), onlyAfter: domainId },
    { layer: "repeat_day", id: counterId("repeats", day), max: limits.repeatPerDay, resetsAt: endOfDay(now), onlyAfter: domainId },
    { layer: "global_hour", id: counterId("signups", utcHour(now)), max: limits.globalPerHour, resetsAt: endOfHour(now) },
    { layer: "global_day", id: signupsDayCounterId(now), max: limits.globalPerDay, resetsAt: endOfDay(now) },
  ];
}

// ── Decision ──

export interface SignupRefusal {
  allowed: false;
  layer: SignupLimitLayer;
  resetsAt: number;
  /** For the Retry-After header: whole seconds until the window ends, at least 1. */
  retryAfterSeconds: number;
  /** For `error_description`: what happened and what the agent can do instead. */
  message: string;
  /** Which counter was full (see counterBinding). Not set on an answer rebuilt from memory. */
  binding?: string;
}

export interface SignupGoAhead {
  allowed: true;
  /** The new count of every counter, by id, to be stored. */
  counts: Record<string, number>;
}

export type SignupLimitDecision = SignupGoAhead | SignupRefusal;

const REFUSAL_TEXT: Record<SignupLimitLayer, string> = {
  tagged:
    "Agent signups with a +tag in the address are at today's limit for this email domain. Use the address without the +tag.",
  network_hour: "Too many agent signups from this network in the last hour.",
  network_day: "Too many agent signups from this network today.",
  lookups: "Agent signups are at today's limit.",
  mailbox:
    `This mailbox already had ${MAX_SIGNUPS_PER_MAILBOX_PER_DAY} agent signups today, and an address with a +tag ` +
    "counts as the same mailbox. Use the account you already made.",
  domain: "Agent signups for this email domain are at today's limit.",
  repeat_hour:
    "Agent signups for email domains that already signed up today are at this hour's limit. An address on another domain is not held up.",
  repeat_day:
    "Agent signups for email domains that already signed up today are at today's limit. An address on another domain is not held up.",
  global_hour: "Agent signups are at this hour's limit for everyone.",
  global_day: "Agent signups are at today's limit for everyone.",
};

/**
 * Closes every refusal. A person is never held up by the agent limits, so the
 * agent is told the way that always works.
 */
export const SIGNUP_REFUSAL_WAY_OUT =
  "Or have the person sign up at https://app.exit1.dev/sign-up, which works at any time, and connect with OAuth: " +
  "add the MCP server https://app.exit1.dev/mcp/v1 to your client and sign in.";

function waitWords(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= 90) return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hours`;
}

export function retryAfterSeconds(resetsAt: number, now: number): number {
  return Math.max(1, Math.ceil((resetsAt - now) / 1000));
}

/**
 * What a counter is bound to, as one text: its id, and for a counter that only
 * applies after another one, that one's id too. Two tries share a binding only
 * when the same full counter holds them both. A tag, inbox or domain counter
 * has the hashed domain or inbox in its id. The repeat share has the route in
 * its id and the domain in the counter it comes after. The network counters
 * and the global ceilings are bound to nothing the caller can change by
 * picking another address.
 */
export function counterBinding(counter: SignupCounter): string {
  return `${counter.id}|${counter.onlyAfter ?? ""}`;
}

/** The refusal for a layer whose window ends at `resetsAt`. */
export function signupRefusal(layer: SignupLimitLayer, resetsAt: number, now: number): SignupRefusal {
  const seconds = retryAfterSeconds(resetsAt, now);
  return {
    allowed: false,
    layer,
    resetsAt,
    retryAfterSeconds: seconds,
    message: `${REFUSAL_TEXT[layer]} Try again in ${waitWords(seconds)}. ${SIGNUP_REFUSAL_WAY_OUT}`,
  };
}

/**
 * Hold one signup against its counters. When none is full, every counter that
 * applies goes up by one. When any is full, nothing is counted, and the answer
 * names the full one that opens last: that is how long this caller really has
 * to wait, so an agent that obeys Retry-After is not sent back into a no.
 */
export function decideSignupLimit(
  counters: readonly SignupCounter[],
  storedCount: (id: string) => number,
  now: number
): SignupLimitDecision {
  const stored = (id: string): number => Math.max(0, Math.floor(storedCount(id)) || 0);
  const counts: Record<string, number> = {};
  let full: SignupCounter | null = null;
  for (const counter of counters) {
    if (counter.onlyAfter !== undefined && stored(counter.onlyAfter) < 1) continue;
    const next = stored(counter.id) + 1;
    if (next <= counter.max) counts[counter.id] = next;
    else if (!full || counter.resetsAt > full.resetsAt) full = counter;
  }
  return full ? { ...signupRefusal(full.layer, full.resetsAt, now), binding: counterBinding(full) } : { allowed: true, counts };
}

/** The 429 body. The same shape as the route's other errors, plus the seconds for clients that never see headers. */
export function signupRefusalBody(refusal: { retryAfterSeconds: number; message: string }): {
  error: "temporarily_unavailable";
  error_description: string;
  retry_after: number;
} {
  return { error: "temporarily_unavailable", error_description: refusal.message, retry_after: refusal.retryAfterSeconds };
}

/**
 * Whether a refusal by this layer stays true until its window ends, whoever
 * asks. Only the day's lookups: nothing ever takes one off that count. Every
 * other count can go down (a counted account that is not made gives its
 * places back, a caller Clerk could not serve gets its tries back), or hangs
 * on something the caller can change (the tag, the inbox).
 */
export function refusalStaysTrue(layer: SignupLimitLayer): boolean {
  return layer === "lookups";
}

// ── Telling the owner that a ceiling tripped ──

/** What the day's signup counter remembers about the ceiling email. */
export interface CeilingNoticeState {
  ceilingNoticeClaimedAt?: number;
  ceilingNoticeSentAt?: number;
}

/**
 * Whether this refusal should send the owner's email: a ceiling of the whole
 * route (global, or its share for repeat domains) said no, nobody has sent the email today, and nobody is sending it right now.
 */
export function shouldSendCeilingNotice(layer: SignupLimitLayer, state: CeilingNoticeState, now: number): boolean {
  if (layer !== "global_hour" && layer !== "global_day" && layer !== "repeat_hour" && layer !== "repeat_day") return false;
  if (state.ceilingNoticeSentAt) return false;
  return !state.ceilingNoticeClaimedAt || now - state.ceilingNoticeClaimedAt >= SIGNUP_NOTICE_CLAIM_MS;
}

/**
 * Tells the owner of exit1 that the route refused signups for everyone. The
 * same text all day: a retry reuses the key against duplicates, and a provider
 * refuses a known key with a different body.
 */
export function buildSignupCeilingEmail(day: string): { subject: string; text: string } {
  const limits = AGENT_SIGNUP_LIMITS;
  return {
    subject: "exit1: agent signup hit its ceiling and is refusing signups",
    text: [
      `On ${day} (UTC) agent signup reached its ceiling for the whole route (${limits.globalPerHour} accounts an hour, ` +
        `${limits.globalPerDay} a day, of which ${limits.repeatPerHour} and ${limits.repeatPerDay} for email domains that already signed up that day) ` +
        "and refused at least one signup with a 429.",
      "",
      "Normal use is a few a month, so this is most likely one script making accounts. It can also be a very good day.",
      "Look at the newest accounts with agentSignup set. Refused agents are told to wait or to have the person sign up in the app.",
      "This is the only email about it today. The numbers are in functions/src/agent-signup-limit-policy.ts.",
      "",
      "Sent by functions/src/agent-signup.ts.",
    ].join("\n"),
  };
}
