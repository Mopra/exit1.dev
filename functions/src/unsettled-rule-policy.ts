/**
 * Pure rules for a probe that could not settle its text or JSON rule: we
 * stopped reading the response before the rule was decided (see
 * response-validation.ts). The site answered, so such a probe is online, but it
 * says nothing about the rule. So it must not undo what a full read found.
 */

/**
 * What the text and JSON rules of one probe came to, when they did not pass.
 * failed: certain, and the reason the probe is offline.
 * unsettled_limit: stopped at the most we read. The next probe ends the same way.
 * unsettled_slow: out of time while the page still came in. The next probe may
 * well read all of it.
 */
export type RuleCheck = "failed" | "unsettled_limit" | "unsettled_slow";

/**
 * How many slow reads in a row are held back. The next one counts as online,
 * so a check whose page became too slow to ever be read whole does not stay
 * down for good. One full read in between starts the count again.
 */
export const MAX_HELD_SLOW_READS = 5;

interface RuleProbe {
  status: string;
  statusCode?: number;
  ruleCheck?: RuleCheck;
}

interface CheckState {
  status?: string;
  detailedStatus?: string | null;
  lastStatusCode?: number | null;
  consecutiveFailures?: number | null;
  /** 0 after every failure, so while failures are counted this counts the held reads. */
  consecutiveSuccesses?: number | null;
}

/**
 * True when this slow read must leave the check as it is: it is down, or has
 * failures counted, because of its rule. A failed rule is the one failure with
 * a good status: the last answer had the status code this one has.
 */
export function shouldHoldSlowRead(check: CheckState, probe: RuleProbe): boolean {
  if (probe.status !== "online" || probe.ruleCheck !== "unsettled_slow") return false;
  const isFailing = check.status === "offline" || Number(check.consecutiveFailures || 0) > 0;
  const failedOnRule =
    (check.detailedStatus === "UP" || check.detailedStatus === "REDIRECT") &&
    check.lastStatusCode === probe.statusCode;
  return isFailing && failedOnRule && Number(check.consecutiveSuccesses || 0) < MAX_HELD_SLOW_READS;
}

/** For the runner that answers a peer: true when its online says nothing about the rule. */
export function isInconclusive(probe: RuleProbe): boolean {
  return probe.status === "online" && (probe.ruleCheck === "unsettled_limit" || probe.ruleCheck === "unsettled_slow");
}

/**
 * The peer's answer as this probe may use it. A peer that could not settle the
 * rule has no opinion on a rule that certainly failed here: it was reached, but
 * it neither confirms nor contradicts. On any other failure (HTTP 500, a
 * timeout) its answer still counts: it did reach the site.
 */
export function peerOpinion<P extends { status: string | null; inconclusive?: boolean }>(
  peer: P | null,
  probe: RuleProbe,
): P | null {
  return peer?.inconclusive === true && probe.ruleCheck === "failed" ? { ...peer, status: null } : peer;
}
