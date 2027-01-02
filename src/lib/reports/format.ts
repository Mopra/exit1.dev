// Words and numbers on the Reports page. Pure: every zone and every clock is passed in.

const MINUTE = 60_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "59 min", "1 h", "1 h 5 min". From 48 hours: "2 days", "5 days 3 h". */
export function formatDuration(ms: number): string {
  if (ms <= 0) return "0 min";
  if (ms < MINUTE) return "under 1 min";
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return twoUnits(`${Math.floor(minutes / 60)} h`, minutes % 60, "min");
  const hours = Math.round(minutes / 60);
  return twoUnits(`${Math.floor(hours / 24)} days`, hours % 24, "h");
}

/** Nothing rounded away above a minute: "2 days 3 min", "27 days 20 h 5 min". For a table, where the rows must add up. */
export function formatExact(ms: number): string {
  if (ms < MINUTE) return formatDuration(ms);
  const minutes = Math.round(ms / MINUTE);
  const days = Math.floor(minutes / 1440);
  const parts = [[days, days === 1 ? "day" : "days"], [Math.floor(minutes / 60) % 24, "h"], [minutes % 60, "min"]] as const;
  return parts.filter(([n]) => n).map(([n, unit]) => `${n} ${unit}`).join(" ");
}

function twoUnits(whole: string, rest: number, unit: string): string {
  return rest ? `${whole} ${rest} ${unit}` : whole;
}

/** "about 15 min". Under a minute is already vague, so it gets no "about". */
export function formatAbout(ms: number): string {
  return ms < MINUTE ? formatDuration(ms) : `about ${formatDuration(ms)}`;
}

/** A response time: "995 ms", "1.6 s". */
export function formatResponseTime(ms: number): string {
  const whole = Math.round(ms);
  return whole < 1000 ? `${whole} ms` : `${(whole / 1000).toFixed(1)} s`;
}

/** "1,000" */
export function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

/** "1 outage", "1,000 outages" */
export function formatCount(n: number, word: string, plural = `${word}s`): string {
  return `${formatNumber(n)} ${n === 1 ? word : plural}`;
}

/** "A, B and C". With more names than `max`: "A, B, C and 4 more". */
export function joinNames(names: readonly string[], max = Infinity): string {
  const parts = names.length > max ? [...names.slice(0, max), `${formatNumber(names.length - max)} more`] : names;
  if (parts.length < 2) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const known = formatters.get(timeZone);
  if (known) return known;
  let made: Intl.DateTimeFormat;
  try {
    made = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  } catch {
    made = formatterFor("UTC"); // the server answers an unknown zone in UTC too
  }
  formatters.set(timeZone, made);
  return made;
}

function partsIn(ms: number, timeZone: string): Record<string, string> {
  return Object.fromEntries(formatterFor(timeZone).formatToParts(ms).map((p) => [p.type, p.value]));
}

/** The local day an instant falls on: "2026-12-17". Same form as AccountReport.days. */
export function dayKeyAt(ms: number, timeZone: string): string {
  const p = partsIn(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** "14:02" */
export function formatTime(ms: number, timeZone: string): string {
  const p = partsIn(ms, timeZone);
  return `${p.hour}:${p.minute}`;
}

/** A time beside the other end of something that took `lengthMs`. Under 2 minutes it has seconds: "12:11:05", or both ends would read the same. */
export function formatTimeNear(ms: number, timeZone: string, lengthMs: number): string {
  const time = formatTime(ms, timeZone);
  return lengthMs < 2 * MINUTE ? `${time}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}` : time;
}

/** "17 Dec" */
export function formatDate(ms: number, timeZone: string): string {
  return formatDay(dayKeyAt(ms, timeZone));
}

/** "17 Dec, 14:02" */
export function formatDateTime(ms: number, timeZone: string): string {
  return `${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}`;
}

// The functions below take a day from AccountReport.days. It is a calendar day, so no zone is involved.

function calendarDay(day: string): { date: number; month: string; weekday: string } {
  const [y, m, d] = day.split("-").map(Number);
  return { date: d, month: MONTHS[m - 1], weekday: WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] };
}

/** "17 Dec" */
export function formatDay(day: string): string {
  const { date, month } = calendarDay(day);
  return `${date} ${month.slice(0, 3)}`;
}

/** "Thursday 17 December" */
export function formatDayLong(day: string): string {
  const { date, month, weekday } = calendarDay(day);
  return `${weekday} ${date} ${month}`;
}

/** "December" */
export function monthName(day: string): string {
  return calendarDay(day).month;
}

/** "Thu" */
export function weekdayShort(day: string): string {
  return calendarDay(day).weekday.slice(0, 3);
}
