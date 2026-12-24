import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_SIGNUP_DELETE_AFTER_MS,
  AGENT_SIGNUP_PAUSE_AFTER_MS,
  agentSignupExpiryAction,
  agentTokenAllowed,
  baseMailbox,
  buildClaimEmail,
  hasPlusTag,
  isUndeliverableAddress,
  maskAddressesIn,
  normalizeSignupEmail,
  sanitizeAgentName,
  shouldSendSignupNotice,
  SIGNUP_NOTICE_CLAIM_MS,
  type AgentSignupState,
} from "../agent-signup-policy";

const base: AgentSignupState = {
  status: "unclaimed",
  agentName: "Claude Code",
  email: "dev@example.com",
  createdAt: 1_000_000,
};

// ── Token gate: the pre-account-takeover defence ──

test("an unclaimed account's agent token works until anyone signs in", () => {
  assert.equal(agentTokenAllowed(base, null), true);
  // Someone proved they own the inbox and didn't approve the agent (yet).
  assert.equal(agentTokenAllowed(base, 1_234), false);
});

test("after a claim, the owner's decision governs the token, not the revocation sweep", () => {
  assert.equal(agentTokenAllowed({ ...base, status: "claimed", keptAgentAccess: true }, 1_234), true);
  // A token that slipped past revokeAgentTokens (a racing refresh) still dies.
  assert.equal(agentTokenAllowed({ ...base, status: "claimed", keptAgentAccess: false }, 1_234), false);
  assert.equal(agentTokenAllowed({ ...base, status: "claimed" }, 1_234), false);
});

test("the 7-day pause also stops the agent's token", () => {
  // Otherwise it could re-enable the paused checks or create new ones.
  assert.equal(agentTokenAllowed({ ...base, pausedAt: 5 }, null), false);
});

test("a token without signup state never works", () => {
  assert.equal(agentTokenAllowed(null, null), false);
  assert.equal(agentTokenAllowed(undefined, null), false);
});

// ── Expiry ──

test("unclaimed accounts are paused at 7 days and deleted at 30", () => {
  const t0 = base.createdAt;
  assert.equal(agentSignupExpiryAction(base, t0 + AGENT_SIGNUP_PAUSE_AFTER_MS - 1), "none");
  assert.equal(agentSignupExpiryAction(base, t0 + AGENT_SIGNUP_PAUSE_AFTER_MS), "pause");
  assert.equal(agentSignupExpiryAction({ ...base, pausedAt: t0 + 1 }, t0 + AGENT_SIGNUP_PAUSE_AFTER_MS + 1), "none");
  assert.equal(agentSignupExpiryAction({ ...base, pausedAt: t0 + 1 }, t0 + AGENT_SIGNUP_DELETE_AFTER_MS), "delete");
});

test("claimed accounts never expire", () => {
  assert.equal(agentSignupExpiryAction({ ...base, status: "claimed" }, base.createdAt + AGENT_SIGNUP_DELETE_AFTER_MS * 2), "none");
});

// ── Input hygiene ──

test("signup emails are normalised and validated", () => {
  assert.equal(normalizeSignupEmail("  Dev@Example.COM "), "dev@example.com");
  assert.equal(normalizeSignupEmail("not-an-email"), null);
  assert.equal(normalizeSignupEmail("a@b"), null);
  assert.equal(normalizeSignupEmail("Name <dev@example.com>"), null);
  assert.equal(normalizeSignupEmail(42), null);
  assert.equal(normalizeSignupEmail(`${"a".repeat(250)}@example.com`), null);
});

test("agent names are capped and stripped of markup and control characters", () => {
  assert.equal(sanitizeAgentName("  Claude   Code "), "Claude Code");
  assert.equal(sanitizeAgentName("<script>x</script>"), "scriptx/script");
  assert.equal(sanitizeAgentName("Line\r\nBreak: Subject"), "Line Break: Subject");
  assert.equal(sanitizeAgentName("x".repeat(200)).length, 60);
  assert.equal(sanitizeAgentName(""), "An AI agent");
  assert.equal(sanitizeAgentName(undefined), "An AI agent");
});

test("ordinary agent names stay readable", () => {
  for (const name of ["Claude Code", "Muse", "gpt-4.1", "Claude 3.5 Sonnet", "Bot (v1.2.3)", "Dr. Bot", "Søren's agent", "助手"]) {
    assert.equal(sanitizeAgentName(name), name);
  }
  assert.equal(sanitizeAgentName("v0.dev"), "v0 dev");
  assert.equal(sanitizeAgentName("Node.js bot"), "Node js bot");
});

