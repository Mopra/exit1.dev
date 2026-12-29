import type { ResponseValidation } from '../types';
// Shared API types for all Exit1 clients
// This file should be kept in sync across all projects (web, CLI, native apps)

// Core website monitoring types
export interface Website {
  id: string;
  url: string;
  name: string;
  userId: string;
  status: 'online' | 'offline' | 'unknown' | 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN' | 'disabled';
  lastChecked: number;
  lastStatusCode?: number;
  responseTime?: number;
  responseTimeLimit?: number; // Maximum acceptable response time in milliseconds
  lastError?: string;
  downtimeCount: number;
  lastDowntime?: number;
  createdAt: number;
  updatedAt: number;
  detailedStatus?: 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN';
  
  // Cost optimization fields
  checkFrequency: number; // minutes between checks
  consecutiveFailures: number; // track consecutive failures
  lastFailureTime?: number; // when to resume checking after failures
  userTier: 'free' | 'indie' | 'nano' | 'pro'; // user subscription tier
  
  // Dead site management
  disabled?: boolean; // permanently disabled due to extended downtime
  disabledAt?: number; // when the site was disabled
  disabledReason?: string; // reason for disabling (e.g., "Extended downtime")
  
  // Ordering
  orderIndex?: number; // For custom ordering
  
  // Nano feature: user-defined grouping for large check lists
  folder?: string | null;
  // Admin-only: surface this check as a public uptime landing page (exit1.dev/status).
  public?: boolean;
  publicSlug?: string;

  // NEW FIELDS for REST endpoint monitoring
  type?: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect'; // Type of monitoring target
  httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'; // HTTP method for REST endpoints
  expectedStatusCodes?: number[]; // Expected status codes (e.g., [200, 201] for success)
  requestHeaders?: { [key: string]: string }; // Custom headers for REST requests
  requestBody?: string; // JSON string for POST/PUT requests
  cacheControlNoCache?: boolean;
  ignoreSslErrors?: boolean;
  responseValidation?: ResponseValidation;
  
  // NEW FIELDS for SSL certificate validation
  sslCertificate?: {
    valid: boolean;
    issuer?: string;
    subject?: string;
    validFrom?: number; // timestamp
    validTo?: number; // timestamp
    daysUntilExpiry?: number;
    lastChecked?: number;
    error?: string;
  };
  
  // Number of ICMP packets to send per ping check (1-5). Default: 3.
  pingPackets?: number;

  // Per-check scheduling
  nextCheckAt?: number; // timestamp when this check should next run
}

// Check history data structure for 24-hour tracking
export interface CheckHistory {
  id: string;
  websiteId: string;
  userId: string;
  timestamp: number;
  status: 'online' | 'offline' | 'unknown' | 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN' | 'disabled';
  responseTime?: number;
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  totalChecks?: number;
  issueCount?: number;
  statusCode?: number;
  error?: string;
  detailedStatus?: 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN';
  createdAt: number;

  // Target metadata (best-effort)
  targetHostname?: string;
  targetIp?: string;
  targetIpsJson?: string;
  targetIpFamily?: number;
  targetCountry?: string;
  targetRegion?: string;
  targetCity?: string;
  targetLatitude?: number;
  targetLongitude?: number;
  targetAsn?: string;
  targetOrg?: string;
  targetIsp?: string;
  pingTtl?: number;
  pingPacketLoss?: number; // percentage 0-100
  cdnProvider?: string;
  edgePop?: string;
  edgeRayId?: string;
  edgeHeadersJson?: string;
  redirectLocation?: string;
  // Body snippet persisted when content validation failed ("what the checker saw")
  responseBodySample?: string;

  // Multi-region (Phase 1 + Phase 2)
  region?: string;
  peerRegion?: string;
  peerStatus?: 'online' | 'offline';
  peerResponseTime?: number;
  peerStatusCode?: number;
  peerCheckedAt?: number;
  peerReachable?: boolean;
  // Confirmation/alert audit (see BigQueryCheckHistory in functions/src/bigquery.ts).
  confirmed?: boolean;
  alertSent?: boolean;
}

export interface LogNote {
  id: string;
  logId: string;
  websiteId: string;
  message: string;
  createdAt: number;
  updatedAt: number;
}

