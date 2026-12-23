import type { AddWebsiteRequest } from "../api/types"
import { CHECK_NAME_MAX_LENGTH, validateCheckName } from "../../functions/src/check-name.ts"

/**
 * What an UptimeRobot monitor becomes here, and what does not come along.
 *
 * Pure rules: no network, no React. Field names follow `MonitorDto` in
 * https://cdn.uptimerobot.com/api/openapi.yaml (API v3). Their spec leaves the
 * type of several fields open, so nothing about the shape is taken on trust.
 *
 * The rule behind every choice: never create a check that reports a healthy
 * site as down. What we can't carry over safely is left out and said.
 */

export interface ImportRow {
  key: string
  name: string
  address: string
  typeLabel: string
  /** Seconds between checks at UptimeRobot, or null when they did not say. */
  theirSeconds: number | null
  /** Seconds between checks here, on this plan. */
  seconds: number
  paused: boolean
  /** UptimeRobot said so. Neither this nor `paused` means we could not tell. */
  running: boolean
  /** What is different or missing after the move. */
  notes: string[]
  /** Why it can't come over at all. Then there is no `request`. */
  blocked?: string
  request?: AddWebsiteRequest
}

export interface ImportContext {
  /** Fastest interval on the plan. */
  minIntervalSeconds: number
  /** Addresses of the checks the account already has. */
  existingUrls: string[]
}

/** RATE_LIMIT_CHECKS_PER_DAY in functions/src/config.ts. The server decides. */
export const MAX_IMPORT_PER_DAY = 500

const DEFAULT_SECONDS = 300
const SLOWEST_SECONDS = 24 * 60 * 60

const TYPE_LABELS: Record<string, string> = {
  HTTP: "Website",
  KEYWORD: "Keyword",
  API: "API",
  PING: "Ping",
  PORT: "Port",
  UDP: "UDP",
  DNS: "DNS",
  HEARTBEAT: "Heartbeat",
  VISUAL_COMPARISON: "Website change",
  THIRD_PARTY_SERVICE: "Third party service",
}

/** Types we don't create from a list, and why. */
const TYPE_BLOCKS: Record<string, string> = {
  DNS: "DNS checks can't be imported yet. Add it with Add Check.",
  HEARTBEAT: "A heartbeat needs a new ping address in your job. Add it with Add Check.",
  VISUAL_COMPARISON: "We don't compare how a page looks.",
  THIRD_PARTY_SERVICE: "We don't follow other companies' status pages this way.",
}

const REDIRECT_CODES = [300, 301, 302, 303, 304, 305, 307, 308]
const KNOWN_CODES = [
  200, 201, 202, 203, 204, 205, 206, 207, 208, 226,
  ...REDIRECT_CODES,
  400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418,
  421, 422, 423, 424, 425, 426, 428, 429, 431, 451,
  500, 501, 502, 503, 504, 505, 506, 507, 508, 510, 511,
]

type Fields = Record<string, unknown>

const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
const upper = (v: unknown): string => text(v).toUpperCase()
/** A named setting. Left out means their default, anything that is not a name is "?" and never matches. */
const setting = (v: unknown, whenLeftOut: string): string =>
  v === null || v === undefined || v === "" ? whenLeftOut : upper(v) || "?"

/** The statuses of a monitor that is being watched. PAUSED is the other one they document. */
const RUNNING = ["STARTED", "UP", "LOOKS_DOWN", "DOWN"]

