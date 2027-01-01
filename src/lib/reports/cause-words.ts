// R2: what we saw when a monitor went down, in words. It says what our checks
// met, never why it happened. A code without words gives null, and the page
// then shows its R1 text.

import type { CauseCode, OutageFacts } from "../../api/account-report";
import { MOVABLE_REGIONS } from "../bulk-region.ts";
import type { Outage } from "./model-types";

interface Words {
  title: string;
  /** What we saw, in one sentence. `who` is a city, or null when we do not know which one looked. */
  saw: (who: string | null, title: string) => string;
}

const backWith = (who: string | null, title: string): string => `${who ?? "We"} got an error back: ${lowerFirst(title)}.`;
const got = (rest: string) => (who: string | null): string => `${who ?? "We"} ${rest}.`;
const connection = (rest: string) => (who: string | null): string => `${who ? `The connection from ${who}` : "Our connection"} ${rest}.`;

const WORDS: Record<Exclude<CauseCode, "other">, Words> = {
  timeout: { title: "No answer in time", saw: got("got no answer in time") },
  server_error: { title: "Server error", saw: backWith },
  gateway: { title: "Gateway error", saw: backWith },
  origin_unreachable: {
    title: "Own server not reached",
    saw: (who, title) => `${who ?? "We"} reached the service in front, but that could not reach the server behind it${title.match(/ \(\d+\)$/)?.[0] ?? ""}.`,
  },
  unreachable: { title: "No route to the host", saw: got("could not reach the host: the network had no route to it") },
  too_slow: { title: "Slower than your limit", saw: got("got a full answer, but slower than the limit set on this monitor") },
  refused: { title: "Connection refused", saw: connection("was refused") },
  reset: { title: "Connection dropped", saw: connection("was dropped before an answer came") },
  dns: { title: "Name lookup failed", saw: got("could not look up the address (DNS)") },
  cert_expired: { title: "Certificate expired", saw: got("got a certificate that had expired") },
  cert_invalid: { title: "Certificate not valid", saw: got("got a certificate it could not trust") },
  not_found: { title: "Page not found", saw: backWith },
  denied: { title: "Access denied", saw: backWith },
  rate_limited: { title: "Too many requests", saw: backWith },
  content: { title: "Content check failed", saw: got("got an answer, but not with the content this monitor looks for") },
  unexpected_status: { title: "Unexpected answer", saw: (who, title) => `${who ?? "We"} got an answer this monitor does not accept${title.match(/ \(\d+\)$/)?.[0] ?? ""}.` },
  ping: { title: "No reply to ping", saw: got("got no reply to a ping") },
  heartbeat: { title: "No signal received", saw: () => "No signal came in on time." },
};

/** Better names for a code that covers several. */
const BY_STATUS: Record<number, string> = { 502: "Bad gateway", 503: "Service unavailable", 504: "Gateway timeout" };
/** Only these come with an answer, so only these have a status to show. */
const WITH_STATUS: ReadonlySet<CauseCode> = new Set<CauseCode>(["server_error", "gateway", "origin_unreachable", "not_found", "denied", "rate_limited", "unexpected_status"]);

export const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** "Frankfurt". Null for a region we have no name for. */
export const cityOf = (region: string | null | undefined): string | null => MOVABLE_REGIONS.find((r) => r.value === region)?.city ?? null;

const wordsOf = (code: CauseCode): Words | null => (code === "other" ? null : (WORDS as Partial<Record<CauseCode, Words>>)[code] ?? null);

/** "Bad gateway (502)", or "Gateway error" without a status. */
export function causeTitle(code: CauseCode, status: number | null): string | null {
  const words = wordsOf(code);
  if (!words) return null;
  if (!WITH_STATUS.has(code) || status === null || status < 100 || status > 599) return words.title;
  return `${(code === "gateway" && BY_STATUS[status]) || words.title} (${status})`;
}

/** "Frankfurt got no answer in time." */
export function sawSentence(facts: OutageFacts): string | null {
  const title = causeTitle(facts.cause, facts.statusCode);
  return title && wordsOf(facts.cause)!.saw(cityOf(facts.region), title);
}

/** What the second region said. Null when it was not asked. */
export function peerSentence(facts: OutageFacts): string | null {
  if (!facts.peer) return null;
  const who = cityOf(facts.peer.region) ?? "Our second region";
  return facts.peer.agreed ? `${who} tried too and saw it down.` : `${who} got a good answer when we asked.`;
}

/** Null when we do not know. A retry can have delivered it later, so "no" is only about that moment. */
export function alertSentence(facts: OutageFacts): string | null {
  if (facts.alertSent === null) return null;
  return facts.alertSent ? "An alert was sent." : "No alert was delivered when it was confirmed.";
}

interface Common { title: string; all: boolean }

/** What all of these outages had in common, or more than half. An outage we know nothing about counts against it. */
function commonOf(outages: readonly Outage[]): Common | null {
  const byCode = new Map<CauseCode, OutageFacts[]>();
  for (const { facts } of outages) {
    if (facts && wordsOf(facts.cause)) byCode.set(facts.cause, [...(byCode.get(facts.cause) ?? []), facts]);
  }
  const most = [...byCode.values()].find((list) => list.length * 2 > outages.length);
  if (!most) return null;
  const oneStatus = most.every((f) => f.statusCode === most[0].statusCode);
  return { title: causeTitle(most[0].cause, oneStatus ? most[0].statusCode : null)!, all: most.length === outages.length };
}

/** "Server error (500)", or "Mostly server error (500)". Undefined when nothing stands out. */
export function commonCause(outages: readonly Outage[]): string | undefined {
  const common = commonOf(outages);
  return common ? (common.all ? common.title : `Mostly ${lowerFirst(common.title)}`) : undefined;
}

/** Only when every one of them looked the same. */
export function sameCause(outages: readonly Outage[]): string | null {
  const common = commonOf(outages);
  return common?.all ? common.title : null;
}
