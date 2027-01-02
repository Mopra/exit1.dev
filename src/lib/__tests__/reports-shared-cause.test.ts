import test from "node:test";
import assert from "node:assert/strict";
import type { OutageFacts } from "../../api/account-report";
import type { Website } from "../../types";
import type { OutageEvent } from "../reports/model-types";
import { reportFixtures } from "../reports/__fixtures__/reports.ts";
import { sameSightSentence, sharedSentence, togetherSentence } from "../reports/shared-cause.ts";
import { makeCheck } from "./reports-kit.ts";

type Member = Partial<OutageFacts> | null;
/** Monitors a, b, c ... that went down together. Null: no facts for it. */
function joint(members: Member[], more: Partial<Website>[] = [], hidden = 0): [OutageEvent, Map<string, Website>] {
  const ids = members.map((_, i) => `m${i}`);
  const outages = members.map((m, i) => ({
    id: `${ids[i]}:1`, checkId: ids[i], startMs: 1, endMs: 2, ongoing: false,
    ...(m ? { facts: { start: 1, firstFailure: null, cause: "timeout" as const, statusCode: null, region: null, peer: null, alertSent: null, ips: [], org: null, cdn: null, ...m } } : {}),
  }));
  return [{ id: outages[0].id, startMs: 1, outages, hidden, longestMs: 1 }, new Map(ids.map((id, i) => [id, makeCheck(id, more[i])]))];
}
const say = (...a: Parameters<typeof joint>): string | null => sharedSentence(...joint(...a));
const at = (ip: string, org: string | null = "Example Hosting", cdn: string | null = null): Member => ({ ips: [ip], org, cdn });

test("one server address", () => {
  assert.equal(say([at("1.1.1.1"), at("1.1.1.1"), at("1.1.1.1")]), "All three use the same server address, 1.1.1.1 at Example Hosting. Look there first.");
  assert.equal(say([at("1.1.1.1", "A"), at("1.1.1.1", "B")]), "Both use the same server address, 1.1.1.1. Look there first.", "never a name that is not true for all");
  assert.equal(say([{ ips: ["2.2.2.2", "1.1.1.1"], org: "A" }, { ips: ["1.1.1.1", "3.3.3.3"], org: "A" }]), "Both use the same server address, 1.1.1.1 at A. Look there first.");
});

test("an address of a service in front is not a server to look at", () => {
  assert.equal(say([at("1.1.1.1", null, "cloudflare"), at("1.1.1.1", null, "cloudflare")]), "Both go through Cloudflare.");
  assert.equal(say([at("1.1.1.1", "Cloudflare, Inc."), at("1.1.1.1", "Cloudflare, Inc.", "cloudflare")]), "Both go through Cloudflare.", "a timeout has no headers that say so");
  assert.equal(say([at("1.1.1.1", null, "cloudflare"), at("1.1.1.1", null)]), null);
});

test("a shared address is no lead when we do not know whose it is", () => {
  assert.equal(say([at("104.16.1.1", null), at("104.16.1.1", null)]), null, "a timeout at a CDN, and the owner was not found");
  assert.equal(say([at("104.16.1.1", " "), at("104.16.1.1", " ")]), null);
  assert.equal(say([at("1.1.1.1"), at("1.1.1.1"), at("1.1.1.1", null)]), null, "one unknown is enough");
  assert.equal(say([at("1.1.1.1"), at("1.1.1.1", "Cloudflare, Inc.")]), null, "one of them is a CDN");
  assert.equal(say([at("1.1.1.1", "Amazon.com, Inc."), at("1.1.1.1", "Amazon.com, Inc.")]), "Both are at Amazon.com, Inc.", "a server or CloudFront, we cannot tell");
});

test("one provider", () => {
  assert.equal(say([at("1.1.1.1"), at("2.2.2.2"), at("3.3.3.3")]), "All three are at Example Hosting, on different addresses.");
  assert.equal(say([at("1.1.1.1"), at("1.1.1.1"), at("3.3.3.3")]), "All three are at Example Hosting.", "two of them do share an address");
  assert.equal(say([{ org: "X" }, { org: "x " }]), "Both are at X.");
});

