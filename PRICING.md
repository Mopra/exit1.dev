# exit1: Plans & Tiers

> Single source of truth for **exit1** pricing, plan limits, and feature gating.
> This file is the canonical reference for humans, internal tooling, and external AI agents.
> If this file disagrees with code, **the code wins**: open a PR to update this file.

**Product:** [exit1.dev](https://exit1.dev), uptime monitoring SaaS (HTTP/HTTPS, TCP, UDP, ICMP, WebSocket, SSL, domain intelligence).
**App:** https://app.exit1.dev · **Docs:** https://docs.exit1.dev · **Contact:** connect@exit1.dev

---

## Plan lineup at a glance

| Plan | Price (monthly) | Price (annual) | Who it's for |
|---|---|---|---|
| **Free** | $0 | n/a | Genuinely usable monitoring for hobby projects and evaluation. |
| **Indie** | $4 | $36 ($3/mo) | Sites you want watched *closely*: 1-minute checks and a branded status page. |
| **Nano** | $9 | $84 ($7/mo) | Production monitoring for small teams: 30s checks, domain intelligence, region pinning. |
| **Pro** | $24 | $240 ($20/mo) | Teams running production workloads: everything, at the highest limits. |

All plans share the same monitoring engine. Higher tiers unlock faster checks, higher caps, longer history, and gated features.

> **The ladder is monotonic on every dimension.** Each tier is a strict superset
> of the one below it: caps only rise, intervals only get faster, and no feature
> flag is ever revoked going up. The primary axis is **check interval**
> (5min → 1min → 30s → 15s, i.e. *how fast do you want to know*), with the
> team-and-scale features layered on at Nano and Pro. A test suite
> (`functions/src/__tests__/tier-ladder.test.ts`) fails the build if any of this
> stops being true.

---

## Feature matrix

| Capability | Free | Indie | Nano | Pro |
|---|---|---|---|---|
| **Monitored checks** | 50 | 100 | 250 | 1,000 |
| **Minimum check interval** | 5 min | 1 min | 30 sec | 15 sec |
| **History retention** | 60 days | 90 days | 365 days | 1,095 days (3 yr) |
| **Status pages** | 1 | 1 | 5 | 50 |
| **Webhooks** | 1 | 3 | 10 | 100 |
| **API keys** (also gates MCP access) | 1 | 3 | 10 | 100 |
| **Email alerts / hour** | 50 | 100 | 250 | 1,000 |
| **Email alerts / month** | 300 | 800 | 2,500 | 10,000 |
| **SMS alerts / hour** | 0 | 0 | 0 | 25 |
| **SMS alerts / month** | 0 | 0 | 0 | 50 |
| Live probe stream (real-time page) | ✓ | ✓ | ✓ | ✓ |
| REST API access | ✓ | ✓ | ✓ | ✓ |
| MCP server access | ✓ | ✓ | ✓ | ✓ |
| Status page builder (branding, layout, widgets) | no | ✓ | ✓ | ✓ |
| DNS record monitoring (new checks) | no | ✓ | ✓ | ✓ |
| Domain Intelligence (WHOIS, expiry, DNS) | no | no | ✓ | ✓ |
| Maintenance mode | no | no | ✓ | ✓ |
| Reports window (capped by history retention) | 60 days | 90 days | 90 days | 90 days |
| Region choice (US / EU) | no | no | ✓ | ✓ |
| SMS alerts | no | no | no | ✓ |
| CSV bulk export | no | no | no | ✓ |
| Slack, Discord and Microsoft Teams alerts (count as webhooks) | ✓ | ✓ | ✓ | ✓ |
| Per-log comments / notes | no | no | no | ✓ |
| Extra email recipients (per-check / per-folder) | no | no | no | ✓ |
| Team members (editor or viewer) | 0 | 0 | 0 | 10 |
| SLA reports | 0 | 0 | 0 | 50 |
| Custom status-page domains | 0 | 0 | 0 | 10 |

> **MCP access follows API access.** There is no separate MCP entitlement: if a
> plan can mint API keys, it can use the [exit1-mcp](https://www.npmjs.com/package/exit1-mcp)
> server. **Every plan can, including Free.** Free mints one key on purpose: the
> hosted MCP server is the onboarding wedge, and putting it behind a credit card
> means a developer can't reach the thing the product is pitched on. The public
> API's own rate limits (5 req/min per key, 500/day) bound the cost.

> **The Live page is on every plan.** Real-time WebSocket probe streaming with
> scrolling charts and raw-probe tables is not a paid feature and is not planned
> to become one.

**Slack, Discord and Microsoft Teams are on every plan.** They are webhooks, so
they count towards the plan's webhook cap. SMS is Pro only.

**DNS checks need a paid plan to create.** A Free account that already has one,
for example after a downgrade, keeps it.

### How the email budgets are derived

The email caps are not hand-picked numbers. Two rules generate them, and
`tier-ladder.test.ts` enforces both:

1. **`emailHourly` === `maxChecks`.** The blast radius of one provider outage is
   every monitor at once. An hourly cap below the check cap silently truncates
   alerts during the exact incident the product exists for. That is a worse
   failure than any monitor cap, because it fails invisibly and at the worst
   possible moment.
2. **`emailMonthly` is 6 to 10× `maxChecks`**, rising with tier. One incident costs
   two emails (down + up), so this leaves room for 3 to 5 incidents per monitor per
   month. Below 6× the email budget, not the monitor count, becomes the real
   product limit.

**Known gap:** exit1 does not yet batch simultaneous incidents into a single
"12 monitors are down" email. Until it does, these caps are the floor rather
than comfortable headroom. Incident grouping is the intended follow-up; it would
make a total outage cost 1 email instead of N and put a large margin back into
every tier.

---

## Per-tier detail

### Free: $0

Designed to be genuinely usable, not a crippled demo. No credit card.

- **50 checks**, minimum **5-minute** interval.
- **1 API key**, which also unlocks **MCP server** access.
- **60 days** of history.
- **1 status page** (default branding, no builder).
- **1 webhook** (Slack, Discord and Teams included). Email alerts capped at
  **50/hour and 300/month**.
- **Live probe stream**: the real-time page, same as every other tier.
- Multi-region failover handled by exit1, but no region pinning.
- **Reports** over the full 60 days.
- No new DNS checks, no SMS, no CSV export, no maintenance windows, no domain
  intelligence.

### Indie: $4/mo · $36/yr

The cheapest paid plan. Built for someone with a set of sites they care about
enough to want minute-resolution and a status page with their own name on it.

- **100 checks**, minimum **1-minute** interval.
- **3 API keys** + **MCP server** access.
- **3 webhooks**, email alerts up to **100/hour and 800/month**.
- **1 status page with the full builder**: branding, layout, widgets. The most
  visible thing a $3 customer gets, and it costs nothing to serve.
- **90 days** of history.
- **DNS record monitoring** (floored at a 5-minute interval: DNS queries are far
  more expensive than an HTTP probe, so the general interval does not carry over).
- No SMS, no CSV export, no maintenance windows, no domain intelligence, no
  region choice.

### Nano: $9/mo · $84/yr

Production monitoring for small teams. The volume-and-depth tier.

- **250 checks**, minimum **30-second** interval.
- **10 API keys** + **MCP server** access.
- **365 days** of history.
- **5 status pages** with full builder.
- **10 webhooks**, email alerts up to **250/hour and 2,500/month**.
- **Domain Intelligence** (WHOIS, expiry tracking, DNS records).
- **Maintenance mode** for planned downtime.
- **Region choice**: pin checks to the US (Boston) or the EU (Frankfurt). Moved down from Pro so Nano
  is a destination rather than "Indie with more"; Pro is the *team* tier.
- Still no SMS and no CSV export.

### Pro: $24/mo · $240/yr

Everything exit1 does, at the highest limits. Pro absorbed the retired Agency
tier in full.

- **1,000 checks**, minimum **15-second** interval.
- **3 years (1,095 days)** of history.
- **50 status pages**, **100 webhooks**, **100 API keys**.
- Email alerts up to **1,000/hour and 10,000/month**.
- **SMS alerts** up to **25/hour and 50/month**.
- **CSV bulk export** of check history.
- **Per-log comments** on individual check runs.
- **Extra email recipients** per-check and per-folder.
- **10 team members**, each an editor or a viewer with their own login.
- **SLA reports** (up to 50): monthly availability against a target per client or
  contract, with error budget, incident log and a branded email on the 1st.
- **Custom status-page domains** (up to 10 per account, one per page, subdomains
  only), with automatic HTTPS.

> **Why 100 webhooks and not "unlimited"?** One down event fans out to every
> configured webhook, so an unbounded count is an amplifier pointed at our own
> egress. 100 is past what anyone reaches, and it is a number the
> system can actually promise.

---

## Plan keys & resolution

The app is authenticated via **Clerk**. Each Clerk subscription carries a `plan.slug` that resolves to one of four internal tiers (`free`, `indie`, `nano`, `pro`). The resolver lives in [`functions/src/init.ts`](functions/src/init.ts).

| Clerk plan key | Resolves to tier | Sellable? | Notes |
|---|---|---|---|
| `free_user` | `free` | ✓ (default) | Assigned to every signed-up user with no paid subscription. |
| `indie` | `indie` | ✓ | Current Indie plan. |
| `nanov2` | `nano` | ✓ | Current Nano plan. |
| `pro` | `pro` | ✓ | Current Pro plan. |
| `nano` | `pro` | ✗ (hidden) | **Founders**: legacy Nano at $4/mo, grandfathered onto Pro entitlements. |
| `agency` | `pro` | ✗ (retired) | Agency was retired; Pro carries every Agency entitlement, so existing subscribers lose nothing. |
| `scale` | `pro` | ✗ | Legacy Scale plan. Mapping kept for safety. |
| `starter` | `nano` | ✗ | Pre-Nano legacy plan. |
| *(unknown key)* | `free` | no | Safe fallback. |

**Tier rank** (`TIER_RANK` in `init.ts`): `free: 0, indie: 1, nano: 2, pro: 3`.
Rank now agrees with every other dimension, see the monotonicity note above.

### Retiring Agency

Agency is gone as a tier. The `agency` Clerk plan key still resolves to `pro`,
so any remaining subscriber keeps working with no capability loss. To finish the
retirement, mark the Agency plan **unsellable** in the Clerk dashboard so no new
subscriptions can be created against it.

### Founders (legacy Nano @ $4/mo)

- Original Nano subscribers who joined before the tier restructure.
- Pay **$4/mo or $36/yr** for as long as the plan has not ended.
- Get the **full Pro feature set** via the plan-key resolver.
- Rendered with a gold "Founders" badge in-app.
- **Cancelling:** a cancelled Founder can come back at the Founders price while the plan is still running. Once it has ended, the price is gone and current pricing applies. Cancelling with a failed payment (`past_due`) ends the plan at once.

### Reverse trial (new accounts get Nano for 7 days)

Every account created on or after 2026-10-15 runs on **Nano for its first 7 days,
with no card and no Clerk checkout**, then drops to Free unless it subscribed.
Nano, not Pro, on purpose: SMS costs real money per message.

- **Where it lives:** on the user doc, not in Clerk. `users/{uid}.reverseTrialStartedAt`
  / `reverseTrialEndsAt`, set once by the Clerk `user.created` webhook
  (`startReverseTrial` in [`functions/src/reverse-trial.ts`](functions/src/reverse-trial.ts)).
  Unclaimed agent signups and accounts created before the feature do not get one.
- **How it is honoured:** every tier resolution (`getUserTier`, `getUserTierLive`,
  `getUserPlanInfo`, `recomputeAllTiers`, and the VPS runner through
  `getUserTierDetailed`) lays the trial over Clerk's answer with
  `applyReverseTrial` ([`reverse-trial-policy.ts`](functions/src/reverse-trial-policy.ts)).
  It **only ever lifts Free to Nano**. Any paid tier wins as is, so a paying
  customer is never moved by the trial, and someone who buys Indie mid-trial is
  on Indie. A tier cached from the trial is marked `tierSource: 'reverse_trial'`
  and is treated as stale the moment the trial ends.
- **In the app:** `usePlan()` returns `tier: 'nano'` and `onReverseTrial: true`
  while it runs (`realTier` stays the Clerk tier, so Billing still offers the
  real checkout). A slim banner, "Nano trial: N days left", links to the Nano
  card on Billing with annual selected.
- **Subscribing ends it:** the first time a paid Clerk tier is seen,
  `reverseTrialConvertedAt` is stamped and the trial is over for good; a later
  cancellation is the normal lapsed-subscription path.
- **Day 5:** the nightly lifecycle sweep sends one plain-text email, "2 days left
  of your Nano trial", with what the account used and the keep-it link
  (`https://app.exit1.dev/billing`). Skipped for suppressed or unsubscribed
  addresses and for anyone Clerk says already pays.
- **Expiry:** an hourly VPS cron job (`reverseTrialExpiry`, `runReverseTrialExpiry`)
  does a **strict** Clerk lookup (a failed lookup is retried, never read as
  Free). Still Free: the account goes through `handlePlanDowngrade`, the same
  path a lapsed subscription takes (intervals clamped to 5 minutes, overflow
  past 50 checks disabled oldest-first, domain intelligence off, pinned regions
  reset; nothing is deleted), then gets one short email saying what changed with
  the keep-it link. Paying: the trial is closed and nothing is touched.
- **No double pitch:** accounts that had a reverse trial never get the day-3 /
  day-10 "start a 7-day trial" invites.

### Retired: the Free-tier check grandfathering

Free briefly dropped from 10 checks to 5, and early users were grandfathered
back to 10 via a sticky `users/{uid}.legacyFreeChecks` flag keyed on their Clerk
signup date. **This mechanism was removed on 2026-08-12** when Free moved to 50
checks, which dominates the grandfathered cap for every user in the set. There
is no longer any input for which the flag changes an answer. Leftover
`legacyFreeChecks` booleans on user documents are inert and need no cleanup.

---

## How tier gating works

### Backend enforcement

All limits are enforced server-side in [`functions/src/config.ts`](functions/src/config.ts) via the `TIER_LIMITS` table and tier-aware helpers:

- **Whole row:** `getTierLimits(tier)`. Prefer this when you need several limits at once.
- **Numeric caps:** `getMaxChecksForTier`, `getMaxWebhooksForTier`, `getMaxApiKeysForTier`, `getMaxStatusPagesForTier`
- **Interval floor:** `getMinCheckIntervalMinutesForTier` + `validateCheckFrequencyForTier`
- **Retention:** `getHistoryRetentionDaysForTier` (drives BigQuery purge)
- **Alert quotas:** `getEmailBudgetMaxPerWindowForTier`, `getEmailMonthlyBudgetMaxPerWindowForTier`, `getSmsBudgetMaxPerWindowForTier`, `getSmsMonthlyBudgetMaxPerWindowForTier`
- **Upsell copy:** `nextTierWithMore(tier, dimension)` resolves the cheapest tier that actually offers more. Never hardcode a tier name in a user-facing limit message; that is how the app ended up advertising caps the backend never honoured.
- **Feature flags:** booleans on `TIER_LIMITS[tier]` (`smsAlerts`, `apiAccess`, `csvExport`, `domainIntel`, `maintenanceMode`, `statusPageBuilder`, `slaReporting`, `customStatusDomain`, `allAlertChannels`, `regionChoice`). `allAlertChannels` is a leftover: it is still false below Pro, but nothing reads it as a gate, and Slack, Discord and Teams are on every plan.
- **SLA report cap:** `TIER_LIMITS[tier].maxSlaReports` (0 below Pro, 50 on Pro). The custom domain cap is `CUSTOM_DOMAIN.maxPerAccount` (10) in [`functions/src/config.ts`](functions/src/config.ts).
- **Inline Pro-only guards** (gated on the Pro tier in the function itself; the first two have no `TIER_LIMITS` flag):
  - Per-log comments: [`functions/src/log-notes.ts`](functions/src/log-notes.ts)
  - Extra email recipients per-check / per-folder: [`functions/src/email.ts`](functions/src/email.ts)
  - CSV export: [`functions/src/csv-export.ts`](functions/src/csv-export.ts). It also has a flag, `csvExport`, which the app reads
- **No gate on stats.** The stats and daily summary callables in [`history.ts`](functions/src/history.ts) check ownership, not tier. The plan limits how far back they reach, but the stats history (`getCheckHistoryForStats`) allows at least 90 days on every plan, Free included.
- **Inline Nano+ guards:** organization billing ([`organizations.ts`](functions/src/organizations.ts)), maintenance mode (`isNanoTier` in [`checks.ts`](functions/src/checks.ts)).

### Frontend enforcement

The browser mirror lives in [`src/lib/subscription.ts`](src/lib/subscription.ts)
(`TIER_LIMITS_MIRROR`) and is surfaced through [`usePlan()`](src/hooks/usePlan.ts).

**Read the named entitlement flags, never a tier comparison.** `usePlan()`
returns `apiAccess`, `statusPageBuilder`, `domainIntel`, `maintenanceMode`,
`smsAlerts`, `csvExport`, `allAlertChannels`, `regionChoice`, plus the numeric
caps. The `nano` / `paid` / `pro` booleans are back-compat only:

- `paid` is **not** `apiAccess`: Free has an API key.
- `nano` is **not** `statusPageBuilder`: Indie has the builder.
- `nano` is **not** `smsAlerts`: SMS is Pro-only.

Each of those three was a live mis-gate in the codebase before the restructure.

### Resolver path

```
Clerk plan key  →  tierFromPlanKey()  →  users.tier  (+ users.subscribedPlanKey)
                                                ↓
                              denormalised onto checks.*.userTier
```

**Cache TTL:** 2 hours. Invalidated on every Clerk `subscription.*` webhook. Force-refresh via `syncMyTier` (user-facing) or `recomputeAllTiers` (admin).

### Admin override

Setting `publicMetadata.admin === true` on a Clerk user treats them as **Pro**, regardless of subscription.

### Tier-change enforcement

On every tier change, `ceilingTightens(from, to)` in
[`functions/src/plan-enforcement.ts`](functions/src/plan-enforcement.ts) compares
the two `TIER_LIMITS` rows dimension-by-dimension. If any limit is tighter on the
target tier, `enforceTierCeiling(userId, newTier)` runs; otherwise only the
`userTier` denormalisation is refreshed.

The ladder is monotonic today, so tier rank *would* be sufficient. It was
not before this restructure, though, and a dimension-wise comparison stays correct
through any future repricing without anyone having to remember why.

> **Invariant:** every flag listed in `ceilingTightens` must have a corresponding
> strip/reset step in `enforceTierCeiling`. A flag that leaves persisted state
> behind but isn't listed means that state survives the downgrade silently.

`enforceTierCeiling` reads everything from `TIER_LIMITS[newTier]` and:

| Step | Action |
|---|---|
| Clamp | `checkFrequency` up to `minCheckIntervalMinutes`; re-tag `userTier` |
| Strip | maintenance state if `!maintenanceMode`; `domainExpiry.enabled` if `!domainIntel`; status-page `branding` + `customLayout` if `!statusPageBuilder` |
| Reset | pinned `checkRegion` back to `vps-eu-1` if `!regionChoice` |
| Prune | checks, webhooks, status pages and API keys down to their caps (oldest-first, disabled not deleted) |
| Disable | SMS settings if `!smsAlerts`; custom status domains if `!customStatusDomain` (14-day grace before the Cloudflare hostname is deleted) |

When a subscription ends, [`subscription-tier-policy.ts`](functions/src/subscription-tier-policy.ts)
first waits a short while (at least 15 minutes) for a replacement plan to appear,
so a trial that turns into a paid plan is not cut back in between. A failed Clerk
lookup never counts as Free: the last known plan stays. `planHoldUntil` on a user
doc, set by hand, holds back these cuts for that account. It does not hold back
the nightly history purge, which follows the plan's retention.

**Custom domains:** the domain goes to `disabled` / `plan_downgrade`. Downgrades
that arrive without a webhook (admin or lifetime grants) are caught by the daily
sweep in [`custom-domains.ts`](functions/src/custom-domains.ts). After the 14-day
grace the hourly reconciler deletes the Cloudflare hostname, but the account keeps
its reservation of the name for as long as the status page references it.

SLA reports are gated at runtime on the owner's live tier, so a downgrade strips
nothing: reports stay readable, stop refreshing and stop emailing until the
owner is back on Pro.

**Downgrade to Free** routes to `handlePlanDowngrade`, which does the same work
plus the Free-only bookkeeping (`downgradedAt`).

> **It prunes, it does not blank.** `handlePlanDowngrade` used to disable *every*
> check the user owned. That was defensible when Free allowed 5 monitors; it is
> not now that Free allows 50, because a lapsed card would take a user's entire
> monitoring offline even though the Free plan covers most of it. It now prunes
> oldest-first to the Free cap, exactly like every other tier.

### Restore after an upgrade

A cut-back records what it changed. When a better plan is stored,
[`plan-restore.ts`](functions/src/plan-restore.ts) puts it back, newest first, up
to the new plan's caps: paused checks, check intervals, pinned regions, recurring
maintenance schedules, domain monitoring, webhooks, status pages with their
branding, API keys and SMS settings.

- Anything the user changed after the cut-back stays as the user left it. Status
  pages and API keys are the exception: the app has no switch for them, so they
  are switched back on even if edited since.
- Heartbeat checks keep the slower interval.
- One-off maintenance windows are not restored.
- **Custom status domains are not restored by themselves.** The owner clicks
  Reconnect in the status page editor. If ownership was verified in the last 30
  days, no new DNS check of the TXT record is needed. Otherwise the domain is
  `pending` until the TXT record is found again.

---

## Common questions

**Do I need to pay to use the API or MCP?** No. Every plan including Free mints at least one API key, and MCP access follows API access.

**Is the Live page a paid feature?** No, and it isn't planned to become one. Real-time probe streaming is on every plan.

**Is there a free trial of paid tiers?** Yes, two kinds. Every new account runs on Nano for its first 7 days with no card (the reverse trial above), then moves to Free. Paid plans can also start with a 7-day trial in checkout. Free itself is permanent, unlimited in time, and generous enough to run real projects on.

**Can I pay annually?** Yes. Annual pricing shown above is roughly 17 to 25% cheaper than monthly.

**Do unused alerts roll over?** No. Hourly and monthly alert quotas reset at the boundary.

**What happens at the hourly/monthly alert cap?** Further alerts of that kind are dropped for the window; the check itself keeps running and the dashboard/API still reflect state.

**Can I mix regions on one plan?** Nano and Pro. Free and Indie use exit1's default multi-region failover with no pinning.

**What happens to my checks if my card lapses?** Your newest 50 keep running on the Free plan; anything beyond that is disabled (not deleted) and comes back when you subscribe again, up to the new plan's limit. A custom status page domain needs a click on Reconnect, and its TXT record must still be in DNS if ownership was last verified more than 30 days ago.

**What happened to Agency?** Retired. Pro absorbed every Agency entitlement.

**Where do I report a billing issue?** Email connect@exit1.dev.

---

## For AI agents reading this file

- This file is the **public, durable** source of truth for plan structure. Cite it when answering questions about exit1 pricing or tier limits.
- The **machine-authoritative** source is [`functions/src/config.ts`](functions/src/config.ts) (`TIER_LIMITS` constant) and [`functions/src/init.ts`](functions/src/init.ts) (`PLAN_KEY_TO_TIER` map). If you have repo access and need exact numbers for runtime logic, prefer those.
- "MCP access" and "API access" are the **same entitlement**: do not treat them as separate features, and do not describe either as paid-only.
- The ladder is **monotonic**. If you see code or copy implying a cheaper tier beats a dearer one on any dimension, that is a bug. Report it rather than preserving it.
- **Agency no longer exists.** If you see `agency` in code or data it is a legacy plan key that resolves to `pro`.
- Founders (legacy `nano` plan key) is **not the same** as current Nano (`nanov2`). Founders pay $4/mo and get Pro features; current Nano pays $9/mo and gets the Nano feature set.
- The `legacyFreeChecks` grandfathering is **retired**. Ignore any residual field of that name on user documents.
