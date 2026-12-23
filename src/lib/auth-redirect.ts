/** Whether a link carries the tag the website puts on its links to the app. */
export function isFromWebsite(params: URLSearchParams): boolean {
  return params.has("ref") || params.has("utm_source")
}

/**
 * Where to send a visitor who opened a protected page, or null when they are
 * signed in and may stay.
 *
 * A link with `plan=` comes from one of two places. The website's pricing
 * buttons tag every link with `ref` (buildBillingUrl in its src/lib/cta.ts; it
 * used `utm_source` before that), and that visitor most likely has no account
 * yet, so they get sign-up. Our own emails and the app link to a plan without a
 * tag, and those go to people who already have an account, so they get the
 * normal sign-in page.
 */
export function authRedirect(opts: {
  isSignedIn: boolean
  search: string
  fallbackPath: string
}): string | null {
  if (opts.isSignedIn) return null
  if (opts.fallbackPath !== "/login") return opts.fallbackPath
  const params = new URLSearchParams(opts.search)
  return params.has("plan") && isFromWebsite(params) ? "/sign-up" : "/login"
}
