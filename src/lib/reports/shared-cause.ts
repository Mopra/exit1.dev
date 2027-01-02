// R2: what monitors that went down together have in common. It points to where
// to look, and never says that this is the cause.

import type { CauseCode, OutageFacts } from "../../api/account-report";
import type { Website } from "../../types";
import { allOurs, cityOf, lowerFirst, ourCause, sameCause } from "./cause-words.ts";
import { formatNumber } from "./format.ts";
import type { OutageEvent } from "./model-types";

const NUMBERS = ["three", "four", "five", "six", "seven", "eight", "nine"];
const CDNS: [key: string, name: string][] = [["cloudflare", "Cloudflare"], ["cloudfront", "CloudFront"], ["fastly", "Fastly"], ["vercel", "Vercel"], ["fly", "Fly.io"]];
/** Networks whose addresses belong to the service in front, also when the answer did not say so (a timeout has no headers). */
const CDN_ORGS: [pattern: RegExp, name: string][] = [
  [/\bcloudflare/i, "Cloudflare"], [/\bcloudfront/i, "CloudFront"], [/\bfastly/i, "Fastly"], [/\bvercel/i, "Vercel"], [/\bakamai/i, "Akamai"], [/\bfly\.io/i, "Fly.io"],
  [/\b(imperva|incapsula)/i, "Imperva"], [/\bsucuri/i, "Sucuri"], [/\bbunny/i, "Bunny"],
];
/** These rent out servers and also run a service in front (CloudFront, Front Door), so their name does not tell which one an address is. */
const SERVER_OR_CDN = /\b(amazon|aws|google|microsoft)/i;

/** "Both", "All three", "All 12" */
const everyOne = (n: number): string => (n === 2 ? "Both" : `All ${NUMBERS[n - 3] ?? formatNumber(n)}`);

function hostOf(check: Website | undefined): string | null {
  if (!check?.url || check.type === "heartbeat" || check.type === "domain") return null;
  const address = check.url.includes("://") ? check.url : `any://${check.url}`;
  try {
    return new URL(address).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

function cdnOf(facts: OutageFacts): string | null {
  const said = facts.cdn?.trim().toLowerCase();
  if (said) return CDNS.find(([key]) => key === said)?.[1] ?? facts.cdn!.trim();
  return CDN_ORGS.find(([pattern]) => pattern.test(facts.org ?? ""))?.[1] ?? null;
}

const same = (values: readonly (string | null)[]): string | null =>
  values[0] && values.every((v) => v?.toLowerCase() === values[0]!.toLowerCase()) ? values[0] : null;

/** One full stop, also after "Inc." */
const stop = (sentence: string): string => sentence.replace(/\.\./g, ".");

/** No value appears with two of them. */
function allApart(lists: readonly (readonly string[])[]): boolean {
  const sets = lists.map((l) => [...new Set(l.map((v) => v.toLowerCase()))]).flat();
  return new Set(sets).size === sets.length;
}

/** Checks are spread out in time, so real outages seldom begin this close together. */
const SAME_MOMENT_MS = 10_000;
/** No answer at all. That can also be our own network. */
const UNANSWERED: ReadonlySet<CauseCode> = new Set<CauseCode>(["timeout", "refused", "reset", "dns", "ping", "unreachable", "other"]);

/** All failed at once without an answer, and only one of our regions saw it. */
function oneSidedSentence({ outages }: OutageEvent, every: string): string | null {
  const starts = outages.map((o) => o.startMs);
  if (Math.max(...starts) - Math.min(...starts) > SAME_MOMENT_MS) return null;
  const city = same(outages.map((o) => cityOf(o.facts?.region)));
  const unconfirmed = outages.every(({ facts: f }) => f && !f.peer && f.statusCode === null && UNANSWERED.has(f.cause));
  return city && unconfirmed ? `${every} failed at the same moment and we saw it from one place only, ${city}, so it may have been on our side.` : null;
}

/** How close together they went down. */
export const togetherSentence = ({ outages }: OutageEvent): string =>
  allOurs(outages) ? "Our checks of these failed within 5 minutes of each other." : "These went down within 5 minutes of each other.";

/**
 * What the shown monitors share, or null when we do not know
 * enough. Nothing when one failed on our side: the rest would be blamed for it.
 * Members outside the filter are left out, so it speaks only of those shown.
 */
export function sharedSentence(event: OutageEvent, checks: ReadonlyMap<string, Website>): string | null {
  const { outages } = event;
  if (outages.length < 2) return null;
  if (outages.some((o) => ourCause(o.facts))) return null;
  const every = everyOne(outages.length);
  const host = same(outages.map((o) => hostOf(checks.get(o.checkId))));
  const known = outages.flatMap((o) => (o.facts ? [o.facts] : []));
  // Without any R2 data nothing is said, not even what the addresses alone could tell.
  if (host && known.length) return `${every} watch the same host, ${host}.`;
  if (known.length < outages.length) return null;

  const cdns = known.map(cdnOf);
  const cdn = same(cdns);
  if (cdn) return `${every} go through ${cdn}.`;

  const ips = known.map((f) => f.ips);
  const org = same(known.map((f) => f.org?.trim() || null));
  const ip = ips[0].find((a) => ips.every((list) => list.includes(a)));
  // Strangers share the address of a service in front, so an address is only a lead when we know whose it is.
  const ownServer = known.every((f) => f.org?.trim() && !SERVER_OR_CDN.test(f.org)) && !cdns.some(Boolean);
  if (ip && ownServer) return stop(`${every} use the same server address, ${ip}${org ? ` at ${org}` : ""}. Look there first.`);
  const addressesKnown = ips.every((list) => list.length > 0);
  if (org) return stop(`${every} are at ${org}${addressesKnown && allApart(ips) ? ", on different addresses" : ""}.`);

  const orgsKnown = known.every((f) => f.org?.trim());
  const nothing = addressesKnown && orgsKnown && allApart(ips) && allApart(known.map((f) => [f.org!.trim()])) && allApart(cdns.map((c) => (c ? [c] : [])));
  return [nothing && "We see no server address or provider they share.", oneSidedSentence(event, every)].filter(Boolean).join(" ") || null;
}

/** "We saw the same on all three: no answer in time." Null when they differ or one is unknown. */
export function sameSightSentence(event: OutageEvent): string | null {
  if (event.outages.length < 2) return null;
  const ours = ourCause(event.outages[0].facts);
  if (ours && event.outages.every((o) => ourCause(o.facts) === ours)) {
    return ours === "our_error"
      ? "Something failed inside our monitoring. It does not tell if they were up."
      : "We do not check these addresses. They are not on the public internet, or they are our own servers.";
  }
  const title = sameCause(event.outages);
  return title && `We saw the same on ${everyOne(event.outages.length).toLowerCase()}: ${lowerFirst(title)}.`;
}
