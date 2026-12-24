// Small helpers for reading Clerk errors in the custom auth forms.
//
// Clerk throws two shapes. API errors carry `errors: [{ code, message }]`.
// Runtime errors raised in the browser (a CAPTCHA script that never loaded, a
// network drop) carry `code` on the error itself and have no `errors` array,
// which is why a failed CAPTCHA used to fall through to a generic message or
// to nothing at all.

type ClerkErrorLike = {
  code?: unknown;
  status?: unknown;
  errors?: Array<{ code?: unknown; message?: unknown }>;
};

/** The Clerk error code, or undefined when the error carries none. */
export function clerkErrorCode(err: unknown): string | undefined {
  const e = err as ClerkErrorLike | null | undefined;
  const code = e?.errors?.[0]?.code ?? e?.code;
  return typeof code === 'string' && code ? code : undefined;
}

/** True for every bot protection failure: captcha_invalid, captcha_unavailable, captcha_missing_token and so on. */
export function isCaptchaError(err: unknown): boolean {
  const code = clerkErrorCode(err);
  if (code && code.toLowerCase().includes('captcha')) return true;
  const message = (err as ClerkErrorLike | null | undefined)?.errors?.[0]?.message;
  return typeof message === 'string' && message.toLowerCase().includes('captcha');
}

export const CAPTCHA_ERROR_MESSAGE =
  'We could not confirm you are human. Turn off any ad blocker or VPN for this page, reload and try again. If a check box appears above the button, complete it first.';

/**
 * Markup contract for Clerk's bot protection widget (Cloudflare Turnstile).
 * Clerk looks the element up by this id when a sign-up starts. Without it,
 * Clerk falls back to an invisible widget and a visitor who needs a challenge
 * gets none. Clerk keeps the element at zero height until a challenge has to
 * be shown, so it must sit in a wrapper without a gap.
 */
export const CLERK_CAPTCHA_PROPS = {
  id: 'clerk-captcha',
  'data-cl-theme': 'dark',
  'data-cl-size': 'flexible',
} as const;

/** True while a challenge is on screen. Clerk gives the element a height only then. */
export function isCaptchaShown(): boolean {
  return (document.getElementById(CLERK_CAPTCHA_PROPS.id)?.offsetHeight ?? 0) > 0;
}
