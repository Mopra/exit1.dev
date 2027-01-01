// Pure types and helpers for the public status page (src/pages/PublicStatus.tsx).
// normalizeBrandColor here accepts null and undefined; the settings page has its
// own in status-branding.ts with a different signature. They are kept apart on
// purpose.
import type { StatusPageLayout, Website } from '../types';

export interface BadgeData {
  checkId: string;
  name: string;
  url: string;
  uptimePercentage: number | null;
  lastChecked: number;
  responseTime?: number | null;
  status: string;
  createdAt?: number;
  folder?: string | null;
  maintenanceEndsAt?: number | null;
  upcomingMaintenance?: { startsAt: number; endsAt: number } | null;
  /** Only sent for pages with a Map widget. */
  map?: MapLocation | null;
}

/** Where the checked server is, by the location of its IP address. */
export interface MapLocation {
  latitude: number;
  longitude: number;
  city: string | null;
  country: string | null;
  checkRegion: string | null;
  statusCode: number | null;
}

/** The page's checks in the shape the map draws, for visitors who cannot read the check docs. */
export const toMapChecks = (checks: readonly Pick<BadgeData, 'checkId' | 'name' | 'url' | 'status' | 'lastChecked' | 'responseTime' | 'map'>[]): Website[] =>
  checks.flatMap((check) => {
    if (!check.map) return [];
    const { latitude, longitude, city, country, checkRegion, statusCode } = check.map;
    return [{
      id: check.checkId,
      name: check.name,
      url: check.url,
      status: check.status as Website['status'],
      // The map reads REDIRECT and REACHABLE_WITH_ERROR from here.
      detailedStatus: check.status as Website['detailedStatus'],
      disabled: check.status === 'disabled',
      maintenanceMode: check.status === 'maintenance',
      lastChecked: check.lastChecked,
      responseTime: check.responseTime ?? undefined,
      lastStatusCode: statusCode ?? undefined,
      checkRegion: (checkRegion ?? undefined) as Website['checkRegion'],
      targetLatitude: latitude,
      targetLongitude: longitude,
      targetCity: city ?? undefined,
      targetCountry: country ?? undefined,
    } as Website];
  });

export type HeartbeatStatus = 'online' | 'offline' | 'unknown';

export type HeartbeatDay = {
  day: number;
  status: HeartbeatStatus;
  totalChecks: number;
  issueCount: number;
  onlineChecks: number;
  offlineChecks: number;
  /** Measured time up and confirmed downtime. Left out when nothing was measured. */
  upMs?: number;
  downMs?: number;
};

/** Days of history a page shows. The backend sends 60 days back, see PAGE_HISTORY_DAYS in functions/src/status-pages.ts. */
export const HEARTBEAT_DAYS = 60;
/** Posted incidents stay on the page this long after they are resolved. */
export const POSTED_INCIDENT_DAYS = 90;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const FAVICON_PATH = '/e_.svg';
export const FAVICON_MARKER_ID = 'exit1-down-marker';
/**
 * The "down" icon for a custom favicon. An uploaded favicon is a PNG, GIF or ICO,
 * so no marker can be drawn into it: the tab blinks between it and a red dot.
 */
