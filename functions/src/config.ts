// Load environment variables from .env file
import dotenv from 'dotenv';
dotenv.config();

import { isIP } from "net";
import { normalizeIpLiteral, reservedAddressReason } from "./ssrf-guard";

// Canonical user tier union. Kept here so config/helpers are self-contained;
// `init.ts` re-uses the same string literal union under the `UserTier` alias.
//
// The ladder is monotonic on every dimension: each tier is a strict superset of
// the one below it. Check interval is the primary axis (5min → 1min → 30s →
// 15s) — "how fast do you want to know" — with the team/scale features layered
// on top at Nano and Pro.
export type Tier = 'free' | 'indie' | 'nano' | 'pro';

// Single source of truth for per-tier feature limits + flags.
//
// Email budgets follow two rules, not hand-picked numbers:
//   1. `emailHourly` === `maxChecks`. A provider outage that takes down every
//      monitor at once must always get through in full — the hourly cap is the
//      thing that silently eats alerts during the exact incident the product
//      exists for, so it can never be smaller than the blast radius.
//   2. `emailMonthly` is 6-10x `maxChecks`, rising with tier, so the
//      emails-per-monitor ratio is monotonic across the ladder.
export const TIER_LIMITS = {
  free: {
    maxChecks: 50,
    minCheckIntervalMinutes: 5,
    maxWebhooks: 1,
    // Free mints one API key on purpose. MCP access follows API access, and the
    // hosted MCP server is the onboarding wedge — putting it behind a card
    // means a developer can't reach the thing the product is pitched on. The
    // public API's own per-key rate limits (5 req/min, 500/day) bound the cost.
    maxApiKeys: 1,
    emailHourly: 50,
    emailMonthly: 300,
    smsHourly: 0,
    smsMonthly: 0,
    retentionDays: 60,
    maxStatusPages: 1,
    statusPageBuilder: false,
    domainIntel: false,
    maintenanceMode: false,
    smsAlerts: false,
    apiAccess: true,
    csvExport: false,
    teamSeats: 0,
    slaReporting: false,
    maxSlaReports: 0,
    customStatusDomain: false,
    allAlertChannels: false,
    regionChoice: false,
  },
  indie: {
    maxChecks: 100,
    minCheckIntervalMinutes: 1,
    maxWebhooks: 3,
    maxApiKeys: 3, // MCP access follows apiAccess — no separate flag
    emailHourly: 100,
    emailMonthly: 800,
    smsHourly: 0,
    smsMonthly: 0,
    retentionDays: 90,
    maxStatusPages: 1,
    // Indie's single status page is fully brandable. It is the most visible
    // thing a $3 customer gets, and it costs nothing to serve.
    statusPageBuilder: true,
    domainIntel: false,
    maintenanceMode: false,
    smsAlerts: false,
    apiAccess: true,
    csvExport: false,
    teamSeats: 0,
    slaReporting: false,
    maxSlaReports: 0,
    customStatusDomain: false,
    allAlertChannels: false, // email + webhooks only
    regionChoice: false,
  },
  nano: {
    maxChecks: 250,
    minCheckIntervalMinutes: 0.5, // 30 sec
    maxWebhooks: 10,
    maxApiKeys: 10,
    emailHourly: 250,
    emailMonthly: 2500,
    smsHourly: 0,
    smsMonthly: 0,
    retentionDays: 365,
    maxStatusPages: 5,
    statusPageBuilder: true,
    domainIntel: true,
    maintenanceMode: true,
    smsAlerts: false,
    apiAccess: true, // MCP access follows apiAccess — no separate flag
    csvExport: false,
    teamSeats: 0,
    slaReporting: false,
    maxSlaReports: 0,
    customStatusDomain: false,
    allAlertChannels: false,
    // Region pinning moved down from Pro so Nano is a destination rather than
    // "Indie with more". Pro is the team tier.
    regionChoice: true,
  },
  // Pro absorbed the retired Agency tier in full.
  pro: {
    maxChecks: 1000,
    minCheckIntervalMinutes: 0.25, // 15 sec
    // Not "unlimited": one down event fans out to every webhook, so an
    // unbounded count is an amplifier pointed at our own egress and at Svix.
    maxWebhooks: 100,
    maxApiKeys: 100,
    emailHourly: 1000,
    emailMonthly: 10000,
    smsHourly: 25,
    smsMonthly: 50,
    retentionDays: 1095, // 3 years
    maxStatusPages: 50,
    statusPageBuilder: true,
    domainIntel: true,
    maintenanceMode: true,
    smsAlerts: true,
    apiAccess: true, // MCP access follows apiAccess — no separate flag
    csvExport: true,
    teamSeats: 10,
    slaReporting: true,
    maxSlaReports: 50,
    customStatusDomain: true,
    allAlertChannels: true,
    regionChoice: true,
  },
} as const satisfies Record<Tier, {
  maxChecks: number;
  minCheckIntervalMinutes: number;
  maxWebhooks: number;
  maxApiKeys: number;
  emailHourly: number;
  emailMonthly: number;
  smsHourly: number;
  smsMonthly: number;
  retentionDays: number;
  maxStatusPages: number;
  statusPageBuilder: boolean;
  domainIntel: boolean;
  maintenanceMode: boolean;
  smsAlerts: boolean;
  apiAccess: boolean;
  csvExport: boolean;
  teamSeats: number;
  slaReporting: boolean;
  /** SLA reports per account (Pro only). Each holds up to 250 checks and 10 recipients. */
  maxSlaReports: number;
  customStatusDomain: boolean;
  allAlertChannels: boolean;
  regionChoice: boolean;
}>;

// Hard floor for check intervals — matches the fastest tier (Pro, 15s).
// Centralised so `getNextCheckAtMs` doesn't need to reach into TIER_LIMITS.
const MIN_INTERVAL_FLOOR_MINUTES = 0.25;

/** Customer-facing plan names. Keep in step with PLAN_MATRIX on the frontend. */
export const TIER_DISPLAY_NAMES: Record<Tier, string> = {
  free: 'Free',
  indie: 'Indie',
  nano: 'Nano',
  pro: 'Pro',
};

