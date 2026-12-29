/**
 * Turning a failed callable into something to show. Pure: no Firebase, no React.
 */
export interface CallableError {
  message?: string
  code?: string
  details?: { retryAfterSeconds?: number }
}

const FIREBASE_ERROR_MESSAGES: Record<string, string> = {
  'functions/cors': 'CORS error: Please check your browser settings or try again later',
  'functions/unauthenticated': 'Authentication required. Please sign in again',
  'functions/permission-denied': 'Permission denied. You may not have access to this resource',
  'functions/deadline-exceeded': 'Request timed out. Please try a shorter time range',
  'functions/resource-exhausted': 'Service temporarily unavailable. Please try again in a moment',
  'functions/invalid-argument': 'Invalid request. Please try again',
  'functions/not-found': 'Requested data was not found',
}

/** Codes our own handlers refuse with, and then say why in the message. */
const REFUSAL_CODES = new Set([
  'functions/permission-denied',
  'functions/invalid-argument',
  'functions/failed-precondition',
  'functions/already-exists',
  'functions/not-found',
  'functions/resource-exhausted',
])

/**
 * The server's own reason for refusing, or null. Firebase puts the bare code in
 * the message when the platform, not our handler, turned the call away.
 */
export function serverReason(error: unknown): string | null {
  const { code, message } = (error ?? {}) as CallableError
  if (!code || !REFUSAL_CODES.has(code) || !message?.trim()) return null
  const bare = message.trim().toLowerCase().replace(/[\s_]+/g, '-')
  return bare === code.slice('functions/'.length) ? null : message
}

/** 'server' shows the handler's own reason; a map replaces the text per code. */
export type ErrorWording = 'server' | Record<string, string>

export function getErrorMessage(error: unknown, fallback: string, wording?: ErrorWording): string {
  if (!error || typeof error !== 'object') return fallback
  const e = error as CallableError

  // Rate-limit with retry header
  const retryAfter = Number(e.details?.retryAfterSeconds)
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return `Rate limit exceeded. Try again in ${retryAfter}s.`
  }

  if (wording === 'server') {
    const reason = serverReason(e)
    if (reason) return reason
  }

  // Per-method overrides, then the shared map, then the raw message
  if (e.code) {
    const override = typeof wording === 'object' ? wording[e.code] : undefined
    if (override) return override
    const mapped = FIREBASE_ERROR_MESSAGES[e.code]
    if (mapped) return mapped
  }

  return e.message || fallback
}

/** A failed ApiResponse as an error to throw, with the server's code kept. */
export function responseError(response: { error?: string; code?: string }, fallback: string): Error & { code?: string } {
  return Object.assign(new Error(response.error || fallback), response.code ? { code: response.code } : {})
}