export interface ManualLogEntry {
  id: string;
  websiteId: string;
  message: string;
  status: WebsiteStatus;
  timestamp: number;
  createdAt: number;
  updatedAt: number;
  type?: 'maintenance_start' | 'maintenance_end';
  duration?: number;
}

export interface ReportIncidentInterval {
  startedAt: number;
  endedAt: number;
}

export interface ReportResponseTimeBucket {
  bucketStart: number;
  avgResponseTime: number;
  sampleCount: number;
}

export interface ReportMetrics {
  stats: {
    totalChecks: number;
    onlineChecks: number;
    offlineChecks: number;
    uptimePercentage: number;
    totalDurationMs: number;
    onlineDurationMs: number;
    offlineDurationMs: number;
    responseSampleCount: number;
    avgResponseTime: number;
    minResponseTime: number;
    maxResponseTime: number;
  };
  incidents: ReportIncidentInterval[];
  responseTimeBuckets: ReportResponseTimeBucket[];
  bucketSizeMs: number;
}



// User data structure
export interface User {
  uid: string;
  email: string;
  displayName?: string;
  createdAt: number;
  updatedAt: number;
}

export interface OrganizationBillingAddress {
  line1?: string;
  line2?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface OrganizationBillingProfile {
  companyName?: string;
  legalName?: string;
  email?: string;
  phone?: string;
  taxId?: string;
  taxIdLabel?: string;
  address?: OrganizationBillingAddress;
  customFields?: Record<string, string>;
}

// Webhook notification settings
export interface WebhookSettings {
  id: string;
  userId: string;
  url: string;
  name: string;
  enabled: boolean;
  events: WebhookEvent[];
  checkFilter?: WebhookCheckFilter;
  secret?: string;
  headers?: { [key: string]: string };
  webhookType?: 'slack' | 'discord' | 'teams' | 'pumble' | 'pagerduty' | 'opsgenie' | 'pushover' | 'telegram' | 'generic';
  createdAt: number;
  updatedAt: number;
  // Health tracking
  lastDeliveryStatus?: 'success' | 'failed' | 'permanent_failure';
  lastDeliveryAt?: number;
  lastError?: string;
  lastErrorAt?: number;
  permanentFailureNotifiedAt?: number; // Track when we last sent an email about permanent failure
  exhaustedRetryCount?: number; // Circuit breaker: consecutive deliveries that exhausted all retries
  disabledReason?: string | null;
}

// Test webhook result
export interface TestResult {
  success: boolean;
  message?: string;
  statusCode?: number;
  responseTime?: number;
}

// Webhook event types
export type WebhookEvent = 'website_down' | 'website_up' | 'website_error' | 'ssl_error' | 'ssl_warning' | 'domain_expiring' | 'domain_expired' | 'domain_renewed';

export type WebhookCheckFilter = {
  mode: 'all' | 'include';
  checkIds?: string[];
  folderPaths?: string[];
};

// Outbound webhook payload: intentionally NOT defined here. It is a backend wire
// contract owned by `functions/src/types.ts` and delivered to customer endpoints —
// the browser never receives one. An unused duplicate lived here and drifted out of
// sync with the real payload (it declared `lastError` where the sender emits
// `error`), so it was removed rather than kept in sync. Public docs:
// https://docs.exit1.dev/alerting/webhook-alerts

// Email notification settings
export interface EmailSettings {
  userId: string;
  enabled: boolean;
  recipient?: string; // @deprecated - use recipients array instead
  recipients?: string[]; // destination email addresses
  events: WebhookEvent[];
  /** @deprecated No longer used — flap suppression is handled per-check by the Down-confirmation gate. */
  minConsecutiveEvents?: number;
  perCheck?: {
    [checkId: string]: {
      enabled?: boolean;
      events?: WebhookEvent[];
      recipients?: string[];
    };
  };
  perFolder?: {
    [folderPath: string]: {
      enabled?: boolean;
      events?: WebhookEvent[];
      recipients?: string[];
    };
  };
  checkFilter?: { mode: 'all' | 'include'; defaultEvents?: WebhookEvent[] };
  createdAt: number;
  updatedAt: number;
}

// SMS notification settings
export interface SmsSettings {
  userId: string;
  enabled: boolean;
  recipient?: string; // @deprecated - use recipients array instead
  recipients?: string[]; // destination phone numbers (E.164)
  whatsappRecipients?: string[]; // WhatsApp destination numbers (E.164)
  whatsappOptInAt?: number; // ms timestamp of the user's WhatsApp consent
  events: WebhookEvent[];
  /** @deprecated No longer used. Flap suppression is handled per-check by the Down-confirmation gate. */
  minConsecutiveEvents?: number;
  perCheck?: {
    [checkId: string]: {
      enabled?: boolean;
      events?: WebhookEvent[];
    };
  };
  checkFilter?: { mode: 'all' | 'include'; defaultEvents?: WebhookEvent[] };
  createdAt: number;
  updatedAt: number;
}

// API Response types
export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  /** The callable's error code, like functions/permission-denied. */
  code?: string;
  message?: string;
}

