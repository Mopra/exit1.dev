/**
 * Hosts whose firewall blocks our probe servers for a few minutes at a time.
 *
 * Unlike probe-blockers.ts (packets dropped, nothing ever connects), these
 * hosts accept the connection and then reset it. It starts with one 403 from
 * the web server, then every site on the address resets for about 5 minutes
 * while ordinary visitors get 200. Both regions are often blocked at once, so
 * the peer region "confirms" a DOWN that is not real.
 *
 * A failure counts as "no reading" only when ALL of these hold:
 *  1. the address is on the hand-kept list below,
 *  2. this region got a connection reset or a 403,
 *  3. the peer region was reached and got a reset or a 403 too,
 *  4. the address answered one of us with a 403 in the last 10 minutes, or we
 *     have watched it for less than that and can not know (after a restart),
 *  5. this check has been without a real reading for less than 15 minutes.
 *
 * Timeouts, unreachable and refused connections never qualify. Rule 4 makes an
 * entry go quiet by itself when the host stops blocking us. Rule 5 bounds what
 * the rule can hide: an outage that looks exactly like a block is reported at
 * most 15 minutes (plus the wait for the next probe) late.
 *
 * Add an address only after confirming that it resets us while the sites
 * answer from elsewhere.
 */
export const KNOWN_BLOCKING_HOSTS: Readonly<Record<string, string>> = {
  // Blocks both VPSes about 100 times a day (measured 2026-12-12 to 12-23).
  "212.5.51.96": "zen2.coolice.host",
};

export const HOST_BLOCK_REFUSAL_WINDOW_MS = 10 * 60 * 1000;
export const HOST_BLOCK_MAX_MS = 15 * 60 * 1000;

export type HostBlockReading = {
  status?: string | null;
  statusCode?: number | null;
  error?: string | null;
};

export type HostBlockPeerReading = HostBlockReading & { reachable: boolean };

/**
 * Node's two messages for a connection the other side cut after it was opened.
 * Text, not error codes, because the peer region only sends us the message.
 */
const RESET_MESSAGE = /^(read ECONNRESET|socket hang up)$/;

/** True when a failed reading has the shape of a block: a reset or a 403. */
export function isBlockShaped(reading: HostBlockReading): boolean {
  if (reading.status !== "offline") return false;
  if (reading.statusCode === 403) return true;
  return !reading.statusCode && RESET_MESSAGE.test(reading.error ?? "");
}

export function blockingHostName(address: string | null | undefined): string | undefined {
  return address && Object.hasOwn(KNOWN_BLOCKING_HOSTS, address) ? KNOWN_BLOCKING_HOSTS[address] : undefined;
}

export function describeHostBlock(host: string, reading: HostBlockReading): string {
  const cause = reading.statusCode === 403 ? "HTTP 403" : "connection reset";
  return `Probe blocked: ${host} is refusing our monitoring servers (${cause}). Not counted as downtime.`;
}

/**
 * A single reading with no peer answer beside it ("Check now"). Such a reading
 * must not flip a check on its own; the scheduled probes decide.
 */
export function isPossibleHostBlock(address: string | null | undefined, reading: HostBlockReading): boolean {
  return blockingHostName(address) !== undefined && isBlockShaped(reading);
}

/** Remembers recent 403s per address and how long each check has gone without a reading. */
export class HostBlockTracker {
  private readonly lastRefusalAt = new Map<string, number>();
  private readonly noReadingSince = new Map<string, number>();
  /**
   * First probe of each address by this process. A restart in the middle of a
   * block forgets the 403 that started it, and without this every site on the
   * address would be reported down by the resets that follow.
   */
  private readonly watchedSince = new Map<string, number>();

  /** The host's name when this failure is a block and must not count, else null. */
  evaluate(input: {
    checkId: string;
    address: string | null | undefined;
    reading: HostBlockReading;
    peer: HostBlockPeerReading | null;
    now: number;
  }): string | null {
    const { checkId, address, reading, peer, now } = input;
    const host = blockingHostName(address);
    if (!address || !host) {
      this.noReadingSince.delete(checkId);
      return null;
    }

    const watchedSince = this.watchedSince.get(address) ?? now;
    this.watchedSince.set(address, watchedSince);

    if (reading.statusCode === 403 || (peer?.reachable && peer.statusCode === 403)) {
      this.lastRefusalAt.set(address, now);
    }

    // Either region got through: that is a real reading, start over.
    if (reading.status !== "offline" || (peer?.reachable && peer.status === "online")) {
      this.noReadingSince.delete(checkId);
      return null;
    }

    if (!isBlockShaped(reading) || !peer?.reachable || !isBlockShaped(peer)) return null;

    const refusedAt = this.lastRefusalAt.get(address) ?? watchedSince;
    if (now - refusedAt > HOST_BLOCK_REFUSAL_WINDOW_MS) return null;

    const since = this.noReadingSince.get(checkId) ?? now;
    this.noReadingSince.set(checkId, since);
    return now - since < HOST_BLOCK_MAX_MS ? host : null;
  }
}

/** One per process: each VPS runner sees every check of its own region. */
export const hostBlockTracker = new HostBlockTracker();