// --- Free-tier check grandfathering (RETIRED) --------------------------------
//
// Free briefly dropped from 10 checks to 5 in the Indie restructure, which left
// ~91 early users above the cap; they were grandfathered back to 10 via a
// sticky `users/{uid}.legacyFreeChecks` flag keyed on the Clerk signup date.
//
// Free is now 50 checks, which dominates the grandfathered cap of 10 for every
// user in the set, so the whole mechanism was removed rather than left to rot:
// there is no longer any input for which it changes an answer. Leftover
// `legacyFreeChecks` booleans on user docs are inert and need no cleanup.
//
// The `CheckLimitOverrides` argument that carried the flag was removed with it —
// `getMaxChecksForTier` is a pure tier lookup again.

// --- Custom status page domains (Pro) ----------------------------------------
//
// Pro users attach their own hostname (status.acme.com) to a status page. The
// hostname is registered as a Cloudflare for SaaS custom hostname on the
// exit1.dev zone, and a Worker proxies the SPA. See
// docs/plans/custom-status-domain.md for the whole design.

export const CUSTOM_DOMAIN = {
  /**
   * Kill switch (CUSTOM_DOMAINS_ENABLED). Off: the callables refuse everyone
   * except admins and `allowUids`. The reconciler runs either way; with no
   * domain docs it costs a couple of empty queries an hour.
   */
  enabled: true,
  /** Accounts (owner uid) or actors that may use the feature while `enabled` is false. */
  allowUids: [] as readonly string[],
  /** Customer CNAME target. Also the Cloudflare for SaaS fallback origin. */
  cnameTarget: "domains.exit1.dev",
  /** TXT ownership record lives at `<txtPrefix>.<hostname>`. */
  txtPrefix: "_exit1-verify",
  /** TXT value is `<txtValuePrefix><token>`. */
  txtValuePrefix: "exit1-verify=",
  /** Cloudflare zone id of exit1.dev (not secret). Cloudflare for SaaS is enabled on it. */
  cloudflareZoneId: "07ee08f396163a43b521495a1c369b03",
  /** Domain docs per account, every status counted (a disabled domain keeps its reservation). */
  maxPerAccount: 10,
  /** Claims per account per day (in-memory, per instance). */
  claimsPerDay: 20,
  /** pending or verifying this long without progress becomes failed. */
  setupTimeoutMs: 72 * 60 * 60 * 1000,
  /** A never-verified failed claim is released this long after it failed. */
  failedReleaseAfterMs: 7 * 24 * 60 * 60 * 1000,
  /** Cloudflare `moved` this long on an active domain becomes failed. */
  movedFailAfterMs: 7 * 24 * 60 * 60 * 1000,
  /** Cloudflare hostname of a disabled domain is kept this long, then deleted. */
  disabledGraceMs: 14 * 24 * 60 * 60 * 1000,
  /** Reconnect or retry re-checks the TXT when the last match is older than this. */
  reverifyAfterMs: 30 * 24 * 60 * 60 * 1000,
  /** Another account may take over a pending claim this old by passing TXT. */
  contestedPendingMinAgeMs: 60 * 60 * 1000,
  /** checkStatusPageDomain does no work when the same domain was checked this recently. */
  checkThrottleMs: 5_000,
  /** Per DNS query. */
  dnsTimeoutMs: 3_000,
  dnsServers: ["1.1.1.1", "8.8.8.8"] as readonly string[],
  /** Per Cloudflare API call. */
  cloudflareTimeoutMs: 10_000,
  /** UTC hour whose reconciler run also does the daily sweep. */
  dailySweepHourUtc: 3,
  /** Health email when the hostname count reaches this (Cloudflare for SaaS includes 100). */
  healthHostnameThreshold: 90,
  healthEmailTo: "morten@exit1.dev",
} as const;

/** Alias with the name the plan and the frontend mirror use. */
export const CUSTOM_DOMAINS_ENABLED: boolean = CUSTOM_DOMAIN.enabled;

