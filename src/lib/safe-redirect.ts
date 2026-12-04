/**
 * Resolve a redirect target taken from the URL (`?next`, `__clerk_redirect_url`)
 * to a same-origin path, or to `fallback` when it is anything else.
 *
 * A plain "starts with / but not //" test is not enough: browsers read a
 * backslash as a forward slash, so `/\evil.tld` resolves to `//evil.tld`, and
 * tabs or newlines inside a URL are dropped before parsing. Both are refused
 * outright, then the value is parsed and its origin compared with ours.
 */
export function safeRedirectPath(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;

  try {
    const origin = window.location.origin;
    const url = new URL(raw, origin);
    if (url.origin !== origin) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}
