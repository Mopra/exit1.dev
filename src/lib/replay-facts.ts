// R2: what we know of an outage, put into its replay. Takes the timeline of the
// times alone and adds the middle steps and the second region. Without facts it
// gives the same timeline back.

import type { AccountReport, OutageFacts } from "../api/account-report";
import type { Website } from "../types";
import type { Outage } from "./reports/model-types";
import type { ReplayLane, ReplayStep, ReplayTimeline, Segment } from "./replay-timeline.ts";
import { alertSentence, causeTitle, cityOf, ourCause, peerOf, peerSentence, sawSentence } from "./reports/cause-words.ts";
import { MINUTE } from "./reports/spans.ts";

/** "Bad gateway (502)". Null when we do not know, and the page then says what it says without facts. */
export const outageCause = ({ facts }: Pick<Outage, "facts">): string | null => (facts ? causeTitle(facts.cause, facts.statusCode) : null);

const join = (...parts: (string | null | false)[]): string => parts.filter(Boolean).join(" ");

export function withFacts(timeline: ReplayTimeline, outage: Outage, report: AccountReport, check: Website | undefined): ReplayTimeline {
  if (!outage.facts) return timeline;
  const facts = { ...outage.facts, peer: peerOf(outage.facts) };
  if (ourCause(facts)) return { ...timeline, steps: ourSteps(timeline, facts), lanes: [...timeline.lanes, ...peerLane(timeline, facts, outage, report)] };
  const heartbeat = facts.cause === "heartbeat";
  const lead = timeline.before ? firstFailureMs(facts, outage, report, check) : null;
  const wider = lead === null ? timeline : widen(timeline, lead, outage, report);
  const lanes = wider.lanes.map((lane, i) => (i === 0 && !heartbeat ? { ...lane, label: cityOf(facts.region) ?? lane.label } : lane));
  return { ...wider, steps: stepsOf(wider, facts, outage, lead, report), lanes: [...lanes, ...peerLane(wider, facts, outage, report)] };
}

/** The failure was on our side. So nothing here says that the monitor went down, only that it counts. */
function ourSteps(timeline: ReplayTimeline, facts: OutageFacts): ReplayStep[] {
  const [start, ...rest] = timeline.steps;
  const text = join(sawSentence(facts), start.title === "Already down" && "It began before our data does.", peerSentence(facts), alertSentence(facts));
  return [
    { ...start, title: causeTitle(facts.cause, null)!, text, tone: "none" },
    ...rest.map((step) => (step.title === "Still down" ? { ...step, title: "Still counted as down", text: "This is as far as the count goes here.", tone: "none" as const } : step)),
  ];
}

const MIN_LEAD_MS = 5 * MINUTE;

/**
 * A failure that was not confirmed yet, before the outage counted. Null when the
 * outage began with its first failure, and when the failure is too old to belong
 * to it: good checks are stored about once an hour, so two failures with good
 * checks in between can look like one run.
 */
function firstFailureMs(facts: OutageFacts, outage: Outage, report: AccountReport, check: Website | undefined): number | null {
  const ms = facts.firstFailure === null ? null : report.historyStartMs + facts.firstFailure;
  const oldest = Math.max(report.historyStartMs, outage.startMs - Math.max(MIN_LEAD_MS, 2 * (check?.checkFrequency ?? 0) * MINUTE));
  return ms !== null && ms < outage.startMs && ms >= oldest ? ms : null;
}

/** When the second region answered. Never before the failure it was asked about. */
const peerMs = (peer: NonNullable<OutageFacts["peer"]>, outage: Outage, report: AccountReport): number =>
  peer.at === null ? outage.startMs : Math.min(outage.endMs, Math.max(outage.startMs, report.historyStartMs + peer.at));

