/**
 * Pure rule: may the customer's own request headers (Authorization, API keys)
 * go along to the next hop of a redirect? Only to the site they were set for.
 */

/**
 * True for the same origin (scheme, host and port), and for the usual upgrade
 * from http to https on the same host with default ports. The URL parser
 * leaves out a default port, so an empty port means the default one.
 */
export function keepsCustomHeaders(fromUrl: string, toUrl: string): boolean {
  const from = new URL(fromUrl);
  const to = new URL(toUrl);
  if (from.origin === to.origin) return true;
  return from.protocol === "http:" && to.protocol === "https:" &&
    from.hostname === to.hostname && from.port === "" && to.port === "";
}