export const buildDownDotSvg = (color: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="42" fill="${color}" stroke="#ffffff" stroke-width="6"/></svg>`;

export const getHealthLabel = (status?: string) => {
  switch (status) {
    case 'online':
    case 'UP':
      return 'Online';
    case 'offline':
    case 'DOWN':
      return 'Offline';
    case 'REACHABLE_WITH_ERROR':
      return 'Degraded';
    case 'REDIRECT':
      return 'Redirect';
    case 'maintenance':
      return 'Under maintenance';
    case 'disabled':
      return 'Paused';
    case 'unknown':
    default:
      return 'Unknown';
  }
};

export const getHealthTone = (status?: string) => {
  switch (status) {
    case 'online':
    case 'UP':
      return 'bg-success';
    case 'offline':
    case 'DOWN':
      return 'bg-destructive';
    case 'REACHABLE_WITH_ERROR':
      return 'bg-warning';
    case 'REDIRECT':
      return 'bg-primary';
    case 'maintenance':
      return 'bg-warning';
    case 'disabled':
      return 'bg-warning/70';
    case 'unknown':
    default:
      return 'bg-muted-foreground/40';
  }
};

export const getHeartbeatTone = (status: HeartbeatStatus) => {
  switch (status) {
    case 'online':
      return 'bg-success';
    case 'offline':
      return 'bg-destructive';
    case 'unknown':
    default:
      // Faint neutral fill for no-data days — keeps the bar strip calm
      // instead of dotting it with visible grey markers.
      return 'bg-muted';
  }
};

// Status shown as a chip (tinted background + semantic text), the recognised
// status-page convention — replaces the old round indicator dot.
export const getHealthChipClasses = (status?: string) => {
  switch (status) {
    case 'online':
    case 'UP':
      return 'bg-success/10 text-success';
    case 'offline':
    case 'DOWN':
      return 'bg-destructive/10 text-destructive';
    case 'REACHABLE_WITH_ERROR':
      return 'bg-warning/10 text-warning';
    case 'REDIRECT':
      return 'bg-primary/10 text-primary';
    case 'maintenance':
    case 'disabled':
      return 'bg-warning/10 text-warning';
    case 'unknown':
    default:
      return 'bg-muted text-muted-foreground';
  }
};

export const getHeartbeatLabel = (status: HeartbeatStatus) => {
  switch (status) {
    case 'online':
      return 'Healthy';
    case 'offline':
      return 'Issues';
    case 'unknown':
    default:
      return 'No data';
  }
};

export const formatRelativeTime = (timestamp: number, now: number) => {
  const diff = Math.max(0, now - timestamp);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return `${seconds}s ago`;
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
};

export const getDayStart = (timestamp: number) => {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

export const buildFallbackHeartbeat = (endDate: number): HeartbeatDay[] => {
  const start = getDayStart(endDate - ((HEARTBEAT_DAYS - 1) * DAY_MS));
  return Array.from({ length: HEARTBEAT_DAYS }, (_, index) => {
    const day = start + (index * DAY_MS);
    return {
      day,
      status: 'unknown',
      totalChecks: 0,
      issueCount: 0,
      onlineChecks: 0,
      offlineChecks: 0,
    };
  });
};

export const buildFaviconDataUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

export const normalizeFolder = (folder?: string | null) => {
  const raw = (folder ?? '').trim();
  return raw.length > 0 ? raw : null;
};

export const getFolderColor = (colors: Record<string, string>, folder?: string | null) => {
  const raw = (folder ?? '').trim();
  if (!raw) return undefined;
  const cleaned = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\s+/g, ' ').trim();
  const trimmedSlashes = cleaned.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!trimmedSlashes) return undefined;
  const color = colors[trimmedSlashes];
  return color && color !== 'default' ? color : undefined;
};

export const normalizeBrandColor = (value?: string | null) => {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  if (/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(trimmed)) {
    return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  }
  return trimmed;
};

export const getStatusLayoutConfig = (layout?: StatusPageLayout) => {
  switch (layout) {
    case 'grid-3':
      return {
        gridClassName: 'grid gap-4 md:grid-cols-3',
        wrapperClassName: 'w-full',
        isCustom: false,
      };
    case 'single-5xl':
      return {
        gridClassName: 'grid gap-4 grid-cols-1',
        wrapperClassName: 'w-full max-w-5xl mx-auto',
        isCustom: false,
      };
    case 'custom':
      return {
        gridClassName: '',
        wrapperClassName: 'w-full',
        isCustom: true,
      };
    case 'grid-2':
    default:
      return {
        gridClassName: 'grid gap-4 md:grid-cols-2',
        wrapperClassName: 'w-full',
        isCustom: false,
      };
  }
};