// Website API types
export interface AddWebsiteRequest {
  url: string;
  name?: string;
  checkFrequency?: number; // in minutes, default 5
  responseTimeLimit?: number | null;
  downConfirmationAttempts?: number;
  cacheControlNoCache?: boolean;
  ignoreSslErrors?: boolean;
  type?: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain';
  httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  expectedStatusCodes?: number[];
  requestHeaders?: { [key: string]: string };
  requestBody?: string;
  responseValidation?: ResponseValidation;
  redirectValidation?: {
    expectedTarget: string;
    matchMode: 'contains' | 'exact';
  };
  pingPackets?: number;
  timezone?: string | null;
  dnsRecordTypes?: string[];
  // P1 (critical) … P5 (minimal) importance — caps integration alert priority.
  severity?: 1 | 2 | 3 | 4 | 5 | null;
  runImmediately?: boolean;
}

export interface UpdateWebsiteRequest {
  id: string;
  url: string;
  name: string;
  checkFrequency?: number;
  responseTimeLimit?: number | null;
  immediateRecheckEnabled?: boolean;
  downConfirmationAttempts?: number;
  type?: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain';
  httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  expectedStatusCodes?: number[];
  requestHeaders?: { [key: string]: string };
  requestBody?: string;
  cacheControlNoCache?: boolean;
  ignoreSslErrors?: boolean;
  responseValidation?: ResponseValidation;
  redirectValidation?: {
    expectedTarget: string;
    matchMode: 'contains' | 'exact';
  };
  pingPackets?: number;
  timezone?: string | null;
  checkRegionOverride?: 'us-central1' | 'europe-west1' | 'asia-southeast1' | 'vps-eu-1' | 'vps-us-1' | null;
  dnsRecordTypes?: string[];
  // P1 (critical) … P5 (minimal) importance — caps integration alert priority.
  // null clears back to "use default priority".
  severity?: 1 | 2 | 3 | 4 | 5 | null;
  // Admin-only: surface the check as a public uptime landing page (exit1.dev/status).
  public?: boolean;
  publicSlug?: string | null;
}

export interface ToggleWebsiteStatusRequest {
  id: string;
  disabled: boolean;
  reason?: string;
}

export interface ManualCheckRequest {
  websiteId: string;
}

export interface ManualCheckResponse {
  status: string;
  lastChecked: number;
}

// Check History API types
export interface GetCheckHistoryRequest {
  websiteId: string;
}

// Webhook API types
export interface SaveWebhookRequest {
  url: string;
  name: string;
  events: WebhookEvent[];
  checkFilter?: WebhookCheckFilter;
  secret?: string;
  headers?: Record<string, string>;
}

export interface UpdateWebhookRequest {
  id: string;
  url?: string;
  name?: string;
  events?: WebhookEvent[];
  checkFilter?: WebhookCheckFilter;
  enabled?: boolean;
  secret?: string;
  headers?: Record<string, string>;
}

export interface TestWebhookResponse {
  status: number;
  statusText: string;
  message: string;
}

// System API types
export interface SystemStatus {
  recentErrors: Array<{
    id: string;
    website: string;
    error: string;
    timestamp: number;
    status: string;
  }>;
  systemInfo: {
    uptime: number;
    memory: NodeJS.MemoryUsage;
    timestamp: number;
    version: string;
    platform: string;
  };
  services: {
    firestore: boolean;
    functions: boolean;
  };
}





