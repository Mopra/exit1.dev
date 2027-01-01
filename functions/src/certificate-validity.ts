/**
 * Whether a certificate is valid right now, and the words for it when it is
 * not. Pure: pass in the clock. Used by both places that read a certificate
 * (check-utils.ts and security-utils.ts).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CertificateValidity {
  valid: boolean;
  daysUntilExpiry: number;
  error?: string;
}

export function certificateValidity(validFrom: number, validTo: number, now: number): CertificateValidity {
  const daysUntilExpiry = Math.ceil((validTo - now) / DAY_MS);
  if (now < validFrom) {
    return {
      valid: false,
      daysUntilExpiry,
      error: `Certificate is not valid yet, it starts on ${new Date(validFrom).toISOString().slice(0, 10)}`,
    };
  }
  if (now <= validTo) return { valid: true, daysUntilExpiry };
  // Also for dates that could not be read: such a certificate is not valid.
  return { valid: false, daysUntilExpiry, error: `Certificate expired ${Math.abs(daysUntilExpiry)} days ago` };
}