/** Same key as getCanonicalUrlKey in functions/src/check-helpers.ts, which finds duplicates on the server. */
export function addressKey(raw: string): string {
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/\.$/, "")
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname || "/"
    return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${path}${url.search}`
  } catch {
    return raw.trim().toLowerCase()
  }
}

/** False when there is a status code rule we would have to guess at. */
export function canReadStatusCodes(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true
  return Array.isArray(raw) && raw.every((c) => /^[1-5](xx|\d\d)$/i.test(String(c).trim()))
}

/** "2xx" and "404" as they write them, to the plain codes we store. */
export function expandStatusCodes(raw: unknown): number[] {
  const wanted = Array.isArray(raw) ? raw.map((c) => String(c).trim().toLowerCase()) : []
  const codes = new Set<number>()
  for (const item of wanted) {
    if (/^[1-5]xx$/.test(item)) {
      for (const code of KNOWN_CODES) if (String(code)[0] === item[0]) codes.add(code)
    } else if (/^[1-5]\d\d$/.test(item)) {
      codes.add(Number(item))
    }
  }
  // Their documented default.
  if (codes.size === 0) return expandStatusCodes(["2xx", "3xx"])
  return [...codes].sort((a, b) => a - b)
}

function isWebAddress(raw: string): boolean {
  try {
    return /^https?:$/.test(new URL(raw).protocol)
  } catch {
    return false
  }
}

/** The bare host of a ping, port or UDP monitor, ready to put in a URL. */
function hostOf(raw: string): string | null {
  const bare = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
  const isBareIpv6 = !bare.startsWith("[") && (bare.match(/:/g)?.length ?? 0) > 1
  try {
    return new URL(`http://${isBareIpv6 ? `[${bare}]` : bare}`).hostname || null
  } catch {
    return null
  }
}

function base64(value: string): string {
  let binary = ""
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function cleanName(raw: unknown, fallback: string): string {
  const spaced = text(raw).replace(/\s+/g, " ").slice(0, CHECK_NAME_MAX_LENGTH).trim()
  const result = validateCheckName(spaced)
  return (result.ok && result.name) || fallback.slice(0, CHECK_NAME_MAX_LENGTH)
}

type Mapped = { request: AddWebsiteRequest; notes: string[] } | { blocked: string }

function mapSocket(m: Fields, type: "tcp" | "udp"): Mapped {
  const host = hostOf(text(m.url))
  const port = Number(m.port)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { blocked: "UptimeRobot gave no valid host and port for it." }
  }
  const alertWhen = type === "tcp" ? setting(m.portAlertCondition, "CLOSED") : "CLOSED"
  if (alertWhen === "OPEN") {
    return { blocked: "It alerts when the port is open. We can only alert when a port is closed." }
  }
  if (alertWhen !== "CLOSED") return { blocked: "We could not read when it alerts. Add it with Add Check." }
  return {
    request: { url: `${type}://${host}:${port}`, type },
    notes: type === "udp" ? ["We send an empty packet and do not measure packet loss."] : [],
  }
}

