// What a status page says about its checks as a whole, and about maintenance.
// The server decides whether a check is in maintenance
// (functions/src/status-page-maintenance.ts); this only groups and counts.

export interface PageCheck {
  checkId: string;
  name: string;
  status?: string;
  /** Expected end of the current maintenance. Null when unknown. */
  maintenanceEndsAt?: number | null;
  /** The next planned window. */
  upcomingMaintenance?: { startsAt: number; endsAt: number } | null;
}

export const isDown = (status?: string) => status === 'offline' || status === 'DOWN';

export type OverallHealth = 'down' | 'degraded' | 'maintenance' | 'operational';

export interface HealthSummary {
  overall: OverallHealth;
  total: number;
  down: number;
  maintenance: number;
  operational: number;
}

/** An outage outranks maintenance: planned work must not hide a real problem. */
export function summarizeHealth(checks: readonly Pick<PageCheck, 'status'>[]): HealthSummary {
  const total = checks.length;
  const down = checks.filter((c) => isDown(c.status)).length;
  const degraded = checks.filter((c) => c.status === 'REACHABLE_WITH_ERROR').length;
  const maintenance = checks.filter((c) => c.status === 'maintenance').length;
  return {
    overall: down > 0 ? 'down' : degraded > 0 ? 'degraded' : maintenance > 0 ? 'maintenance' : 'operational',
    total,
    down,
    maintenance,
    operational: total - down - degraded - maintenance,
  };
}

export function overallLabel({ overall, total, down, maintenance }: HealthSummary): string {
  switch (overall) {
    case 'down':
      return down >= total ? 'Major outage in progress' : 'Partial outage in progress';
    case 'degraded':
      return 'Some systems are degraded';
    case 'maintenance':
      return maintenance >= total ? 'Under maintenance' : 'Some systems are under maintenance';
    default:
      return 'All systems operational';
  }
}

export interface MaintenanceGroup {
  kind: 'active' | 'upcoming';
  /** Null for active maintenance, whose start is not shown. */
  startsAt: number | null;
  endsAt: number | null;
  names: string[];
}

/**
 * The maintenance to list on the page: active first, then upcoming by start.
 * Checks that share a window are one entry.
 */
export function groupMaintenance(checks: readonly PageCheck[]): MaintenanceGroup[] {
  const groups = new Map<string, MaintenanceGroup>();
  // Ends are compared by the minute, which is what the page prints. Checks put
  // in maintenance together are stamped a few ms apart.
  const minute = (ts: number | null) => (ts === null ? null : Math.floor(ts / 60_000));
  const add = (kind: MaintenanceGroup['kind'], startsAt: number | null, endsAt: number | null, name: string) => {
    const key = `${kind}:${minute(startsAt)}:${minute(endsAt)}`;
    const group = groups.get(key);
    if (group) group.names.push(name);
    else groups.set(key, { kind, startsAt, endsAt, names: [name] });
  };
  for (const check of checks) {
    if (check.status === 'maintenance') add('active', null, check.maintenanceEndsAt ?? null, check.name);
    const next = check.upcomingMaintenance;
    if (next) add('upcoming', next.startsAt, next.endsAt, check.name);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'active' ? -1 : 1;
    if (a.kind === 'upcoming') return (a.startsAt ?? 0) - (b.startsAt ?? 0);
    return (a.endsAt ?? Infinity) - (b.endsAt ?? Infinity) || 0;
  });
}

/**
 * The status a widget shows the page owner, who also has a live copy of the
 * check. The live status field keeps its old up or down during maintenance, so
 * it must not replace a maintenance status. The live maintenance flag can stay on
 * after the window, until the check runs again, so its end time decides.
 */
export function liveCheckStatus(
  snapshotStatus: string | undefined,
  live: { status?: string; disabled?: boolean; maintenanceMode?: boolean; maintenanceExpiresAt?: number | null } | undefined,
  now: number,
): string | undefined {
  if (!live?.status) return snapshotStatus;
  const liveMaintenance = live.maintenanceMode === true && (!live.maintenanceExpiresAt || live.maintenanceExpiresAt > now);
  if (!live.disabled && (liveMaintenance || snapshotStatus === 'maintenance')) return 'maintenance';
  return live.status;
}
