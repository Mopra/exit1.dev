// What a check looks like to a public API client: the fields we show and the
// ones we keep back. Pure: takes a check document, returns the view.
import { buildRegions, type StatusSourceDoc } from "./public-api-status";

// Values the list endpoint's ?status= accepts; anything else used to reach
// Firestore and 500 on a missing index.
export const CHECK_STATUS_FILTERS = new Set(['all', 'online', 'offline', 'degraded', 'unknown']);

export function sanitizeDomainExpiry(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const d = value as { enabled?: boolean; domain?: string; registrar?: string; expiryDate?: number; daysUntilExpiry?: number };
  if (!d.enabled) return null;
  return {
    domain: d.domain ?? null,
    registrar: d.registrar ?? null,
    expiryDate: d.expiryDate ?? null,
    daysUntilExpiry: d.daysUntilExpiry ?? null,
  };
}

// A heartbeat check's url is `heartbeat://<token>`, and whoever holds the token
// can send pings that hide an outage. Only a credential that could rotate the
// token anyway (checks:write) gets to read it; everyone else sees it masked.
const HEARTBEAT_URL_MASK = 'heartbeat://(hidden)';
const isHeartbeatSecret = (v: unknown): boolean => typeof v === 'string' && /^heartbeat:/i.test(v.trim());

export function sanitizeCheck(doc: { id: string; [key: string]: unknown }, revealSecrets = false) {
  const isHeartbeat = doc.type === 'heartbeat' || isHeartbeatSecret(doc.url);
  const hide = isHeartbeat && !revealSecrets;
  const url = hide ? HEARTBEAT_URL_MASK : doc.url;
  // The name used to default to the url, so old heartbeat checks carry the token there too.
  const rawName = doc.name || doc.url;
  const name = isHeartbeatSecret(rawName) ? 'Heartbeat' : rawName;
  return {
    id: doc.id,
    name,
    url,
    status: doc.status,
    lastChecked: doc.lastChecked,
    responseTime: doc.responseTime ?? null,
    lastStatusCode: doc.lastStatusCode ?? null,
    type: doc.type || 'website',
    // Minutes between checks.
    checkFrequency: doc.checkFrequency ?? null,
    region: doc.checkRegion ?? null,
    folder: doc.folder || null,
    severity: doc.severity ?? null,
    lastError: doc.lastError ?? null,
    lastStatusChange: doc.lastStatusChange ?? null,
    regions: buildRegions(doc as StatusSourceDoc),
    disabled: !!doc.disabled,
    maintenanceMode: !!doc.maintenanceMode,
    maintenanceUntil: doc.maintenanceMode ? (doc.maintenanceExpiresAt ?? null) : null,
    maintenanceScheduledStart: doc.maintenanceScheduledStart || null,
    maintenanceRecurring: doc.maintenanceRecurring || null,
    sslCertificate: doc.sslCertificate || null,
    domainExpiry: sanitizeDomainExpiry(doc.domainExpiry),
    lastPingAt: doc.type === 'heartbeat' ? (doc.lastPingAt ?? null) : undefined,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}
