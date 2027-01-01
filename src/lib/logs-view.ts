// Pure helpers for the Logs page (src/pages/LogsBigQuery.tsx): time ranges,
// cache windows, row colours, slow timing stages and date formatting.
import type { LogEntry } from '../types/log-entry';

export const SLOW_STAGE_THRESHOLDS_MS = {
  dnsMs: 3000,
  connectMs: 4000,
  tlsMs: 4000,
  ttfbMs: 4000,
} as const;

export type SlowStageLabel = 'DNS' | 'CONNECT' | 'TLS' | 'TTFB';

export type ManualLogStatus = 'online' | 'offline' | 'unknown' | 'disabled';

export const ALLOWED_TIME_RANGES = ['1h', '24h', '7d', '30d', '60d', '90d', '1y'] as const;
export type TimeRange = (typeof ALLOWED_TIME_RANGES)[number];

// Days each preset spans. Presets longer than the tier's retention are hidden
// and, if reached via a stale localStorage value, trigger the upsell instead.
// Until 2026-09-07 the window was hardcoded to 30 days (Free) or 60 (paid),
// which blocked Free from the 60 days it is sold and every paid tier from
// anything past two months. BigQuery keeps three years for everyone.
export const RANGE_DAYS: Record<TimeRange, number> = {
  '1h': 1 / 24,
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '60d': 60,
  '90d': 90,
  '1y': 365,
};

export const MANUAL_LOG_STATUS_OPTIONS: Array<{ value: ManualLogStatus; label: string }> = [
  { value: 'unknown', label: 'Unknown' },
  { value: 'online', label: 'Online' },
  { value: 'offline', label: 'Offline' },
  { value: 'disabled', label: 'Paused' }
];

// Tiered cache configuration - aggressive cost optimization
export const CACHE_DURATION = {
  PAGE_1: 2 * 60 * 1000,           // 2 minutes for latest logs (page 1)
  PAGES_2_3: 5 * 60 * 1000,        // 5 minutes for recent pages (2-3)
  PAGES_4_10: 15 * 60 * 1000,      // 15 minutes for older pages (4-10)
  PAGES_10_PLUS: 60 * 60 * 1000    // 1 hour for very old pages (10+)
} as const;

export const LAST_EVENT_CACHE_MS = 10 * 60 * 1000;

export const getCacheDuration = (page: number): number => {
  if (page === 1) return CACHE_DURATION.PAGE_1;
  if (page <= 3) return CACHE_DURATION.PAGES_2_3;
  if (page <= 10) return CACHE_DURATION.PAGES_4_10;
  return CACHE_DURATION.PAGES_10_PLUS;
};

export const getCacheTierDescription = (page: number): string => {
  if (page === 1) return '2min cache';
  if (page <= 3) return '5min cache';
  if (page <= 10) return '15min cache';
  return '1hour cache';
};

// Unconfirmed/transient offline rows get the warning border (yellow) so they
// stand out from confirmed outages without being painted as alarming as red.
// See LogEntry.confirmed in src/types/log-entry.ts for semantics.
export const getStatusBorderColor = (status: string, confirmed?: boolean) => {
  switch (status) {
    case 'online':
    case 'UP':
    case 'REDIRECT':
      return 'border-l-green-500/50';
    case 'offline':
    case 'DOWN':
    case 'REACHABLE_WITH_ERROR':
      return confirmed === false ? 'border-l-amber-400/70' : 'border-l-red-500/50';
    case 'disabled':
      return 'border-l-amber-500/50';
    default:
      return 'border-l-yellow-500/50';
  }
};

export const formatTimeSinceUpdate = (lastUpdate: number) => {
  const seconds = Math.floor((Date.now() - lastUpdate) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
};

export const noop = () => {};

/** What a maintenance entry in the log says happened. */
export const maintenanceLabel = (type: LogEntry['maintenanceType']): string => {
  switch (type) {
    case 'maintenance_start': return 'Maintenance started';
    case 'maintenance_end': return 'Maintenance ended';
    case 'maintenance_scheduled': return 'Maintenance scheduled';
    case 'maintenance_schedule_cancelled': return 'Scheduled maintenance cancelled';
    default: return 'Maintenance';
  }
};

// Categorical timing-stage labels — each stage gets a distinct hue, all
// driven by --stage-* tokens in src/style.css.
export const SLOW_STAGE_STYLES: Record<SlowStageLabel, string> = {
  DNS: 'border-stage-dns/30 bg-stage-dns/10 text-stage-dns',
  CONNECT: 'border-stage-connect/30 bg-stage-connect/10 text-stage-connect',
  TLS: 'border-stage-tls/30 bg-stage-tls/10 text-stage-tls',
  TTFB: 'border-stage-ttfb/30 bg-stage-ttfb/10 text-stage-ttfb',
};

export const getSlowStageTags = (entry: LogEntry) => {
  const stages: Array<{ label: SlowStageLabel; value?: number; threshold: number }> = [
    { label: 'DNS', value: entry.dnsMs, threshold: SLOW_STAGE_THRESHOLDS_MS.dnsMs },
    { label: 'CONNECT', value: entry.connectMs, threshold: SLOW_STAGE_THRESHOLDS_MS.connectMs },
    { label: 'TLS', value: entry.tlsMs, threshold: SLOW_STAGE_THRESHOLDS_MS.tlsMs },
    { label: 'TTFB', value: entry.ttfbMs, threshold: SLOW_STAGE_THRESHOLDS_MS.ttfbMs },
  ];

  return stages
    .filter(stage => typeof stage.value === 'number' && stage.value > stage.threshold)
    .map(stage => ({
      label: stage.label,
      value: stage.value as number,
      className: SLOW_STAGE_STYLES[stage.label],
    }));
};

// Every time on the Logs page is UTC: the rows, the details sheet, manual
// entries and the custom date range. h23 because `hour12: false` prints
// midnight as 24:00:00 in Chrome.
export const formatLogTime = (timestamp: number) =>
  new Date(timestamp).toLocaleTimeString('en-US', {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

export const formatLogDate = (timestamp: number) =>
  new Date(timestamp).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

export const formatLogDateTime = (timestamp: number) =>
  `${formatLogDate(timestamp)}, ${formatLogTime(timestamp)} UTC`;

// Value for a datetime-local input that holds a UTC time. '' when the timestamp is broken.
export const formatUtcDateTimeValue = (timestamp: number) => {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 16);
};

// Reads a datetime-local value as UTC. null when it is empty or not a time.
export const parseUtcDateTimeValue = (value: string): number | null => {
  const timestamp = value ? new Date(`${value}Z`).getTime() : NaN;
  return Number.isNaN(timestamp) ? null : timestamp;
};

// First and last millisecond of a range of UTC days, both given as YYYY-MM-DD.
export const utcDayRange = (startDay: string, endDay: string): { start: number; end: number } | null => {
  const start = new Date(`${startDay}T00:00:00.000Z`).getTime();
  const end = new Date(`${endDay}T23:59:59.999Z`).getTime();
  return Number.isNaN(start) || Number.isNaN(end) ? null : { start, end };
};
