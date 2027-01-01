// The file the Logs page exports: its columns and its size limit.
import type { CheckHistory } from '../api/types';
import { formatLogDate, formatLogTime } from './logs-view.ts';

/** Most rows in one export. The backend reads no more than this in one call. */
export const MAX_EXPORT_ROWS = 10_000;

type Cell = string | number;

export const LOG_EXPORT_HEADERS = [
  'Status', 'Name', 'URL', 'Date', 'Time', 'Status Code', 'Response Time (ms)', 'Error',
  'Region', 'Second Region', 'Second Region Result', 'Second Region Status Code', 'Second Region Response Time (ms)',
];

/** Column widths for Excel, in the order of LOG_EXPORT_HEADERS. */
export const LOG_EXPORT_WIDTHS = [12, 20, 30, 12, 10, 12, 15, 40, 12, 14, 20, 24, 30];

const REGION_NAMES: Record<string, string> = { 'vps-eu-1': 'Frankfurt', 'vps-us-1': 'Boston' };
const regionName = (region?: string) => (region ? REGION_NAMES[region] ?? region : 'N/A');

/** What the second region saw. N/A when it was not asked. */
const secondRegionResult = (entry: CheckHistory): string => {
  if (entry.peerCheckedAt == null) return 'N/A';
  if (entry.peerReachable === false) return 'no answer';
  return entry.peerStatus ?? 'unknown';
};

/** One exported row, in the order of LOG_EXPORT_HEADERS. Times are UTC, as on the page. */
export const logExportRow = (entry: CheckHistory, check: { name: string; url: string }): Cell[] => [
  entry.status,
  check.name,
  check.url,
  formatLogDate(entry.timestamp),
  formatLogTime(entry.timestamp),
  entry.statusCode || 'N/A',
  entry.responseTime || 'N/A',
  entry.error || 'N/A',
  regionName(entry.region),
  entry.peerCheckedAt == null ? 'N/A' : regionName(entry.peerRegion),
  secondRegionResult(entry),
  entry.peerStatusCode || 'N/A',
  entry.peerResponseTime || 'N/A',
];
