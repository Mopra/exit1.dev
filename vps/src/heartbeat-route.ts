/** What to do with a ping for a token this runner does not know. */

/** How long a sender is asked to wait while the runner starts. Loading takes seconds. */
export const NOT_READY_RETRY_AFTER_S = 10;

/**
 * - `forward`: ask the other region once.
 * - `not_ready`: 503. We do not know our own checks yet.
 * - `not_found`: 404.
 *
 * The server listens before the checks are loaded, because the live socket and
 * the health line need it. Until then a 404 would be wrong: the sender takes it
 * for a deleted check, and the other region remembers it for a minute
 * (heartbeat-forward.ts), so it would turn away pings sent after the start too.
 *
 * The other region is still asked while we load, so a ping for one of its
 * checks counts. What its 404 means then is up to the forwarder.
 */
export function routeUnknownPing(p: { indexLoaded: boolean; mayForward: boolean }): 'forward' | 'not_ready' | 'not_found' {
  if (p.mayForward) return 'forward';
  return p.indexLoaded ? 'not_found' : 'not_ready';
}
