/**
 * Reading the host out of whatever someone wrote for a ping, port, UDP or
 * WebSocket monitor. Pure rules, shared by every way to import.
 */

/**
 * The bare host, ready to put in a URL, or null when there is none. IPv6 comes
 * back in brackets. A half written IPv4 address is no host: a URL parser reads
 * "1.1.1" as 1.1.0.1, which is someone else's machine.
 */
export function hostOf(raw: string): string | null {
  const bare = raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
  const isBareIpv6 = !bare.startsWith("[") && (bare.split(/[/?#]/)[0].match(/:/g)?.length ?? 0) > 1
  try {
    const host = new URL(`http://${isBareIpv6 ? `[${bare}]` : bare}`).hostname.replace(/\.$/, "")
    if (/^[\d.]+$/.test(host) && !bare.startsWith(host)) return null
    return host || null
  } catch {
    return null
  }
}

/** VALID_PING_HOST in functions/src/check-utils.ts. The ping probe fails on every other host. */
const PING_HOST = /^[a-z0-9]([a-z0-9\-.]*[a-z0-9])?$/i

/**
 * Why our probes can't reach this host, or null when they can. Without this the
 * check would be made and then report a healthy host as down.
 */
export function hostProblem(type: "tcp" | "udp" | "ping" | "websocket", host: string): string | null {
  // The UDP probe takes the brackets off an IPv6 address. The others look it up as a name.
  if (host.startsWith("[")) {
    return type === "udp" ? null : "We can't check an IPv6 address this way yet. Use a host name."
  }
  if (!host.includes(".")) return "This name can't be found from the internet. Use the full host name."
  if (type === "ping" && !PING_HOST.test(host)) return "We can't ping this host name."
  return null
}
