// What we tell the user about a domain's expiry date. Pure: data in, text out.
import type { DomainExpiryStatus } from '../types';

/**
 * We looked, and we have no expiry date. Some registries do not send one (.de,
 * .eu), some do not answer us (.ch, .li), and others may use a label we do not
 * know. We cannot always tell which, so the text must not blame the registry,
 * and it must say that no warning will come.
 */
export function isExpiryDateMissing(domain: {
  expiryDate?: number;
  lastCheckedAt?: number;
}): boolean {
  return !domain.expiryDate && !!domain.lastCheckedAt;
}

export const NO_EXPIRY_DATE_TEXT =
  "We could not get an expiry date for this domain, so we can't warn you before it expires. Check the date with your registrar.";

/**
 * A domain the registry has in one of its end stages. The date alone does not
 * show it: a registry may add a year to a domain nobody paid for. Same reading
 * of the status list as registryStage in functions/src/domain-expiry-policy.ts.
 */
export function getRegistryProblem(
  registryStatus: readonly string[] | undefined,
): { label: string; variant: 'warning' | 'destructive'; text: string } | null {
  const names = (registryStatus ?? []).map((s) => s.toLowerCase().replace(/https?:.*$/, '').replace(/[^a-z]/g, ''));
  const has = (name: string) => names.some((n) => n.includes(name));
  if (has('pendingrestore')) {
    return { label: 'Being restored', variant: 'warning', text: 'The registry is restoring this domain. Check with your registrar that the restore goes through.' };
  }
  if (has('redemptionperiod')) {
    return { label: 'In redemption', variant: 'destructive', text: 'This domain has been deleted at the registry. You can still get it back for a short time, usually for an extra fee. Contact your registrar today.' };
  }
  if (has('pendingdelete')) {
    return { label: 'Being deleted', variant: 'destructive', text: 'The registry is about to release this domain, and then anybody can register it. Contact your registrar right away.' };
  }
  if (has('autorenewperiod')) {
    return { label: 'Check renewal', variant: 'warning', text: 'The registry has set this domain to auto renew. That does not show that the renewal is paid. Check with your registrar, or you can still lose the domain.' };
  }
  return null;
}

/**
 * Days to sort by expiry. A domain the registry is deleting comes first, as its
 * date can still be far away. A domain without a date comes last.
 */
export function expirySortDays(domain: { daysUntilExpiry?: number; registryStatus?: readonly string[] }): number {
  if (getRegistryProblem(domain.registryStatus)?.variant === 'destructive') return -Number.MAX_SAFE_INTEGER;
  return domain.daysUntilExpiry ?? Number.MAX_SAFE_INTEGER;
}

/** "5 days", "less than a day", "Expired". */
export function daysLeftLabel(days: number): string {
  if (days < 0) return 'Expired';
  return days === 0 ? 'Less than a day' : `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * Get status badge info based on days until expiry
 */
export function getDomainStatusBadge(
  status: DomainExpiryStatus,
  daysUntilExpiry?: number,
  opts?: { lastCheckedAt?: number; lastError?: string; registryStatus?: readonly string[] }
): { label: string; variant: 'default' | 'secondary' | 'warning' | 'destructive' | 'outline' } {
  if (status === 'error' && daysUntilExpiry !== undefined) {
    return { label: 'Error', variant: 'outline' };
  }

  const problem = getRegistryProblem(opts?.registryStatus);
  // Past its date says more than "check the renewal".
  if (problem && (problem.variant === 'destructive' || (daysUntilExpiry ?? 0) >= 0)) {
    return { label: problem.label, variant: problem.variant };
  }

  if (status === 'expired' || (daysUntilExpiry !== undefined && daysUntilExpiry < 0)) {
    return { label: 'Expired', variant: 'destructive' };
  }

  if (daysUntilExpiry === undefined) {
    if (isExpiryDateMissing(opts ?? {})) {
      return { label: 'No expiry date', variant: 'warning' };
    }
    return { label: 'Unknown', variant: 'outline' };
  }

  if (daysUntilExpiry === 0) {
    return { label: '<1d', variant: 'destructive' };
  }

  if (daysUntilExpiry <= 7) {
    return { label: `${daysUntilExpiry}d`, variant: 'destructive' };
  }

  if (daysUntilExpiry <= 30) {
    return { label: `${daysUntilExpiry}d`, variant: 'warning' };
  }

  if (daysUntilExpiry <= 90) {
    return { label: `${daysUntilExpiry}d`, variant: 'secondary' };
  }

  return { label: `${daysUntilExpiry}d`, variant: 'default' };
}