// User tier types
export type UserTier = 'free' | 'indie' | 'nano' | 'pro';

export interface UserLimits {
  maxWebsites: number;
  maxWebhooks: number;
  checkIntervalMinutes: number;
}

// Configuration types
export interface ApiConfig {
  projectId: string;
  region: string;
  apiVersion: string;
}

// Error types
export interface ApiError {
  code: string;
  message: string;
  details?: any;
}

// Common API error codes
export const API_ERROR_CODES = {
  AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED',
  INVALID_URL: 'INVALID_URL',
  WEBSITE_NOT_FOUND: 'WEBSITE_NOT_FOUND',
  INSUFFICIENT_PERMISSIONS: 'INSUFFICIENT_PERMISSIONS',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  DUPLICATE_ENTRY: 'DUPLICATE_ENTRY',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ApiErrorCode = typeof API_ERROR_CODES[keyof typeof API_ERROR_CODES];

// Utility types
export type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
export type RequiredFields<T, K extends keyof T> = T & { [P in K]-?: T[P] };

// Status types
export type WebsiteStatus = 'online' | 'offline' | 'unknown' | 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN' | 'disabled';
export type CheckStatus = 'pending' | 'checking' | 'completed' | 'failed';

// Event types for real-time updates
export interface WebsiteStatusChangeEvent {
  websiteId: string;
  websiteName: string;
  oldStatus: WebsiteStatus;
  newStatus: WebsiteStatus;
  timestamp: number;
}

export interface WebsiteUpdateEvent {
  websiteId: string;
  changes: Partial<Website>;
  timestamp: number;
}

// Pagination types
export interface PaginationParams {
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

// Filter types
export interface WebsiteFilters {
  status?: WebsiteStatus;
  disabled?: boolean;
  search?: string;
  createdAfter?: number;
  createdBefore?: number;
}

export interface WebhookFilters {
  enabled?: boolean;
  events?: WebhookEvent[];
  search?: string;
}

// API Key types
export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  last4: string;
  enabled: boolean;
  disabledReason?: string | null;
  createdAt: number;
  lastUsedAt?: number | null;
  scopes?: string[];
  /** ms epoch the key stops working; null = never. */
  expiresAt?: number | null;
  /** null = every check. */
  access?: ApiKeyAccess | null;
  /** Who created the key; null on keys made before team accounts. */
  createdByUid: string | null;
  /** False when the caller may not revoke or delete this key. */
  canManage: boolean;
}

/** Checks and folders (subfolders included) a restricted key may use. */
export interface ApiKeyAccess {
  checkIds: string[];
  folders: string[];
}

export interface CreateApiKeyOptions {
  scopes?: string[];
  expiresInSeconds?: number | null;
  access?: ApiKeyAccess | null;
}

export interface CreateApiKeyResponse {
  id: string;
  key: string; // plaintext (shown once)
  name: string;
  prefix: string;
  last4: string;
  createdAt: number;
  expiresAt?: number | null;
  access?: ApiKeyAccess | null;
}

// MCP / agent connection types

/** A pending OAuth authorization from an MCP client, as shown on the consent screen. */
export interface McpAuthorizationRequest {
  clientName: string;
  /**
   * Domain that published the client's metadata document (CIMD), e.g. "claude.ai".
   * Null for dynamically registered clients, whose name is self-asserted.
   */
  clientHost: string | null;
  scopes: string[];
  /** Host of the callback URL, e.g. "localhost:33418" — shown so the user can sanity-check it. */
  redirectHost: string;
  expiresAt: number;
}

/** An account an AI agent created, as shown to the person claiming it. */
export type AgentClaim =
  | { status: "none" }
  | {
      status: "unclaimed" | "claimed";
      agentName: string;
      email: string;
      checkCount: number;
      createdAt: number;
      /** Where the agent pointed alerts, so the owner sees it before deciding. */
      emailRecipients: string[];
      webhookHosts: string[];
    };

/** An AI tool the user has connected and granted access to. */
/** A public monitor (exit1.dev/status/<slug>) the user follows for alerts. */
export interface PublicMonitorFollow {
  checkId: string;
  slug: string;
  name: string;
  host: string;
  status: string;
  uptime30d: number | null;
  createdAt: number;
}

export interface McpConnection {
  clientId: string;
  clientName: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
}


// Transactional email provider switch (admin only)

export type EmailProviderName = 'resend' | 'day3';

/** Send sites are grouped so the migration can ramp one blast radius at a time. */
export type EmailProviderCategory = 'internal' | 'test' | 'lifecycle' | 'account' | 'alerts';

/** Payload for `setEmailProvider`; mirrors system_settings/email_provider. */
export interface EmailProviderSettingsInput {
  /** Default for any category without an explicit override. */
  provider: EmailProviderName;
  categories?: Partial<Record<EmailProviderCategory, EmailProviderName>>;
  /** 0-100. Ramps Day3 within categories still resolving to Resend. */
  canaryPercent?: number;
  /** Retry a failed Day3 send through Resend. Defaults to true. */
  fallbackToResend?: boolean;
}

/** The stored doc, as read back from Firestore. */
export interface EmailProviderSettingsDoc extends EmailProviderSettingsInput {
  updatedAt?: number;
  updatedBy?: string;
}


// Alert coverage and activation lifecycle (admin only)

/** One cohort's coverage: how many have a working alert path. */
export interface AlertCoverageBucket {
  users: number;
  covered: number;
}

/**
 * Output of `getAlertCoverageReport`. Computed with the real delivery gate, so
 * `usersCovered` is who would genuinely receive a down email, not who has an
 * address saved. Those numbers differ by a lot: most saved settings documents are
 * in 'Selected only' mode and deliver nothing.
 */
export interface AlertCoverageReport {
  usersWithEnabledChecks: number;
  usersCovered: number;
  usersUncovered: number;
  enabledChecks: number;
  emailCoveredChecks: number;
  /** Check owners with no `users` document; excluded from the rows above. */
  orphanCheckOwners: number;
  /** Settings documents that lost at least one bounced address before evaluation. */
  suppressionsApplied: number;
  byCohort: {
    onboardedPaid: AlertCoverageBucket;
    onboardedFree: AlertCoverageBucket;
    preOnboarding: AlertCoverageBucket;
  };
}

/** Output of `notifyUsersWithoutAlertChannel`. On a dry run `sent` is the count it would have sent. */
export interface NoChannelNotifyResult {
  dryRun: boolean;
  candidates: number;
  sent: number;
  skippedAlreadyNotified: number;
  skippedTooNew: number;
  skippedSuppressed: number;
  skippedNoEmail: number;
  failed: number;
  /** Provider accepted the message but the stamp write failed. Check logs before re-running. */
  stampFailed: number;
  /** The run stopped at its time budget with candidates left. */
  truncated: boolean;
  coverage: Omit<AlertCoverageReport, 'byCohort' | 'orphanCheckOwners' | 'suppressionsApplied'>;
  sampleUserIds: string[];
}

/** Output of `runLifecycleSweep`. */
export interface LifecycleSweepResult {
  dryRun: boolean;
  usersExamined: number;
  firstIncidentEvents: number;
  firstIncidentStampedSilently: number;
  /** No-alert-channel notices actually mailed. Capped per run, so a backlog drains over days. */
  noChannelNotices: number;
  /** Notices the provider rejected. Unstamped, so they retry on the next run. */
  noChannelFailed: number;
  /** Day-3 trial invites mailed (on a dry run, would be). */
  trialInvites1: number;
  /** Day-10 trial invites mailed (on a dry run, would be). */
  trialInvites2: number;
  /** Trial invites that failed or could not be checked. Unstamped, so they retry. */
  trialInvitesFailed: number;
  /** Day-5 reverse-trial reminders mailed (on a dry run, would be). */
  reverseTrialReminders?: number;
  /** Reverse-trial reminders that failed or could not be checked. Unstamped, so they retry. */
  reverseTrialRemindersFailed?: number;
  propertiesSynced: number;
  errors: number;
  stampFailed: number;
  truncated: boolean;
  skippedLocked?: boolean;
  coverage: Omit<AlertCoverageReport, 'byCohort' | 'orphanCheckOwners' | 'suppressionsApplied'>;
}