function mapHttp(m: Fields, type: string): Mapped {
  let url = text(m.url)
  if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`
  if (!isWebAddress(url)) {
    return { blocked: "UptimeRobot gave no valid web address for it." }
  }

  const notes: string[] = []
  const headers: Record<string, string> = {}
  const theirHeaders = m.customHttpHeaders ?? {}
  const noHeaders = theirHeaders === "" || (Array.isArray(theirHeaders) && theirHeaders.length === 0)
  if (!noHeaders) {
    const entries = isObject(theirHeaders) ? Object.entries(theirHeaders) : null
    // Without a header it needs, a healthy site can answer with an error.
    if (!entries || entries.some(([, v]) => typeof v !== "string" && typeof v !== "number")) {
      return { blocked: "We could not read its custom headers. Add it with Add Check." }
    }
    for (const [name, value] of entries) headers[name] = String(value)
  }
  if (Object.keys(headers).length > 0) notes.push("Its custom headers are copied too.")

  const auth = setting(m.authType, "NONE")
  if (auth === "HTTP_BASIC") {
    const user = typeof m.httpUsername === "string" ? m.httpUsername : ""
    const password = typeof m.httpPassword === "string" ? m.httpPassword : ""
    if (!user || !password) return { blocked: "It logs in, and UptimeRobot did not give us the login. Add it with Add Check." }
    for (const name of Object.keys(headers)) if (name.toLowerCase() === "authorization") delete headers[name]
    headers.Authorization = `Basic ${base64(`${user}:${password}`)}`
    notes.push("Its login is copied too, as a header.")
  } else if (auth !== "NONE") {
    return { blocked: "It uses a kind of login we can't copy. Add it with Add Check." }
  }

  // They use HEAD by default. We use GET, which more servers answer correctly.
  const method = setting(m.httpMethodType, "HEAD")
  const sendsData = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE"
  if (!sendsData && method !== "HEAD" && method !== "GET") {
    return { blocked: method === "?" ? "We could not read its request method." : `It uses the ${method} method, which we don't support.` }
  }

  let body = ""
  const data = m.postValueData
  const hasData = typeof data === "string"
    ? data.trim() !== ""
    : typeof data === "object" && data !== null ? Object.keys(data).length > 0 : data !== null && data !== undefined
  if (sendsData && hasData) {
    if (upper(m.postValueType) === "KEY_VALUE") return { blocked: "It sends form data. We can only send JSON." }
    body = typeof data === "string" ? data : JSON.stringify(data)
    try {
      JSON.parse(body)
    } catch {
      return { blocked: "The data it sends is not JSON, and we can only send JSON." }
    }
  }

  if (!canReadStatusCodes(m.successHttpResponseCodes)) {
    return { blocked: "We could not read which status codes count as up. Add it with Add Check." }
  }
  const codes = expandStatusCodes(m.successHttpResponseCodes)
  // They judge the page a redirect ends on. We judge the first answer, so
  // without this a redirecting site would be reported down.
  if (m.followRedirections !== false && !codes.some((c) => REDIRECT_CODES.includes(c))) {
    codes.push(...REDIRECT_CODES)
    notes.push("A redirect counts as up here. We do not follow it.")
  }

  // Not copied on purpose: we read the first 8 KB of a page and do not follow
  // redirects, so a rule that passes there could report the site down here.
  if (type === "KEYWORD") {
    const keyword = text(m.keywordValue)
    notes.push(`Its keyword rule${keyword ? ` ("${keyword.length > 40 ? `${keyword.slice(0, 40)}...` : keyword}")` : ""} is not copied. We only check that the page answers.`)
  }
  if (type === "API") notes.push("Its rules for the JSON answer are not copied. We only check that it answers.")
  if (Number(m.responseTimeThreshold) > 0 && text(m.responseTimeThresholdMode).toLowerCase() !== "off") {
    notes.push("Its slow response alert is not copied.")
  }

  return {
    request: {
      url,
      type: sendsData || type === "API" ? "rest_endpoint" : "website",
      httpMethod: sendsData ? (method as AddWebsiteRequest["httpMethod"]) : "GET",
      expectedStatusCodes: codes,
      ...(Object.keys(headers).length > 0 ? { requestHeaders: headers } : {}),
      ...(body ? { requestBody: body } : {}),
    },
    notes,
  }
}

function mapByType(m: Fields, type: string): Mapped {
  if (TYPE_BLOCKS[type]) return { blocked: TYPE_BLOCKS[type] }
  switch (type) {
    case "HTTP":
    case "KEYWORD":
    case "API":
      return mapHttp(m, type)
    case "PORT":
      return mapSocket(m, "tcp")
    case "UDP":
      return mapSocket(m, "udp")
    case "PING": {
      const host = hostOf(text(m.url))
      return host
        ? { request: { url: `ping://${host}`, type: "ping" }, notes: [] }
        : { blocked: "UptimeRobot gave no valid host for it." }
    }
    default:
      return { blocked: "We don't know this kind of monitor." }
  }
}

