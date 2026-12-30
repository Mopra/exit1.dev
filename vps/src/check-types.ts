/**
 * The check document as the VPS scheduler and runner read it.
 *
 * Mirrors `Website` in functions/src/types.ts for the fields listed here, and
 * only those: each field is typed the way that file types it. The copy is by
 * hand because functions/src lies outside this package's rootDir and
 * functions/lib has no .d.ts files. When a field changes there, change it
 * here too. A field the VPS starts to read gets added here first.
 *
 * The objects themselves are whole Firestore documents. Fields that are not
 * listed are still there at runtime and travel on to functions/lib code
 * (processOneCheck and friends), which takes the full `Website`.
 *
 * Types only: this file compiles to an empty module.
 */

/** Mirrors `SSLAlertState` in functions/src/ssl-alert-state.ts. */
export type SSLAlertState =
  | 'ok'
  | 'warning'
  | 'warning_14'
  | 'warning_7'
  | 'warning_3'
  | 'warning_1'
  | 'error';

/** Mirrors `DnsRecordType` in functions/src/types.ts. */
export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS' | 'SOA';

/** Mirrors `DnsMonitoring` and the types it is built from in functions/src/types.ts. */
export interface DnsMonitoring {
  recordTypes: DnsRecordType[];
  /** Keyed by record type. */
  baseline: Record<string, { values: string[]; capturedAt: number }>;
  /** Keyed by record type. */
  lastResult: Record<string, { values: string[]; queriedAt: number; responseTimeMs: number; timedOut?: boolean }>;
  changes: Array<{
    recordType: DnsRecordType;
    changeType: 'changed' | 'missing' | 'added';
    previousValues: string[];
    newValues: string[];
    detectedAt: number;
  }>;
  autoAccept: boolean;
  autoAcceptConsecutiveCount?: number;
}

/** Mirrors the `checkRegion` union of `Website`. */
export type CheckRegion = 'us-central1' | 'europe-west1' | 'asia-southeast1' | 'vps-eu-1' | 'vps-us-1';

export interface ScheduledCheck {
  id: string;
  userId: string;
  url: string;
  type?: 'website' | 'api' | 'rest' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain';
  status?: 'online' | 'offline' | 'degraded' | 'unknown';
  lastStatusChange?: number;
  lastChecked?: number;
  lastHistoryAt?: number;
  /** In minutes. */
  checkFrequency?: number;
  userTier?: 'free' | 'indie' | 'nano' | 'pro';
  checkRegion?: CheckRegion;
  responseTime?: number;
  lastStatusCode?: number;
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  detailedStatus?: 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DEGRADED' | 'DOWN';

  sslCertificate?: {
    valid: boolean;
    issuer?: string;
    subject?: string;
    validFrom?: number;
    validTo?: number;
    daysUntilExpiry?: number;
    lastChecked?: number;
    error?: string;
  };
  sslAlertedState?: SSLAlertState;

  disabled?: boolean;
  disabledAt?: number;
  lastDowntime?: number;
  lastFailureTime?: number | null;
  lastError?: string | null;

  heartbeatToken?: string;
  lastPingAt?: number | null;
  lastPingMetadata?: {
    status?: string;
    duration?: number;
    message?: string;
  } | null;

  /**
   * Absent on a check that has never been scheduled. The schedule only holds
   * checks that have one (see `TimedCheck`).
   */
  nextCheckAt?: number;
  pendingDownEmail?: boolean;
  pendingDownSince?: number | null;
  pendingUpEmail?: boolean;
  pendingUpSince?: number | null;
  pendingDownSms?: boolean;
  pendingUpSms?: boolean;
  pendingDownWebhooks?: boolean;
  pendingUpWebhooks?: boolean;

  maintenanceMode?: boolean;
  maintenanceStartedAt?: number;
  maintenanceExpiresAt?: number;
  maintenanceScheduledStart?: number | null;
  maintenanceScheduledDuration?: number | null;
  maintenanceRecurring?: {
    daysOfWeek: number[];
    startTimeMinutes: number;
    durationMinutes: number;
    timezone: string;
    reason?: string | null;
    createdAt: number;
  } | null;
  maintenanceRecurringActiveUntil?: number | null;

  dnsMonitoring?: DnsMonitoring;
}

/** A check with a schedule time: what the code holds after `nextCheckAt != null`. */
export type TimedCheck = ScheduledCheck & { nextCheckAt: number };