function stepsOf(timeline: ReplayTimeline, facts: OutageFacts, outage: Outage, lead: number | null, report: AccountReport): ReplayStep[] {
  const [start, ...rest] = timeline.steps;
  const saw = sawSentence(facts);
  const { peer } = facts;
  const confirmed = (base: string | null): Pick<ReplayStep, "title" | "text" | "tone"> => ({
    tone: "bad",
    title: facts.alertSent ? "Confirmed, alert sent" : "Confirmed",
    text: join(base, peerSentence(facts), !facts.alertSent && alertSentence(facts)),
  });

  // Its real start is unknown, or hidden by maintenance: say so, and add what we saw.
  if (!timeline.before) return [{ ...start, text: join(start.text, saw, peerSentence(facts), alertSentence(facts)) }, ...rest];
  if (lead !== null) {
    const first: ReplayStep = { key: "first", atMs: lead, tone: "bad", title: "First failure", text: "A check failed. It counts as down once that is confirmed." };
    return [first, peer?.agreed ? { ...start, ...confirmed(saw) } : { ...start, text: join(saw ?? start.text, peerSentence(facts), alertSentence(facts)) }, ...rest];
  }
  if (!peer?.agreed) return [{ ...start, text: join(saw ?? start.text, peerSentence(facts), alertSentence(facts)) }, ...rest];
  // There was an earlier one, too old to trust. So this is not the first.
  if (facts.firstFailure !== null && report.historyStartMs + facts.firstFailure < outage.startMs) return [{ ...start, ...confirmed(saw ?? start.text) }, ...rest];
  return [
    { ...start, title: "First failure", text: saw ?? start.text },
    { key: "confirmed", atMs: peerMs(peer, outage, report), ...confirmed(null) },
    ...rest,
  ];
}

/** The second region: one question, one answer. */
function peerLane(timeline: ReplayTimeline, facts: OutageFacts, outage: Outage, report: AccountReport): ReplayLane[] {
  const { peer } = facts;
  if (!peer) return [];
  return [{
    key: "peer", label: cityOf(peer.region) ?? "Second region", detail: "Asked to confirm",
    segments: [{ kind: "none", fromMs: timeline.fromMs, toMs: timeline.toMs }],
    mark: { atMs: peerMs(peer, outage, report), ...(peer.agreed ? { label: "Failed too", tone: "bad" } : { label: "Good answer", tone: "ok" }) },
  }];
}

/** Makes room for the first failure. It was failing from somewhere before it, so all of that is the striped part. */
function widen(timeline: ReplayTimeline, lead: number, outage: Outage, report: AccountReport): ReplayTimeline {
  const ends = (report.checks[outage.checkId]?.spans ?? []).map((s) => s[2] + report.historyStartMs).filter((ms) => ms <= lead);
  const known = Math.max(report.historyStartMs, ...ends); // up from here on, as far as we know
  const [lane, ...others] = timeline.lanes;
  const gap = lane.segments.find((s) => s.kind === "gap" && s.toMs === outage.startMs);
  const gapFrom = Math.max(known, lead - (gap ? gap.toMs - gap.fromMs : 0));
  const fromMs = Math.min(timeline.fromMs, Math.max(known, gapFrom - (timeline.toMs - gapFrom) * 0.12));

  const segments: Segment[] = lane.segments.filter((s) => s.fromMs < gapFrom).map((s) => ({ ...s, toMs: Math.min(s.toMs, gapFrom) }));
  if (segments.length) segments[0].fromMs = fromMs;
  else if (fromMs < gapFrom) segments.push({ kind: "up", fromMs, toMs: gapFrom });
  segments.push({ kind: "gap", fromMs: gapFrom, toMs: outage.startMs }, ...lane.segments.filter((s) => s.fromMs >= outage.startMs));
  const hasGap = timeline.hasGap || outage.startMs - gapFrom > (timeline.toMs - fromMs) * 0.004;
  return { ...timeline, fromMs, hasGap, lanes: [{ ...lane, segments }, ...others] };
}
