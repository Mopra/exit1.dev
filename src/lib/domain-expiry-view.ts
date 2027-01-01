// What we tell the user about a domain's expiry date. Pure: data in, text out.
import type { DomainExpiryStatus } from '../types';

/**
 * The lookup worked, but the answer held no expiry date we could read. Some
 * registries do not send one (.de, .eu); others may use a label we do not know.
 * We cannot tell which, so the text must not blame the registry, and it must say
 * that no warning will come.
 */
export function isExpiryDateMissing(domain: {
  expiryDate?: number;
  lastCheckedAt?: number;
  lastError?: string;
}): boolean {
  return !domain.expiryDate && !!domain.lastCheckedAt && !domain.lastError;
}

export const NO_EXPIRY_DATE_TEXT =
  "We could not get an expiry date for this domain, so we can't warn you before it expires. Check the date with your registrar.";

/**
 * Get status badge info based on days until expiry
 */
export function getDomainStatusBadge(
  status: DomainExpiryStatus,
  daysUntilExpiry?: number,
  opts?: { lastCheckedAt?: number; lastError?: string }
): { label: string; variant: 'default' | 'secondary' | 'warning' | 'destructive' | 'outline' } {
  if (status === 'error') {
    return { label: 'Error', variant: 'outline' };
  }

  if (daysUntilExpiry === undefined) {
    if (isExpiryDateMissing(opts ?? {})) {
      return { label: 'No expiry date', variant: 'warning' };
    }
    return { label: 'Unknown', variant: 'outline' };
  }

  if (daysUntilExpiry <= 0) {
    return { label: 'Expired', variant: 'destructive' };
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