test("one host", () => {
  const url = (u: string, type: Website["type"] = "website"): Partial<Website> => ({ url: u, type });
  assert.equal(say([at("1.1.1.1"), at("1.1.1.1")], [url("https://a.example/x"), url("a.example:993", "tcp")]), "Both watch the same host, a.example.");
  assert.equal(say([null, null], [url("https://a.example"), url("https://a.example/2")]), null, "no R2 data, so the text of R1");
});

test("that they share nothing is only said when everything is known and nothing is shared", () => {
  const nothing = "We see no server address or provider they share.";
  assert.equal(say([at("1.1.1.1", "A"), at("2.2.2.2", "B")]), nothing);
  assert.equal(say([at("1.1.1.1", "A"), at("2.2.2.2", null)]), null);
  assert.equal(say([at("1.1.1.1", "A"), { org: "B" }]), null);
  assert.equal(say([at("1.1.1.1", "A"), null]), null);
  assert.equal(say([at("1.1.1.1", "A"), at("2.2.2.2", "A"), at("3.3.3.3", "B")]), null, "two of the three share a provider");
  assert.equal(say([at("1.1.1.1", "A")], [], 2), null, "the others are outside the filter");
});

test("the same sight", () => {
  assert.equal(sameSightSentence(joint([{}, {}, {}])[0]), "We saw the same on all three: no answer in time.");
  assert.equal(sameSightSentence(joint([{}, {}])[0]), "We saw the same on both: no answer in time.");
  assert.equal(sameSightSentence(joint([{}, null])[0]), null);
  assert.equal(sameSightSentence(joint([{}, { cause: "dns" }])[0]), null);
  assert.equal(sameSightSentence(joint(Array.from({ length: 12 }, () => ({})))[0]), "We saw the same on all 12: no answer in time.");
});

test("the joint outages of the fixtures", () => {
  const lines = [reportFixtures.sixR2, reportFixtures.fiftyR2, reportFixtures.oddR2].flatMap((f) => {
    const checks = new Map(f.checks.map((c) => [c.id, c]));
    return f.model.events.filter((e) => e.outages.length > 1).map((e) => sharedSentence(e, checks));
  });
  assert.deepEqual(lines, [
    "All three use the same server address, 203.0.113.24 at Example Hosting. Look there first.",
    "All three use the same server address, 198.51.100.17 at Example Hosting. Look there first.",
    "Both are at Sample Cloud, on different addresses.",
    "Both use the same server address, 203.0.113.61 at Example Hosting. Look there first.",
  ]);
});

test("at the same moment, seen from one place, without an answer: it may have been on our side", () => {
  const seen = (more: Partial<OutageFacts> = {}): Member => ({ region: "vps-eu-1", ...more });
  const ours = "failed at the same moment and we saw it from one place only, Frankfurt, so it may have been on our side.";
  assert.equal(say([seen(), seen(), seen()]), `All three ${ours}`);
  assert.equal(say([seen({ ips: ["1.1.1.1"], org: "A" }), seen({ ips: ["2.2.2.2"], org: "B" })]), `We see no server address or provider they share. Both ${ours}`);
  assert.equal(say([seen(), seen({ region: "vps-us-1" })]), null, "seen from two places");
  assert.equal(say([seen(), seen({ region: null })]), null);
  assert.equal(say([seen(), seen({ peer: { region: "vps-us-1", agreed: true, at: null } })]), null, "the second region saw one of them too");
  assert.equal(say([seen(), seen({ cause: "server_error", statusCode: 500 })]), null, "a site that answered with an error was reached");
  const [event, checks] = joint([seen(), seen()]);
  event.outages[1].startMs += 11_000;
  assert.equal(sharedSentence(event, checks), null, "not the same moment");
});

test("failures on our side are not blamed on what the monitors share", () => {
  const ours = { ...at("1.1.1.1"), cause: "our_error" as const };
  assert.equal(say([ours, at("1.1.1.1")]), null);
  const [event] = joint([ours, ours]);
  assert.equal(togetherSentence(event), "Our checks of these failed within 5 minutes of each other.");
  assert.equal(sameSightSentence(event), "Something failed inside our monitoring. It does not tell if they were up.");
  assert.match(sameSightSentence(joint([{ cause: "target_not_allowed" }, { cause: "target_not_allowed" }])[0])!, /^We do not check these addresses\./);
  assert.equal(togetherSentence(joint([ours, {}])[0]), "These went down within 5 minutes of each other.");
});
