// Punctuation that only turns up by a slip or a paste (`anna@mail.example,com`,
// `<anna@example.com>`) is refused. Letters of any alphabet are fine.
const EMAIL_SHAPE = /^[^\s@,;:<>()[\]\\"]+@([\p{L}\p{M}\p{N}_-]+\.)+[\p{L}\p{M}\p{N}_-]{2,}$/u

/**
 * Message for an email field, or undefined when the value may be sent on.
 *
 * Deliberately loose. Clerk decides what a real address is, and it mails a code
 * to prove it. The old pattern here only knew letters, digits, dots and hyphens
 * before the @, so it refused `name+exit1@company.com` and `o'brien@company.ie`:
 * people with a working address could not sign up at all.
 */
export function emailFormatError(value: string): string | undefined {
  const email = value.trim()
  if (!email) return "Email is required"
  if (!EMAIL_SHAPE.test(email)) return "Invalid email format"
  return undefined
}
