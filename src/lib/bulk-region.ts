// Rules for changing the region of many checks at once. Pure: no React, no
// Firestore, no network. The server decides again on every call (updateCheck
// refuses unknown regions and keeps plans without region choice in Frankfurt).
import type { Website } from '../types';

export type MovableRegion = 'vps-eu-1' | 'vps-us-1';

/** The two regions that exist, with the labels the single check form uses. */
export const MOVABLE_REGIONS: Array<{ value: MovableRegion; label: string; city: string }> = [
  { value: 'vps-eu-1', label: 'Europe eu-1, Frankfurt, DE', city: 'Frankfurt' },
  { value: 'vps-us-1', label: 'America us-1, Boston, US', city: 'Boston' },
];

const cityOf = (region: MovableRegion): string =>
  MOVABLE_REGIONS.find((r) => r.value === region)?.city ?? region;

type RegionCheck = Pick<Website, 'id' | 'name' | 'type' | 'checkRegion' | 'checkRegionOverride'>;

export type RegionBlockReason = 'domain' | 'heartbeat';

const BLOCK_REASON_TEXT: Record<RegionBlockReason, string> = {
  domain: 'domain only, so there is no uptime check to move',
  heartbeat: 'heartbeat, your server calls us, so it is not checked from a region',
};

/**
 * Why a check cannot change region, or null when it can.
 *
 * Domain-only checks are never probed. A heartbeat waits for a ping, so its
 * region says nothing about reachability, and a move could make one look late:
 * the new server starts from the stored ping time, which can lag by a minute.
 */
export function regionBlockReason(check: Pick<Website, 'type'>): RegionBlockReason | null {
  if (check.type === 'domain') return 'domain';
  if (check.type === 'heartbeat') return 'heartbeat';
  return null;
}

/**
 * Whether the check already runs in the region and is set to stay there. Both
 * fields count: after a downgrade a check runs in Frankfurt while its stored
 * choice still says Boston.
 */
export function isInRegion(
  check: Pick<Website, 'checkRegion' | 'checkRegionOverride'>,
  region: MovableRegion,
): boolean {
  const running = check.checkRegion ?? 'vps-eu-1';
  return running === region && (check.checkRegionOverride ?? running) === region;
}

export interface RegionMovePlan<T> {
  move: T[];
  alreadyThere: T[];
  blocked: Array<{ check: T; reason: RegionBlockReason }>;
}

export function planRegionMove<T extends RegionCheck>(checks: T[], region: MovableRegion): RegionMovePlan<T> {
  const plan: RegionMovePlan<T> = { move: [], alreadyThere: [], blocked: [] };
  for (const check of checks) {
    const reason = regionBlockReason(check);
    if (reason) plan.blocked.push({ check, reason });
    else if (isInRegion(check, region)) plan.alreadyThere.push(check);
    else plan.move.push(check);
  }
  return plan;
}

const NAMES_SHOWN = 3;

/** "A, B, C and 4 more" */
export function listNames(checks: Array<Pick<Website, 'name'>>, shown = NAMES_SHOWN): string {
  const names = checks.slice(0, shown).map((c) => c.name);
  const rest = checks.length - names.length;
  return rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(', ');
}

const count = (n: number): string => `${n} check${n === 1 ? '' : 's'}`;

/** One line per reason, naming the checks that stay where they are. */
export function describeBlocked<T extends RegionCheck>(plan: RegionMovePlan<T>): string[] {
  return (Object.keys(BLOCK_REASON_TEXT) as RegionBlockReason[]).flatMap((reason) => {
    const checks = plan.blocked.filter((b) => b.reason === reason).map((b) => b.check);
    if (checks.length === 0) return [];
    return [`${count(checks.length)} can't move (${BLOCK_REASON_TEXT[reason]}): ${listNames(checks)}`];
  });
}

/** What will happen, shown before the user applies. */
export function describeRegionPlan<T extends RegionCheck>(plan: RegionMovePlan<T>, region: MovableRegion): string[] {
  const city = cityOf(region);
  const lines = [
    plan.move.length > 0 ? `${count(plan.move.length)} will move to ${city}.` : `No checks to move to ${city}.`,
  ];
  if (plan.alreadyThere.length > 0) lines.push(`${count(plan.alreadyThere.length)} already in ${city}.`);
  return [...lines, ...describeBlocked(plan)];
}

/** What did happen, for the message after a run in which nothing failed. */
export function describeRegionResult<T extends RegionCheck>(plan: RegionMovePlan<T>, region: MovableRegion): string {
  const city = cityOf(region);
  const parts = [`${count(plan.move.length)} moved to ${city}.`];
  if (plan.alreadyThere.length > 0) parts.push(`${plan.alreadyThere.length} already there.`);
  if (plan.blocked.length > 0) parts.push(`${plan.blocked.length} can't move.`);
  return parts.join(' ');
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The bulk settings one check really needs: whatever differs from what it has
 * now, and the region only when the check can move and is not there yet.
 */
export function changedSettingsFor<S extends { checkRegionOverride?: Website['checkRegionOverride'] }>(
  check: Website,
  settings: S,
): Partial<S> {
  const stored = check as unknown as Record<string, unknown>;
  const region = settings.checkRegionOverride;
  return Object.fromEntries(
    Object.entries(settings).filter(([key, value]) => {
      if (value === undefined) return false;
      if (key === 'checkRegionOverride' && (region === 'vps-eu-1' || region === 'vps-us-1')) {
        return regionBlockReason(check) === null && !isInRegion(check, region);
      }
      return !sameValue(value, stored[key]);
    }),
  ) as Partial<S>;
}
