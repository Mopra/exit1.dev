// The email code step of a sign-up: what each refusal means to the person, and
// when they may ask for another code.
import { clerkErrorCode } from "./clerk-errors.ts"

/** Seconds between two codes. Clerk's own form waits as long. */
export const RESEND_WAIT_SECONDS = 30

/** Wait after Clerk refused a request as one too many and named no time. */
const RATE_LIMIT_WAIT_SECONDS = 60

type ErrorLike = {
  status?: unknown
  retryAfter?: unknown
  errors?: Array<{ message?: unknown; longMessage?: unknown }>
}

export function isRateLimited(err: unknown): boolean {
  return (err as ErrorLike | null)?.status === 429 || clerkErrorCode(err) === "too_many_requests"
}

/** Seconds to wait after a refused request. 0 when it may be tried again at once. */
export function waitAfterError(err: unknown): number {
  if (!isRateLimited(err)) return 0
  const named = (err as ErrorLike).retryAfter
  return typeof named === "number" && named > 0 ? Math.ceil(named) : RATE_LIMIT_WAIT_SECONDS
}

export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000))
}

/** "45s", or minutes for a long wait: "3 min". */
export function formatWait(seconds: number): string {
  return seconds > 90 ? `${Math.ceil(seconds / 60)} min` : `${seconds}s`
}

/** Codes get pasted with spaces, or with a dash in the middle. */
export function cleanCode(value: string): string {
  return value.replace(/[\s-]/g, "")
}

/** Message for a failed attempt to check a code, or to send a new one. */
export function emailCodeErrorMessage(err: unknown, doing: "verify" | "send"): string {
  if (isRateLimited(err)) {
    return doing === "verify"
      ? "Too many tries. Wait a minute, then enter the code again."
      : "Too many codes requested. Wait a little, and check your spam folder for the ones we sent."
  }
  switch (clerkErrorCode(err)) {
    case "form_code_incorrect":
    case "form_param_format_invalid":
      return "That code is not right. Use the code from the newest mail."
    case "verification_expired":
      return "That code has expired. Send a new code and use that one."
    case "verification_failed":
      return "Too many wrong codes, so this one no longer works. Send a new code."
    case "verification_already_verified":
      return "This address is already confirmed. Sign in to go on."
    case "resource_not_found":
    case "sign_up_not_found":
      return "This sign-up has timed out. Use the link below to change the address and start again."
  }
  const first = (err as ErrorLike | null)?.errors?.[0]
  const message = first?.longMessage || first?.message
  if (typeof message === "string" && message) return message
  return doing === "verify"
    ? "We could not check the code. Check your connection and try again."
    : "We could not send a new code. Check your connection and try again."
}

type PendingSignUp = {
  status: string | null
  emailAddress: string | null
  missingFields: readonly string[]
  unverifiedFields: readonly string[]
  verifications: {
    emailAddress: { status: string | null; strategy: string | null; expireAt: Date | null }
  }
}

/** True when a sign-up only waits for a code that was sent and still works. */
export function awaitsEmailCode(signUp: PendingSignUp, now = Date.now()): boolean {
  const { status, strategy, expireAt } = signUp.verifications.emailAddress
  return (
    signUp.status === "missing_requirements" &&
    !!signUp.emailAddress &&
    signUp.missingFields.length === 0 &&
    signUp.unverifiedFields.length === 1 &&
    signUp.unverifiedFields[0] === "email_address" &&
    status === "unverified" &&
    strategy === "email_code" &&
    !!expireAt &&
    expireAt.getTime() > now
  )
}
