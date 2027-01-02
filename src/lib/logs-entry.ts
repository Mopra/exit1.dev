// Turns a check result from the API into the row the Logs page shows.
import type { CheckHistory } from '../api/types';
import type { LogEntry } from '../types/log-entry';
import { formatLogDate, formatLogTime } from './logs-view.ts';

export interface LogSite {
  id: string;
  name: string;
  url: string;
  timezone?: string | null;
}

/** The time in the check's own zone. undefined without a zone, or with one the browser does not know. */
export const formatSiteTime = (timestamp: number, timeZone?: string | null): string | undefined => {
  if (!timeZone) return undefined;
  try {
    return new Date(timestamp).toLocaleTimeString('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    });
  } catch {
    return undefined;
  }
};

/** The key order is the order of the Raw Data tab and of "Copy all". */
export const toLogEntry = (entry: CheckHistory, site: LogSite): LogEntry => ({
  id: entry.id,
  websiteId: site.id,
  websiteName: site.name,
  websiteUrl: site.url,
  time: formatLogTime(entry.timestamp),
  date: formatLogDate(entry.timestamp),
  timezone: site.timezone || undefined,
  localTime: formatSiteTime(entry.timestamp, site.timezone),
  status: entry.status,
  statusCode: entry.statusCode,
  responseTime: entry.responseTime,
  dnsMs: entry.dnsMs,
  connectMs: entry.connectMs,
  tlsMs: entry.tlsMs,
  ttfbMs: entry.ttfbMs,
  error: entry.error,
  timestamp: entry.timestamp,
  targetHostname: entry.targetHostname,
  targetIp: entry.targetIp,
  targetIpsJson: entry.targetIpsJson,
  targetIpFamily: entry.targetIpFamily,
  targetCountry: entry.targetCountry,
  targetRegion: entry.targetRegion,
  targetCity: entry.targetCity,
  targetLatitude: entry.targetLatitude,
  targetLongitude: entry.targetLongitude,
  targetAsn: entry.targetAsn,
  targetOrg: entry.targetOrg,
  targetIsp: entry.targetIsp,
  pingTtl: entry.pingTtl,
  cdnProvider: entry.cdnProvider,
  edgePop: entry.edgePop,
  edgeRayId: entry.edgeRayId,
  edgeHeadersJson: entry.edgeHeadersJson,
  redirectLocation: entry.redirectLocation,
  responseBodySample: entry.responseBodySample,
  region: entry.region,
  peerRegion: entry.peerRegion,
  peerStatus: entry.peerStatus,
  peerResponseTime: entry.peerResponseTime,
  peerStatusCode: entry.peerStatusCode,
  peerCheckedAt: entry.peerCheckedAt,
  peerReachable: entry.peerReachable,
  confirmed: entry.confirmed,
  alertSent: entry.alertSent,
});