// Configuration for cost optimization
export const CONFIG = {
  // Scheduler function resource configuration
  // With ~2,000 checks at 2-minute intervals, actual usage is ~95MiB peak
  // Valid options: "128MiB" | "256MiB" | "512MiB" | "1GiB" | "2GiB" | "4GiB" | "8GiB" | "16GiB" | "32GiB"
  SCHEDULER_MEMORY: "256MiB" as const, // ~2.5x headroom above observed 95MiB peak
  SCHEDULER_TIMEOUT_SECONDS: 540, // 9 minutes max (Cloud Functions gen2 limit)
  SCHEDULER_MAX_INSTANCES: 1, // Prevent concurrent runs per region (lock handles this too)
  SCHEDULER_MIN_INSTANCES: 0, // Scale to zero when idle
  
  // Batching and concurrency - COST OPTIMIZATION
  BATCH_SIZE: 150, // Reduced for lower per-run CPU/memory pressure
  MAX_WEBSITES_PER_RUN: 2000, // Lower cap to limit per-run work
  
  // Timeouts and delays - COST OPTIMIZATION
  HTTP_TIMEOUT_MS: 30000, // Total time budget per check (DNS + connect + TLS + TTFB)
  RESPONSE_TIME_LIMIT_MAX_MS: 30000, // Max allowed per-check response time limit
  BATCH_DELAY_MS: 200, // Add delay between batches to reduce sustained CPU
  CONCURRENT_BATCH_DELAY_MS: 100, // Stagger concurrent batches to smooth load
  
  // User agent for HTTP requests
  USER_AGENT: 'Exit1-Website-Monitor/1.0',

  // WAF block-page detection: the fallback body re-request on an edge 403/503.
  // Edge block pages arrive in tens of ms, so a short cap is plenty; the probe
  // is skipped entirely when less than the minimum budget is left in the check.
  WAF_PROBE_TIMEOUT_MS: 5000,
  WAF_PROBE_MIN_BUDGET_MS: 1000,
  
  // Check interval - 2 minutes minimum (scheduler cadence)
  CHECK_INTERVAL_MINUTES: 2,
  
  // Default check frequency for new checks — 5 min, the best interval the free
  // tier allows (TIER_LIMITS.free.minCheckIntervalMinutes). Higher tiers can go
  // lower; this is just the default when the caller doesn't specify.
  DEFAULT_CHECK_FREQUENCY_MINUTES: 5,

  // History sampling for response-time trends (keeps data while reducing BigQuery writes)
  HISTORY_SAMPLE_INTERVAL_MS: 60 * 60 * 1000, // 1 hour
  
  // Per-tier limits live in TIER_LIMITS (see top of file). Look up via the
  // *ForTier helpers below (e.g. getMinCheckIntervalMinutesForTier, getMaxChecksForTier).

  // DNS Record Monitoring intervals
  // Pro gets 1-minute DNS intervals; Indie/Nano get 5-minute; Free cannot create DNS checks.
  // These are DNS-specific and intentionally tighter than the tier's general check interval.
  MIN_DNS_CHECK_INTERVAL_MINUTES_PAID_FAST: 1,
  MIN_DNS_CHECK_INTERVAL_MINUTES_NANO: 5,
  DNS_QUERY_TIMEOUT_MS: 10_000,       // 10s timeout per record type query
  DNS_MAX_CHANGES_HISTORY: 50,         // FIFO cap on changes array
  DNS_AUTO_ACCEPT_THRESHOLD: 3,        // Consecutive stable checks before auto-accept

  TRANSIENT_ERROR_THRESHOLD: 4, // consecutive transient failures required before marking offline

  // SPAM PROTECTION CONFIGURATION
  MAX_CHECKS_PER_USER: 1000, // Hard ceiling (legacy fallback — use getMaxChecksForTier)
  RATE_LIMIT_CHECKS_PER_MINUTE: 10, // Max checks added per minute per user
  RATE_LIMIT_CHECKS_PER_HOUR: 100, // Max checks added per hour per user
  RATE_LIMIT_CHECKS_PER_DAY: 500, // Max checks added per day per user
  
  // Email alert throttling (per check, per event type)
  EMAIL_THROTTLE_WINDOW_MS: 60 * 60 * 1000, // 1 hour window (default/fallback)
  EMAIL_THROTTLE_COLLECTION: 'emailRateLimits',
  
  // Event-specific throttle windows to prevent spam while ensuring important alerts get through
  EMAIL_THROTTLE_WINDOWS: {
    website_down: 60 * 1000,              // 1 minute - allow state change emails
    website_up: 60 * 1000,                // 1 minute - allow state change emails
    website_error: 1 * 60 * 60 * 1000,    // 1 hour - errors can be transient
    ssl_error: 24 * 60 * 60 * 1000,       // 24 hours - SSL errors are urgent but don't spam
    // 20 hours: a duplicate guard across writers, not a reminder cadence. The
    // reminder bands in ssl-alert-state.ts (30/14/7/3/1 days) decide when a
    // warning repeats; a 7-day window here swallowed the 3-day and 1-day ones.
    ssl_warning: 20 * 60 * 60 * 1000,
    ssl_expiring: 7 * 24 * 60 * 60 * 1000, // 7 days - SSL warnings don't need frequent reminders
    ssl_expired: 24 * 60 * 60 * 1000,     // 24 hours - SSL expired is urgent but don't spam
    // Domain Intelligence events
    domain_expiring: 24 * 60 * 60 * 1000, // 24 hours - domain expiring warnings per threshold
    domain_expired: 24 * 60 * 60 * 1000,  // 24 hours - domain expired is urgent
    domain_renewed: 24 * 60 * 60 * 1000,  // 24 hours - renewal confirmation
    // DNS Record Monitoring events
    dns_record_changed: 60 * 1000,        // 1 minute - immediate notification on change
    dns_record_missing: 1 * 60 * 60 * 1000, // 1 hour - missing records can be transient
    dns_resolution_failed: 1 * 60 * 60 * 1000, // 1 hour - resolution failures can be transient
  },

  // Per-user email budget to prevent runaway sends. Per-tier quotas live in TIER_LIMITS.
  EMAIL_USER_BUDGET_COLLECTION: 'emailBudgets',
  EMAIL_USER_BUDGET_WINDOW_MS: 60 * 60 * 1000, // 1 hour rolling window
  // Fallback when tier is unknown. Matches TIER_LIMITS.free so an unresolvable
  // tier degrades to the Free allowance rather than below every real tier.
  EMAIL_USER_BUDGET_MAX_PER_WINDOW: 50,
  EMAIL_USER_BUDGET_TTL_BUFFER_MS: 10 * 60 * 1000, // Keep docs slightly past window for TTL cleanup

  // Per-user email monthly budget (all checks combined). Per-tier quotas live in TIER_LIMITS.
  EMAIL_USER_MONTHLY_BUDGET_COLLECTION: 'emailMonthlyBudgets',
  EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS: 30 * 24 * 60 * 60 * 1000, // 30 days
  EMAIL_USER_MONTHLY_BUDGET_MAX_PER_WINDOW: 300, // fallback when tier is unknown (= Free)
  EMAIL_USER_MONTHLY_BUDGET_TTL_BUFFER_MS: 10 * 60 * 1000,

  // System-level health gate — detects infrastructure-wide failures
  // Tracks DISTINCT USERS whose checks flipped UP→DOWN in a rolling window.
  // If the count of distinct users exceeds USER_THRESHOLD, ALL alerting is
  // suppressed for COOLDOWN to prevent mass false-alert spam during VPS
  // outages or network issues. Monitors keep running and recording data;
  // only notifications are paused.
  // Counting distinct USERS (not distinct checks) avoids a customer's own
  // real outage tripping the gate during their incident — see incident
  // 2026-05-16 where ~49 subdomains of one customer host had a genuine
  // outage and tripped the old check-count threshold of 50.
  SYSTEM_HEALTH_GATE_WINDOW_MS: 3 * 60 * 1000,         // 3-minute rolling window
  // Distinct USERS (not checks) with UP→DOWN flips needed to trip the gate.
  // 50 distinct accounts in 3 minutes is a strong signal of an exit1-side
  // fault — a single customer's own outage can't reach this number no matter
  // how many of THEIR checks fail. Tuned higher than the natural cross-
  // customer flap rate to avoid swallowing real alerts.
  SYSTEM_HEALTH_GATE_USER_THRESHOLD: 50,                 // Distinct users with DOWN flips before trip
  SYSTEM_HEALTH_GATE_COOLDOWN_MS: 10 * 60 * 1000,       // 10-minute suppression after trip
  // (The old STARTUP_GRACE/POST_GRACE constants were removed — restart noise
  // is handled by the deploy-mode baseline in processOneCheck, not the gate.)
  SYSTEM_HEALTH_GATE_OPERATOR_EMAIL: 'mortenprads@gmail.com', // Operator notification recipient

  // Webhook alert throttling (in-memory, per check, per event type)
  // Prevents alert storms from flapping checks — webhooks previously had no throttle at all.
  WEBHOOK_THROTTLE_WINDOWS: {
    website_down: 5 * 60 * 1000,            // 5 minutes - prevent flap storms
    website_up: 5 * 60 * 1000,              // 5 minutes - prevent flap storms
    website_error: 5 * 60 * 1000,           // 5 minutes
    ssl_error: 60 * 60 * 1000,              // 1 hour
    ssl_warning: 20 * 60 * 60 * 1000,       // 20 hours, see EMAIL_THROTTLE_WINDOWS
    ssl_expiring: 24 * 60 * 60 * 1000,      // 24 hours
    ssl_expired: 24 * 60 * 60 * 1000,       // 24 hours
    domain_expiring: 24 * 60 * 60 * 1000,   // 24 hours
    domain_expired: 24 * 60 * 60 * 1000,    // 24 hours
    domain_renewed: 24 * 60 * 60 * 1000,    // 24 hours
    dns_record_changed: 5 * 60 * 1000,      // 5 minutes
    dns_record_missing: 60 * 60 * 1000,     // 1 hour
    dns_resolution_failed: 60 * 60 * 1000,  // 1 hour
  } as Record<string, number>,
  WEBHOOK_THROTTLE_DEFAULT_MS: 5 * 60 * 1000, // 5 minutes fallback

  // SMS alert throttling (per check, per event type)
  SMS_THROTTLE_WINDOW_MS: 60 * 60 * 1000, // 1 hour window (default/fallback)
  SMS_THROTTLE_COLLECTION: 'smsRateLimits',
  SMS_THROTTLE_WINDOWS: {
    website_down: 60 * 1000,              // 1 minute - allow state change texts
    website_up: 60 * 1000,                // 1 minute - allow state change texts
    website_error: 1 * 60 * 60 * 1000,    // 1 hour - errors can be transient
    ssl_error: 24 * 60 * 60 * 1000,       // 24 hours - SSL errors are urgent but don't spam
    // 20 hours: a duplicate guard across writers, not a reminder cadence. The
    // reminder bands in ssl-alert-state.ts (30/14/7/3/1 days) decide when a
    // warning repeats; a 7-day window here swallowed the 3-day and 1-day ones.
    ssl_warning: 20 * 60 * 60 * 1000,
    ssl_expiring: 7 * 24 * 60 * 60 * 1000,
    ssl_expired: 24 * 60 * 60 * 1000,
    // Domain Intelligence events
    domain_expiring: 24 * 60 * 60 * 1000, // 24 hours - domain expiring warnings per threshold
    domain_expired: 24 * 60 * 60 * 1000,  // 24 hours - domain expired is urgent
    domain_renewed: 24 * 60 * 60 * 1000,  // 24 hours - renewal confirmation
    // DNS Record Monitoring events
    dns_record_changed: 60 * 1000,        // 1 minute - immediate notification on change
    dns_record_missing: 1 * 60 * 60 * 1000, // 1 hour - missing records can be transient
    dns_resolution_failed: 1 * 60 * 60 * 1000, // 1 hour - resolution failures can be transient
  },

  // Per-user SMS budget to prevent runaway sends. Per-tier quotas live in TIER_LIMITS.
  SMS_USER_BUDGET_COLLECTION: 'smsBudgets',
  SMS_USER_BUDGET_WINDOW_MS: 60 * 60 * 1000, // 1 hour rolling window
  SMS_USER_BUDGET_MAX_PER_WINDOW: 30, // fallback when tier is unknown
  SMS_USER_BUDGET_TTL_BUFFER_MS: 10 * 60 * 1000,

  // Per-user SMS monthly budget (all checks combined). Per-tier quotas live in TIER_LIMITS.
  SMS_USER_MONTHLY_BUDGET_COLLECTION: 'smsMonthlyBudgets',
  SMS_USER_MONTHLY_BUDGET_WINDOW_MS: 30 * 24 * 60 * 60 * 1000, // 30 days
  SMS_USER_MONTHLY_BUDGET_MAX_PER_WINDOW: 20, // fallback when tier is unknown
  SMS_USER_MONTHLY_BUDGET_TTL_BUFFER_MS: 10 * 60 * 1000,
  WEBHOOK_RETRY_COLLECTION: 'webhookRetryQueue',
  WEBHOOK_RETRY_FOR_MS: 24 * 60 * 60 * 1000, // How long a webhook alert is tried before it is given up
  WEBHOOK_RETRY_BATCH_SIZE: 25,
  WEBHOOK_RETRY_TTL_MS: 25 * 60 * 60 * 1000, // Gone from the queue by then. Longer than WEBHOOK_RETRY_FOR_MS, for the last try
  WEBHOOK_RETRY_DRAIN_INTERVAL_MS: 30 * 1000,
  WEBHOOK_CIRCUIT_BREAKER_THRESHOLD: 3, // Mark webhook as permanent_failure after this many deliveries exhaust all retries
  
  // URL VALIDATION
  MIN_URL_LENGTH: 10, // Minimum URL length to prevent spam
  MAX_URL_LENGTH: 2048, // Maximum URL length (standard limit)
  ALLOWED_PROTOCOLS_HTTP: ['http://', 'https://'], // HTTP/HTTPS checks
  ALLOWED_PROTOCOLS_TCP: ['tcp://'],
  ALLOWED_PROTOCOLS_UDP: ['udp://'],
  ALLOWED_PROTOCOLS_PING: ['ping://'],
  ALLOWED_PROTOCOLS_WEBSOCKET: ['ws://', 'wss://'],
  BLOCKED_DOMAINS: [
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '::1',
    'example.com',
    'invalid.com'
  ],

  // Feature flags / guardrails
  ENABLE_SECURITY_LOOKUPS: process.env.ENABLE_SECURITY_LOOKUPS !== 'false',

  // VPS manual check proxy — route manual checks through the VPS static IP
  // HTTPS through the box's reverse proxy (Traefik on EU, Caddy on US). The
  // runner port itself is not reachable from outside. See Docs/runner-ingress.md.
  VPS_MANUAL_CHECK_URL: process.env.VPS_MANUAL_CHECK_URL || 'https://vps.exit1.dev',
  VPS_MANUAL_CHECK_TIMEOUT_MS: 35_000, // Must exceed max adaptive timeout (20s) + overhead

  // Multi-region: per-region runner URLs. Used by Phase 2 peer-confirmation
  // (callPeerConfirm) to route a primary's failure-confirmation request to
  // its peer. Defaults match VPS_MANUAL_CHECK_URL for vps-eu-1 so existing
  // env config keeps working.
  VPS_REGION_URLS: {
    'vps-eu-1': process.env.VPS_EU_URL || 'https://vps.exit1.dev',
    'vps-us-1': process.env.VPS_US_URL || 'https://live-us.exit1.dev',
  } as Record<string, string>,

  // Peer confirmation (Phase 2)
  // Must exceed the peer's per-probe budget — the peer endpoint runs the same
  // dispatchers as a primary check (HTTP_TIMEOUT_MS=30s, DNS budget similar),
  // so a 5s primary deadline guarantees timeout precisely on the slow-failure
  // modes (DNS/TLS/TTFB timeout) where suppression matters most.
  PEER_CONFIRM_TIMEOUT_MS: 35_000,
  PEER_CONFIRM_CIRCUIT_THRESHOLD: 15,       // open after 15 consecutive errors — transient transatlantic spikes shouldn't trip it
  PEER_CONFIRM_CIRCUIT_COOLDOWN_MS: 60_000, // half-open after 60s
  // Self-connectivity guard (self-connectivity.ts): what to do with a DOWN
  // when the peer call itself failed. All in memory, no Firestore.
  SELF_CONNECTIVITY_PROBE_TIMEOUT_MS: 3_000,  // per anchor TCP connect
  SELF_CONNECTIVITY_CACHE_MS: 5_000,          // reuse one anchor probe this long
  SELF_CONNECTIVITY_PROBE_INTERVAL_MS: 30_000, // background anchor probe, VPS runner only
  SELF_OFFLINE_HOLD_MS: 3 * 60_000,           // anchors must stay healthy this long to end a trouble period
  SELF_OFFLINE_MAX_DEFER_MS: 30 * 60_000,     // longest trouble period we believe before failing open
  PEER_OUTAGE_GRACE_MS: 2 * 60_000,           // per check: defer this long from its first deferral
  PEER_OUTAGE_GRACE_ENTRY_TTL_MS: 48 * 60 * 60_000, // drop a check from grace tracking when untouched this long
  PEER_OUTAGE_GRACE_MAX_ENTRIES: 50_000,      // hard bound on the grace tracking map
  PEER_SETTINGS_CACHE_TTL_MS: 30_000,       // Firestore flag cache TTL on the runner
  // Transactional email provider flag (system_settings/email_provider). Read on
  // every send, so it is cached; 30s matches the peer-settings TTL and the
  // runner's /admin/refresh-flags busts it instantly for an emergency rollback.
  EMAIL_PROVIDER_CACHE_TTL_MS: 30_000,
  
  // SUSPICIOUS PATTERN DETECTION
  MAX_SIMILAR_URLS_PER_USER: 50, // Max URLs with same domain per user
  MAX_SIMILAR_NAMES_PER_USER: 100, // Max checks with similar names per user
  
  // Failure tracking (cooldown system replaced with disable/enable)
  // INITIAL_FAILURE_COOLDOWN_MINUTES: 30, // DEPRECATED: Now using disable/enable system
  // MAX_FAILURE_COOLDOWN_HOURS: 6, // DEPRECATED: Now using disable/enable system  
  // COOLDOWN_MULTIPLIER: 1.5, // DEPRECATED: Now using disable/enable system
  
  // Dead site disable system
  DISABLE_AFTER_DAYS: 30, // Disable after 7 days of consistent failures
  AUTO_DISABLE_ENABLED: true, // Whether to automatically disable dead sites
  
  // Jitter to prevent phase locking with periodic failures (e.g., 2 up/2 down test endpoints)
  NEXT_CHECK_JITTER_RATIO: 0.2, // +/-20% jitter

  // Best-effort target metadata refresh cadence (DNS + GeoIP)
  // Geo data rarely changes; refresh monthly once a check has been enriched.
  // Checks whose last enrichment failed leave targetMetadataLastChecked unset,
  // so they retry on each scheduled run (daily).
  TARGET_METADATA_TTL_MS: 30 * 24 * 60 * 60 * 1000, // 30 days

  // Backoff between retries after a FAILED enrichment attempt. Without this,
  // checks whose geo lookup fails are retried on every daily run — which
  // turned into thousands of guaranteed-dead lookups per day while ipwho.is
  // 403-blocks Cloud Functions egress IPs.
  // TODO(geoip): stopgap — fix properly by switching GeoIP provider or
  // proxying lookups through the VPS static IP, then reconsider this backoff.
  TARGET_METADATA_FAILURE_BACKOFF_MS: 7 * 24 * 60 * 60 * 1000, // 7 days

  // DNS-only refresh cadence, deliberately independent of the geo TTL and the
  // geo failure backoff. A/AAAA records DO change (and users notice within
  // minutes via dnschecker), so targetIp must not inherit geo's 30-day TTL or
  // sit behind its 7-day failure backoff. Resolution is c-ares + cached, so a
  // daily sweep across all checks is nearly free. Under the scheduler's 24h
  // cadence anything below 24h means "every run"; 12h leaves room for drift.
  TARGET_DNS_TTL_MS: 12 * 60 * 60 * 1000, // 12 hours

  // SSL refresh cadence — adaptive based on daysUntilExpiry so renewals are
  // detected fast in the danger zone without wasting work on certs that aren't
  // close to expiring. See getSslRefreshIntervalMs below.
  SSL_REFRESH_INTERVAL_DEFAULT_MS: 7 * 24 * 60 * 60 * 1000, // 7 days when expiry > 35 days or unknown
  SSL_REFRESH_INTERVAL_MEDIUM_MS: 24 * 60 * 60 * 1000, // 1 day when 7-35 days to expiry (spans the 30-day warning edge)
  SSL_REFRESH_INTERVAL_URGENT_MS: 6 * 60 * 60 * 1000, // 6 hours when <=7 days to expiry (or already expired)
  
  // Immediate re-check configuration: when a non-UP status is detected, schedule a quick re-check
  // to verify if it was a transient glitch before alerting
  IMMEDIATE_RECHECK_DELAY_MS: 30 * 1000, // 30 seconds - quick verification for transient issues
  IMMEDIATE_RECHECK_WINDOW_MS: 5 * 60 * 1000, // 5 minutes - avoid repeated rechecks
  // Down confirmation: require multiple consecutive failures in a short window
  DOWN_CONFIRMATION_ATTEMPTS: 3, // 1 initial + 2 confirmation checks
  DOWN_CONFIRMATION_WINDOW_MS: 5 * 60 * 1000, // 5 minutes to confirm down

  // Post-deploy DNS grace: after deploy_mode lifts, the dispatcher resumes
  // and saturates the local DNS resolver (250 concurrent checks all hitting
  // DNS at once → c-ares queue overflow → 30s timeouts on healthy targets).
  // Within this window, "DNS timeout" / "DNS query failed" errors do not
  // count toward consecutiveFailures — the probe is treated as if it never
  // happened. Real DNS issues with the user's domain still alert after the
  // window expires.
  DNS_GRACE_AFTER_DEPLOY_MS: 5 * 60 * 1000, // 5 minutes

  // TCP light-check configuration (Step 9: Alternating TCP Light Checks)
  // Free-tier only: every Nth consecutive success does a full HTTP check; others are TCP-only.
  // TCP light-check is disabled for all vps- regions.
  // Set to 1 to disable (every check is full). Set to 2 for every-other, 3 for every-third.
  FULL_CHECK_EVERY_N: 2,
  TCP_LIGHT_CHECK_TIMEOUT_MS: 5_000,

  get CHECK_INTERVAL_MS() {
    return this.CHECK_INTERVAL_MINUTES * 60 * 1000;
  },
  
  // Compute the next check time in ms with jitter applied to avoid consistently hitting the same minute offset
  getNextCheckAtMs(baseMinutes: number, now: number = Date.now()): number {
    // Support fractional minutes (e.g. 0.25 = 15 seconds for Agency tier)
    const minutes = Math.max(MIN_INTERVAL_FLOOR_MINUTES, baseMinutes || this.CHECK_INTERVAL_MINUTES);
    const baseMs = Math.round(minutes * 60 * 1000);
    // Sub-minute checks: cap jitter at ±1s to keep timing tight
    const jitterWindow = baseMs < 60_000
      ? Math.min(1000, Math.floor(baseMs * 0.05))
      : Math.floor(baseMs * this.NEXT_CHECK_JITTER_RATIO);
    const jitter = jitterWindow > 0 ? (Math.floor(Math.random() * (2 * jitterWindow + 1)) - jitterWindow) : 0;
    const candidate = now + baseMs + jitter;
    // Ensure we don't schedule too soon; enforce a small floor to prevent hot-looping
    const minDelay = Math.min(30 * 1000, Math.floor(baseMs * 0.1));
    return Math.max(candidate, now + minDelay);
  },
  
  // Concurrency defaults (Cloud Functions). The VPS overrides these via
  // MAX_CONCURRENT_CHECKS_OVERRIDE in its .env to use the full hardware.
  get MAX_CONCURRENT_CHECKS() {
    const override = Number(process.env.MAX_CONCURRENT_CHECKS_OVERRIDE);
    return override > 0 ? override : 75;
  },

  // NEW: Performance optimization methods
  get OPTIMIZED_BATCH_SIZE() {
    const override = Number(process.env.BATCH_SIZE_OVERRIDE);
    return override > 0 ? override : 250;
  },

  get HYPER_CONCURRENT_CHECKS() {
    const override = Number(process.env.MAX_CONCURRENT_CHECKS_OVERRIDE);
    return override > 0 ? override : 75;
  },

  // Adaptive SSL refresh interval. Refresh more aggressively as a cert nears
  // expiry so renewals are picked up quickly (and stop firing "expires soon"
  // alerts within hours of renewal, not days).
  getSslRefreshIntervalMs(cert: { daysUntilExpiry?: number; valid?: boolean; error?: string } | undefined): number {
    if (!cert) return this.SSL_REFRESH_INTERVAL_DEFAULT_MS;
    // An invalid/errored stored observation must never sit on the 7-day
    // default cadence: a probe that happened to hit a host mid-reboot would
    // otherwise show "SSL broken" for a week with no user-facing way to
    // force a re-check. Retry on the urgent cadence until it resolves.
    if (cert.valid === false || cert.error) return this.SSL_REFRESH_INTERVAL_URGENT_MS;
    const daysUntilExpiry = cert.daysUntilExpiry;
    if (daysUntilExpiry === undefined) return this.SSL_REFRESH_INTERVAL_DEFAULT_MS;
    if (daysUntilExpiry <= 7) return this.SSL_REFRESH_INTERVAL_URGENT_MS;
    // Refresh daily from a few days ABOVE the 30-day warning threshold so the
    // ok->warning crossing is observed within ~1 day of it actually happening,
    // and ssl_warning fires near 30 days out rather than ~3 weeks late (a 7-day
    // interval starting at exactly 30 would first re-read the cert at ~23 days).
    if (daysUntilExpiry <= 35) return this.SSL_REFRESH_INTERVAL_MEDIUM_MS;
    return this.SSL_REFRESH_INTERVAL_DEFAULT_MS;
  },

  // Per-check timeout. Sub-minute checks (Nano 30s, Pro 15s intervals) are
  // clamped to 70% of the interval so a check finishes before the next is due.
  getCheckTimeout(website: { checkFrequency?: number }): number {
    if (typeof website.checkFrequency === 'number' && website.checkFrequency < 1) {
      const intervalMs = Math.round(website.checkFrequency * 60 * 1000);
      return Math.min(this.HTTP_TIMEOUT_MS, Math.floor(intervalMs * 0.7));
    }
    return this.HTTP_TIMEOUT_MS;
  },

  // Dynamic concurrency based on current load.
  // Cloud Functions default: 25 / 75 / 75 tiers.
  // VPS override: scales up to MAX_CONCURRENT_CHECKS (set via env).
  getDynamicConcurrency(websiteCount: number): number {
    const max = this.MAX_CONCURRENT_CHECKS;
    if (websiteCount > 1000) {
      return max;
    } else if (websiteCount > 100) {
      return Math.min(max, 75);
    } else {
      return Math.min(max, 25);
    }
  },
  
  // SPAM PROTECTION HELPER FUNCTIONS
  
  // Validate URL for spam protection
  validateUrl(url: string, type?: 'website' | 'rest_endpoint' | 'rest' | 'api' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain'): { valid: boolean; reason?: string } {
    // Heartbeat and domain-only checks use synthetic URLs constructed by the
    // backend; the user-supplied input has already been validated by then.
    if (type === 'heartbeat' || type === 'domain') {
      return { valid: true };
    }

    // DNS checks use bare domains, not URLs
    if (type === 'dns') {
      if (url.length < 3) {
        return { valid: false, reason: 'Domain too short' };
      }
      if (url.length > 253) {
        return { valid: false, reason: 'Domain too long (max 253 characters)' };
      }
      if (/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/.test(url)) {
        const hostname = url.toLowerCase();
        const isBlocked = this.BLOCKED_DOMAINS.some(blocked =>
          hostname === blocked || hostname.endsWith(`.${blocked}`)
        );
        if (isBlocked) return { valid: false, reason: 'Domain is blocked' };
        return { valid: true };
      }
      return { valid: false, reason: 'Invalid domain format. Use a bare domain like "example.com" (no protocol)' };
    }

    // Ping and WebSocket checks have relaxed length requirements
    const minLength = type === 'ping' || type === 'websocket' ? 8 : this.MIN_URL_LENGTH;
    if (url.length < minLength) {
      return { valid: false, reason: `URL too short (minimum ${minLength} characters)` };
    }

    if (url.length > this.MAX_URL_LENGTH) {
      return { valid: false, reason: `URL too long (maximum ${this.MAX_URL_LENGTH} characters)` };
    }

    // Check protocol
    const normalizedType = type === 'tcp' || type === 'udp' || type === 'ping' || type === 'websocket' ? type : 'http';
    const allowedProtocols =
      normalizedType === 'tcp'
        ? this.ALLOWED_PROTOCOLS_TCP
        : normalizedType === 'udp'
          ? this.ALLOWED_PROTOCOLS_UDP
          : normalizedType === 'ping'
            ? this.ALLOWED_PROTOCOLS_PING
            : normalizedType === 'websocket'
              ? this.ALLOWED_PROTOCOLS_WEBSOCKET
              : this.ALLOWED_PROTOCOLS_HTTP;
    const hasValidProtocol = allowedProtocols.some(protocol =>
      url.toLowerCase().startsWith(protocol)
    );
    if (!hasValidProtocol) {
      const allowedLabel =
        normalizedType === 'tcp'
          ? 'Only TCP (tcp://) endpoints are allowed'
          : normalizedType === 'udp'
            ? 'Only UDP (udp://) endpoints are allowed'
            : normalizedType === 'ping'
              ? 'Only ICMP Ping (ping://) targets are allowed'
              : normalizedType === 'websocket'
                ? 'Only WebSocket (ws:// or wss://) endpoints are allowed'
                : 'Only HTTP and HTTPS protocols are allowed';
      return { valid: false, reason: allowedLabel };
    }

    // Check for blocked domains
    try {
      const urlObj = new URL(url);
      const hostname = urlObj.hostname.toLowerCase();

      if ((type === 'tcp' || type === 'udp') && !urlObj.port) {
        return { valid: false, reason: 'TCP/UDP checks require an explicit port' };
      }
      
      const isBlocked = this.BLOCKED_DOMAINS.some(blocked => 
        hostname === blocked || hostname.endsWith(`.${blocked}`)
      );
      
      if (isBlocked) {
        return { valid: false, reason: 'This domain is not allowed for monitoring' };
      }
      
      // Check for suspicious patterns
      if (hostname.includes('localhost') || hostname.includes('127.0.0.1')) {
        return { valid: false, reason: 'Local addresses are not allowed' };
      }
      
      // IP literals: allow only public addresses. Hostnames are judged at
      // probe time by what they resolve to (see ssrf-guard.ts).
      const literal = normalizeIpLiteral(hostname);
      if (isIP(literal) && reservedAddressReason(literal)) {
        return { valid: false, reason: 'Private and local IP addresses are not allowed' };
      }
      
    } catch {
      return { valid: false, reason: 'Invalid URL format' };
    }
    
    return { valid: true };
  },
  
  // Check for suspicious patterns in user's checks
  detectSuspiciousPatterns(checks: Array<{ url: string; name: string }>, newUrl: string, newName: string): { suspicious: boolean; reason?: string } {
    try {
      const newUrlObj = new URL(newUrl);
      const newDomain = newUrlObj.hostname.toLowerCase();
      
      // Count checks with same domain
      const sameDomainCount = checks.filter(check => {
        try {
          const checkUrlObj = new URL(check.url);
          return checkUrlObj.hostname.toLowerCase() === newDomain;
        } catch {
          return false;
        }
      }).length;
      
      if (sameDomainCount >= this.MAX_SIMILAR_URLS_PER_USER) {
        return { 
          suspicious: true, 
          reason: `Too many checks for the same domain (${sameDomainCount}/${this.MAX_SIMILAR_URLS_PER_USER})` 
        };
      }
      
      // Check for similar names (basic similarity check)
      const similarNameCount = checks.filter(check => {
        const similarity = this.calculateNameSimilarity(check.name, newName);
        return similarity > 0.8; // 80% similarity threshold
      }).length;
      
      if (similarNameCount >= this.MAX_SIMILAR_NAMES_PER_USER) {
        return { 
          suspicious: true, 
          reason: `Too many checks with similar names (${similarNameCount}/${this.MAX_SIMILAR_NAMES_PER_USER})` 
        };
      }
      
      return { suspicious: false };
    } catch {
      return { suspicious: false };
    }
  },
  
  // Calculate similarity between two strings (simple implementation)
  calculateNameSimilarity(str1: string, str2: string): number {
    const s1 = str1.toLowerCase().replace(/[^a-z0-9]/g, '');
    const s2 = str2.toLowerCase().replace(/[^a-z0-9]/g, '');
    
    if (s1 === s2) return 1.0;
    if (s1.length === 0 || s2.length === 0) return 0.0;
    
    const longer = s1.length > s2.length ? s1 : s2;
    const shorter = s1.length > s2.length ? s2 : s1;
    
    const distance = this.levenshteinDistance(longer, shorter);
    return 1 - (distance / longer.length);
  },
  
  // Levenshtein distance calculation
  levenshteinDistance(str1: string, str2: string): number {
    const matrix = [];
    
    for (let i = 0; i <= str2.length; i++) {
      matrix[i] = [i];
    }
    
    for (let j = 0; j <= str1.length; j++) {
      matrix[0][j] = j;
    }
    
    for (let i = 1; i <= str2.length; i++) {
      for (let j = 1; j <= str1.length; j++) {
        if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j - 1] + 1,
            matrix[i][j - 1] + 1,
            matrix[i - 1][j] + 1
          );
        }
      }
    }
    
    return matrix[str2.length][str1.length];
  },
  
  // Smart batch sizing based on website count.
  // VPS can override via BATCH_SIZE_OVERRIDE env var.
  getOptimalBatchSize(websiteCount: number): number {
    const maxBatch = this.OPTIMIZED_BATCH_SIZE;
    if (websiteCount > 2000) {
      return maxBatch;
    } else if (websiteCount > 500) {
      return Math.min(maxBatch, this.BATCH_SIZE);
    } else {
      return Math.min(maxBatch, 75);
    }
  },
  
  // ---------------------------------------------------------------------------
  // Tier-based helpers — all read from TIER_LIMITS (see top of file).
  // ---------------------------------------------------------------------------

  // Full limit row for a tier. Prefer this when a caller needs several limits at
  // once (e.g. plan enforcement) instead of calling five separate helpers.
  getTierLimits(tier: Tier): (typeof TIER_LIMITS)[Tier] {
    return TIER_LIMITS[tier];
  },

  getEmailBudgetMaxPerWindowForTier(tier: Tier): number {
    return TIER_LIMITS[tier].emailHourly;
  },

  getEmailMonthlyBudgetMaxPerWindowForTier(tier: Tier): number {
    return TIER_LIMITS[tier].emailMonthly;
  },

  getSmsBudgetMaxPerWindowForTier(tier: Tier): number {
    return TIER_LIMITS[tier].smsHourly;
  },

  getSmsMonthlyBudgetMaxPerWindowForTier(tier: Tier): number {
    return TIER_LIMITS[tier].smsMonthly;
  },

  // Get max checks allowed for a given tier.
  getMaxChecksForTier(tier: Tier): number {
    return TIER_LIMITS[tier].maxChecks;
  },

  /**
   * Cheapest tier above `tier` whose allowance for `dimension` is strictly
   * larger, or null when `tier` already has the most. Build upsell copy from
   * this instead of naming a tier inline — hardcoded "upgrade to Nano for
   * 1,000" strings are how the app ended up advertising caps the backend never
   * honoured. Mirrors `nextTierWithMore` in src/lib/subscription.ts.
   */
  nextTierWithMore(
    tier: Tier,
    dimension: 'maxChecks' | 'maxWebhooks' | 'maxApiKeys' | 'maxStatusPages'
      | 'emailMonthly' | 'emailHourly' | 'smsMonthly' | 'retentionDays',
  ): { tier: Tier; name: string; max: number } | null {
    const ladder: Tier[] = ['free', 'indie', 'nano', 'pro'];
    const current = TIER_LIMITS[tier][dimension];
    for (const candidate of ladder.slice(ladder.indexOf(tier) + 1)) {
      const max = TIER_LIMITS[candidate][dimension];
      if (max > current) return { tier: candidate, name: TIER_DISPLAY_NAMES[candidate], max };
    }
    return null;
  },

  // Get max webhooks allowed for a given tier
  getMaxWebhooksForTier(tier: Tier): number {
    return TIER_LIMITS[tier].maxWebhooks;
  },

  // Get max API keys allowed for a given tier
  getMaxApiKeysForTier(tier: Tier): number {
    return TIER_LIMITS[tier].maxApiKeys;
  },

  // Get data retention in days for a given tier
  getHistoryRetentionDaysForTier(tier: Tier): number {
    return TIER_LIMITS[tier].retentionDays;
  },

  // The longest history any tier keeps. Partition expiry on the history tables
  // uses this, so it can never cut a tier short.
  getMaxHistoryRetentionDays(): number {
    return Math.max(...Object.values(TIER_LIMITS).map((t) => t.retentionDays));
  },

  // Get minimum check interval in minutes for a given tier
  getMinCheckIntervalMinutesForTier(tier: Tier): number {
    return TIER_LIMITS[tier].minCheckIntervalMinutes;
  },

  // DNS monitoring availability + minimum interval.
  // Free: 0 (not allowed). Indie/Nano: 5 min. Pro: 1 min.
  // DNS queries are far more expensive than an HTTP probe, so a tier's general
  // check interval deliberately does NOT carry over here — Nano probes HTTP at
  // 30s but DNS at 5min.
  getMinDnsCheckIntervalMinutesForTier(tier: Tier): number {
    if (tier === 'free') return 0;
    if (tier === 'indie' || tier === 'nano') return this.MIN_DNS_CHECK_INTERVAL_MINUTES_NANO;
    return this.MIN_DNS_CHECK_INTERVAL_MINUTES_PAID_FAST;
  },

  // Get minimum check interval in seconds for a given tier (for frontend compatibility)
  getMinCheckIntervalSecondsForTier(tier: Tier): number {
    return this.getMinCheckIntervalMinutesForTier(tier) * 60;
  },

  // Validate check frequency (in minutes) against tier limits
  validateCheckFrequencyForTier(frequencyMinutes: number, tier: Tier): { valid: boolean; reason?: string; minAllowed?: number } {
    const minMinutes = this.getMinCheckIntervalMinutesForTier(tier);
    if (frequencyMinutes < minMinutes) {
      const minLabel = minMinutes < 1 ? `${minMinutes * 60} seconds` : `${minMinutes} minutes`;
      return {
        valid: false,
        reason: `Check interval too short for your plan. Minimum allowed: ${minLabel}`,
        minAllowed: minMinutes
      };
    }
    return { valid: true };
  },
  
  // DEPRECATED: Cooldown system replaced with disable/enable system
  // getFailureCooldownMs method removed - websites are now auto-disabled instead of put in cooldown
  
  // Check if a website should be disabled due to extended downtime
  shouldDisableWebsite(website: { consecutiveFailures: number; lastFailureTime?: number | null; disabled?: boolean }): boolean {
    if (!this.AUTO_DISABLE_ENABLED || website.disabled) {
      return false;
    }
    
    const now = Date.now();
    const consecutiveFailures = Number(website.consecutiveFailures || 0);
    const hasFailureStreak = consecutiveFailures > 0;
    const daysSinceFirstFailure = hasFailureStreak && website.lastFailureTime
      ? (now - website.lastFailureTime) / (24 * 60 * 60 * 1000)
      : 0;
    
    // Disable if downtime persists long enough
    return hasFailureStreak && daysSinceFirstFailure >= this.DISABLE_AFTER_DAYS;
  }
};

 
