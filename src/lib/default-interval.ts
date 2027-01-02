import type { AddWebsiteRequest } from "../api/types.ts"
import { sendRows, type SendBatch } from "./bulk-add.ts"
import { getMinCheckIntervalSecondsForTier, type TierKey } from "./subscription.ts"

/**
 * The interval a new check starts on in the app when nobody chose one: every
 * minute where the plan allows it, which includes the free week, else the fastest
 * Free has. Never faster than a minute, also on plans that can go faster: a long
 * list at 15 seconds is a lot of load for something nobody asked for.
 * The public API and MCP keep their own default, in functions/src/config.ts.
 */
const PAID_DEFAULT_SECONDS = 60

const FREE_SECONDS = getMinCheckIntervalSecondsForTier("free")

/** The fastest interval someone can pick in the free week. The server must allow it too. */
const FREE_WEEK_FASTEST_SECONDS = getMinCheckIntervalSecondsForTier("nano")

/** In minutes, as on a check: every interval the app gives a new check by itself. */
export const DEFAULT_MINUTES: readonly number[] = [PAID_DEFAULT_SECONDS / 60, FREE_SECONDS / 60]

/** Checks that send a probe. A heartbeat waits for a call, and the rest have a pace of their own. */
const FAST_TYPES: ReadonlySet<string> = new Set([
  "website", "rest_endpoint", "rest", "redirect", "tcp", "udp", "ping", "websocket",
])

export function defaultIntervalSeconds(tier: TierKey, type: string = "website"): number {
  if (!FAST_TYPES.has(type)) return FREE_SECONDS
  return Math.max(PAID_DEFAULT_SECONDS, getMinCheckIntervalSecondsForTier(tier))
}

/** The fastest interval this account can pick. DNS checks have their own, slower limit. */
export function fastestIntervalSeconds(tier: TierKey, inFreeWeek: boolean): number {
  return inFreeWeek ? FREE_WEEK_FASTEST_SECONDS : getMinCheckIntervalSecondsForTier(tier)
}

/** Gives every row that names no interval the default. A row with its own keeps it. */
export function withDefaultInterval<T extends AddWebsiteRequest>(rows: T[], tier: TierKey): T[] {
  return rows.map((row) => row.checkFrequency === undefined
    ? { ...row, checkFrequency: defaultIntervalSeconds(tier, row.type) / 60 }
    : row)
}

/**
 * The minutes to try again with when the server refused a new check because its
 * plan does not allow the speed, or null when that was not the reason. The app
 * only offers speeds it believes are allowed, but the free week can end between
 * opening a form and saving it. Free's speed is allowed on every plan.
 */
export function slowerAfterRefusal(error: string | undefined, minutes: number): number | null {
  // validateCheckFrequencyForTier in functions/src/config.ts words it this way.
  // DNS checks have a refusal of their own, which Free's speed does not solve.
  const tooShort = /(?<!DNS )check interval too short/i.test(error ?? "")
  return tooShort && minutes < FREE_SECONDS / 60 ? FREE_SECONDS / 60 : null
}

/**
 * bulkAddChecks with that second try for the rows that need it. A row that asked
 * for more than the plan gives to begin with keeps its refusal.
 */
export function withSlowerTry(send: SendBatch, fastestSeconds: number, onSlowed: () => void): SendBatch {
  return async (batch) => {
    const answer = await send(batch)
    const results = answer.data?.results
    if (!answer.success || !results) return answer
    const again = results.flatMap((result, i) => {
      const minutes = batch[i]?.checkFrequency
      if (result.success || minutes === undefined || minutes * 60 < fastestSeconds) return []
      const slower = slowerAfterRefusal(result.error, minutes)
      return slower === null ? [] : [{ i, row: { ...batch[i], checkFrequency: slower } }]
    })
    if (again.length === 0) return answer
    // A lost reply is told as one: the sites may be there, so "too short" would be wrong.
    const second = await sendRows(again.map(({ row }) => row), send)
    const merged = [...results]
    again.forEach(({ i }, n) => {
      if (second[n]) merged[i] = second[n]
    })
    if (again.some(({ i }) => merged[i].success)) onSlowed()
    return { ...answer, data: { results: merged } }
  }
}

const every = (seconds: number): string =>
  seconds === 60 ? "every minute"
    : seconds < 60 ? `every ${seconds} seconds`
      : `every ${Math.round(seconds / 60)} minutes`

const isWeekSpeed = (seconds: number, inFreeWeek: boolean) => inFreeWeek && seconds < FREE_SECONDS

/**
 * How often a new check runs. In the free week a speed Free does not have comes
 * with what happens next, so nobody is surprised when the week ends.
 */
export function speedLine(seconds: number, inFreeWeek: boolean): string {
  return isWeekSpeed(seconds, inFreeWeek)
    ? `Checked ${every(seconds)} now. When your free week ends, it's ${every(FREE_SECONDS)} on Free.`
    : `Checked ${every(seconds)}.`
}

/** The same for an import, where rows can name an interval. Null when there is nothing to tell. */
export function importSpeedLine(
  rows: Pick<AddWebsiteRequest, "checkFrequency" | "type">[],
  tier: TierKey,
  inFreeWeek: boolean,
): string | null {
  if (rows.length === 0) return null
  const open = rows.filter((row) => row.checkFrequency === undefined)
  const speeds = [...new Set(open.map((row) => defaultIntervalSeconds(tier, row.type)))].sort((a, b) => a - b)
  const [speed] = speeds
  if (open.length === rows.length && speeds.length === 1) return speedLine(speed, inFreeWeek)

  const fastRow = rows.some((row) => isWeekSpeed(
    row.checkFrequency === undefined ? defaultIntervalSeconds(tier, row.type) : row.checkFrequency * 60,
    inFreeWeek,
  ))
  const lines = [
    ...(open.length === rows.length ? [`Checked ${every(speed)}.`]
      : open.length > 0 ? [`Rows without an interval are checked ${every(speed)}.`] : []),
    ...(speeds.length > 1 ? [`DNS checks run ${every(speeds[1])}.`] : []),
    ...(fastRow ? [`When your free week ends, the faster ones run ${every(FREE_SECONDS)} on Free.`] : []),
  ]
  return lines.length > 0 ? lines.join(" ") : null
}

/** Said after adding, when the server only took Free's speed. */
export function slowedLine(one: boolean, inFreeWeek: boolean): string {
  const runs = one ? "this check runs" : "new checks run"
  return inFreeWeek
    ? `Your free week is over, so ${runs} ${every(FREE_SECONDS)}.`
    : `${runs[0].toUpperCase()}${runs.slice(1)} ${every(FREE_SECONDS)}.`
}