function mapMonitor(raw: unknown, index: number, minIntervalSeconds: number): ImportRow {
  const m = isObject(raw) ? raw : {}
  const type = upper(m.type)
  const mapped = mapByType(m, type)
  const request = "request" in mapped ? mapped.request : undefined

  const given = Number(m.interval)
  const theirSeconds = Number.isFinite(given) && given > 0 ? given : null
  const seconds = Math.min(SLOWEST_SECONDS, Math.max(minIntervalSeconds, theirSeconds ?? DEFAULT_SECONDS))

  const port = Number(m.port)
  const theirAddress = text(m.url) + ((type === "PORT" || type === "UDP") && port > 0 ? `:${port}` : "")
  const address = request?.url ?? theirAddress
  const name = cleanName(m.friendlyName, address || "Unnamed monitor")
  const paused = upper(m.status) === "PAUSED"
  const running = RUNNING.includes(upper(m.status))
  const notes = "notes" in mapped ? mapped.notes : []
  if (request && !paused && !running) notes.push("UptimeRobot did not say if it is running. It starts here if you choose it.")

  return {
    key: `${typeof m.id === "number" || typeof m.id === "string" ? m.id : "row"}-${index}`,
    name,
    address,
    typeLabel: TYPE_LABELS[type] ?? "Unknown type",
    theirSeconds,
    seconds,
    paused,
    running,
    notes,
    ...("blocked" in mapped ? { blocked: mapped.blocked } : {}),
    ...(request ? { request: { ...request, name, checkFrequency: seconds / 60 } } : {}),
  }
}

/** Every monitor as a preview row, in their order. */
export function planUptimeRobotImport(monitors: unknown[], context: ImportContext): ImportRow[] {
  const rows = monitors.map((m, i) => mapMonitor(m, i, context.minIntervalSeconds))

  // One check per address, like the server. A running monitor wins over a
  // paused one, so moving never swaps a live watch for a sleeping one.
  const existing = new Set(context.existingUrls.map(addressKey))
  const claimed = new Set<string>()
  const block = (row: ImportRow, reason: string) => {
    row.blocked = reason
    row.notes = []
    delete row.request
  }
  for (const row of [...rows.filter((r) => r.running), ...rows.filter((r) => !r.running)]) {
    if (!row.request) continue
    const key = addressKey(row.request.url)
    if (existing.has(key)) block(row, "You already have a check for this address.")
    else if (claimed.has(key)) block(row, "Another monitor in this list has the same address.")
    else claimed.add(key)
  }
  return rows
}

/** How many more checks can be added now. */
export function importRoom(maxChecks: number, checkCount: number): number {
  return Math.min(MAX_IMPORT_PER_DAY, Math.max(0, maxChecks - checkCount))
}

/** Ticked from the start: running monitors, first come, until the plan is full. */
export function defaultSelection(rows: ImportRow[], room: number): Set<string> {
  return new Set(rows.filter((r) => r.request && r.running).slice(0, room).map((r) => r.key))
}

export function selectedRequests(rows: ImportRow[], selected: ReadonlySet<string>): AddWebsiteRequest[] {
  return rows.flatMap((r) => (r.request && selected.has(r.key) ? [r.request] : []))
}

/** The column names of their Bulk Upload template, already lower case with underscores. */
export const isUptimeRobotTemplate = (columns: string[]): boolean => columns.includes("url_ip")

/**
 * A filled-in Bulk Upload template, one check per usable row.
 * Their interval is in seconds, ours in a CSV is in minutes, so these rows
 * take the same way as monitors from the API and never our own CSV rules.
 * https://help.uptimerobot.com/en/articles/12088840
 */
export function requestsFromTemplate(columns: string[], rows: string[][], minIntervalSeconds: number): AddWebsiteRequest[] {
  return rows.flatMap((fields) => {
    const cell = (name: string) => fields[columns.indexOf(name)]?.trim() ?? ""
    const row = mapMonitor(
      {
        type: cell("type") || "HTTP",
        url: cell("url_ip"),
        interval: cell("interval"),
        friendlyName: cell("friendly_name"),
        port: cell("port"),
      },
      0,
      minIntervalSeconds,
    )
    return row.request ? [row.request] : []
  })
}
