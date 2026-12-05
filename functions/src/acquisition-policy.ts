// Pure validation for the signup acquisition record (users/{uid}.acquisition).
// The payload comes from the browser (cookies and a query parameter), so it is
// untrusted: only known keys survive, strings are capped and stripped of
// control characters, and the channel must be one of the known values.

export const ACQUISITION_CHANNELS = [
  "organic_search",
  "ai_assistant",
  "social",
  "referral",
  "email",
  "outbound",
  "paid",
  "direct",
] as const;

export type AcquisitionChannel = (typeof ACQUISITION_CHANNELS)[number];

export interface AcquisitionTouch {
  channel: AcquisitionChannel | "unknown";
  source: string | null;
  medium: string | null;
  campaign: string | null;
  landingPath: string | null;
  referrerHost: string | null;
  capturedAt: number | null;
}

export interface AcquisitionRecord {
  first: AcquisitionTouch | null;
  last: AcquisitionTouch | null;
  placement: string | null;
  placementCampaign: string | null;
}

// A new account only. The client asks within the first hour; the slack covers
// a slow first session and clock skew.
export const ACQUISITION_MAX_ACCOUNT_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_TAG = 100;
const MAX_PATH = 200;
const MIN_CAPTURED_AT = Date.UTC(2020, 0, 1);

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return cleaned || null;
}

function cleanTouch(value: unknown, now: number): AcquisitionTouch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const channel = (ACQUISITION_CHANNELS as readonly string[]).includes(v.channel as string)
    ? (v.channel as AcquisitionChannel)
    : "unknown";
  const t = v.capturedAt;
  const capturedAt =
    typeof t === "number" && Number.isFinite(t) && t >= MIN_CAPTURED_AT && t <= now + 86_400_000
      ? Math.floor(t)
      : null;
  return {
    channel,
    source: cleanString(v.source, MAX_TAG),
    medium: cleanString(v.medium, MAX_TAG),
    campaign: cleanString(v.campaign, MAX_TAG),
    landingPath: cleanString(v.landingPath, MAX_PATH),
    referrerHost: cleanString(v.referrerHost, MAX_TAG),
    capturedAt,
  };
}

/** Reduce an untrusted payload to the stored shape. Never throws. */
export function sanitizeAcquisition(input: unknown, now: number): AcquisitionRecord {
  const v = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  return {
    first: cleanTouch(v.first, now),
    last: cleanTouch(v.last, now),
    placement: cleanString(v.placement, MAX_TAG),
    placementCampaign: cleanString(v.placementCampaign, MAX_TAG),
  };
}