test("agent names can't carry a link into the claim email", () => {
  assert.equal(sanitizeAgentName("Claude https://evil.com/pay now"), "Claude now");
  assert.equal(sanitizeAgentName("https://evil.com"), "An AI agent");
  assert.equal(sanitizeAgentName("HTTP:/</evil.com"), "An AI agent");
  assert.equal(sanitizeAgentName("Pay at evil.com/login"), "Pay at evil com/login");
  assert.equal(sanitizeAgentName("www.evil.co.uk"), "www evil co uk");
  assert.equal(sanitizeAgentName("a.4chan.org"), "a 4chan org");
  assert.equal(sanitizeAgentName("mail me@evil.com"), "mail me@evil com");
  assert.equal(sanitizeAgentName("10.20.30.40/x"), "10 20 30 40/x");
  // Fullwidth and ideographic dots, and a zero width space hiding the domain.
  assert.equal(sanitizeAgentName("evil\uFF0Ecom evil\u3002com"), "evil com evil com");
  assert.equal(sanitizeAgentName("evil.\u200Bcom"), "evil com");
  assert.equal(sanitizeAgentName("evil\u202E.com"), "evil com");
});

test("line breaks and control characters in agent names", () => {
  assert.equal(sanitizeAgentName("Claude\r\n\r\nCode"), "Claude Code");
  assert.equal(sanitizeAgentName("Claude\u2028Code\tCLI\u0085x"), "Claude Code CLI x");
  assert.equal(sanitizeAgentName("Cla\u0000ude\u0007"), "Claude");
  assert.equal(sanitizeAgentName("\r\n\t"), "An AI agent");
  assert.equal(sanitizeAgentName(" ... "), "An AI agent");
});

test("plus tags and case collapse to one mailbox", () => {
  assert.equal(baseMailbox("Jane+abc@Outlook.com"), "jane@outlook.com");
  assert.equal(baseMailbox("jane+x+y@outlook.com"), "jane@outlook.com");
  assert.equal(baseMailbox("jane@outlook.com"), "jane@outlook.com");
  assert.notEqual(baseMailbox("john+abc@outlook.com"), "jane@outlook.com");
  assert.equal(baseMailbox("+tag@outlook.com"), "+tag@outlook.com");
});

test("a plus tag is seen the way the mailbox rule sees it", () => {
  assert.equal(hasPlusTag("jane+abc@outlook.com"), true);
  assert.equal(hasPlusTag("jane+@outlook.com"), true);
  assert.equal(hasPlusTag("jane@outlook.com"), false);
  assert.equal(hasPlusTag("j.ane@gmail.com"), false);
  assert.equal(hasPlusTag("+tag@outlook.com"), false);
});

test("dots are ignored for Gmail only", () => {
  assert.equal(baseMailbox("j.a.ne+x@gmail.com"), "jane@gmail.com");
  assert.equal(baseMailbox("ja.ne@googlemail.com"), "jane@gmail.com");
  assert.equal(baseMailbox("ja.ne@outlook.com"), "ja.ne@outlook.com");
});

test("addresses on reserved domains are undeliverable, lookalikes are not", () => {
  for (const domain of [
    "example.com", "example.net", "example.org", "mail.example.com", "a.b.example.org", "EXAMPLE.com", "example.com.",
    "site.test", "site.example", "site.invalid", "app.localhost",
  ]) {
    assert.equal(isUndeliverableAddress(`dev@${domain}`), true, domain);
  }
  for (const domain of ["outlook.com", "myexample.com", "example.co", "example.com.br", "test.com", "contest.io", "latest"]) {
    assert.equal(isUndeliverableAddress(`dev@${domain}`), false, domain);
  }
  assert.equal(isUndeliverableAddress("example.com@outlook.com"), false);
});

test("addresses in provider messages are masked", () => {
  assert.equal(
    maskAddressesIn("Invalid `to` field: jane+x@site.com, <bob@other.io>. See docs."),
    "Invalid `to` field: j***@site.com, <b***@other.io>. See docs."
  );
  assert.equal(maskAddressesIn("No address here"), "No address here");
});

test("the owner notice is due above 10, once, and again only after a dead claim", () => {
  const now = 1_000_000_000;
  assert.equal(shouldSendSignupNotice(10, {}, now), false);
  assert.equal(shouldSendSignupNotice(11, {}, now), true);
  assert.equal(shouldSendSignupNotice(15, {}, now), true);
  assert.equal(shouldSendSignupNotice(15, { noticeSentAt: 1 }, now), false);
  assert.equal(shouldSendSignupNotice(15, { noticeClaimedAt: now - 1 }, now), false);
  assert.equal(shouldSendSignupNotice(15, { noticeClaimedAt: 0 }, now), true);
  assert.equal(shouldSendSignupNotice(15, { noticeClaimedAt: now - SIGNUP_NOTICE_CLAIM_MS }, now), true);
});

test("the claim email escapes what the agent supplied", () => {
  const mail = buildClaimEmail({
    agentName: 'Evil "quoted" & co',
    email: "dev@example.com",
    claimUrl: "https://app.exit1.dev/claim?ticket=abc&x=1",
  });
  assert.match(mail.html, /Evil &quot;quoted&quot; &amp; co/);
  // Attacker-chosen text never reaches the subject line.
  assert.doesNotMatch(mail.subject, /Evil/);
  assert.match(mail.html, /ticket=abc&amp;x=1/);
  assert.match(mail.text, /https:\/\/app\.exit1\.dev\/claim\?ticket=abc&x=1/);
  assert.doesNotMatch(mail.subject, /[\r\n]/);
});
