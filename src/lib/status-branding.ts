// Pure branding helpers for the status page settings (src/pages/Status.tsx).
// The public page has its own normalizeBrandColor in public-status-view.ts,
// with a different signature. They are kept apart on purpose.
import type { StatusPage } from '../types';

export const normalizeBrandColor = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(trimmed)) {
    return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  }
  return trimmed;
};

export const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

export const hasBrandingSet = (page: StatusPage) => {
  const b = page.branding;
  return !!(b && (b.logoUrl || b.faviconUrl || b.brandColor || b.accentColor || b.font)) || page.showPoweredBy === false;
};
