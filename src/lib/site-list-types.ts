import { readAddress } from './bulk-import.ts';
import { hostOf } from './monitor-host.ts';
import { TYPE_BLOCKS, TYPE_LABELS } from './uptimerobot-import.ts';

/**
 * A pasted sheet with a type column, as UptimeRobot has it. A ping or port row
 * read as a website would report a healthy server as down, so each row becomes
 * its own kind of check, or is shown with the reason it can't. Pure rules.
 */

export interface MonitorRow {
  /** UptimeRobot's name for the type, like "PING". Anything else is an unknown type. */
  type: string;
  host: string;
  port: string;
  name: string;
}

export const NOT_CERTAIN = 'Put one address on each line, in quotes if it holds a comma.';

const TYPE_TITLES = new Set(['type', 'monitor type', 'check type']);
/** Titles that only a list of monitors has. */
const MONITOR_TITLES = new Set(['url/ip', 'url ip', 'friendly name']);

/** Bulk Import makes these a plain website check and says so. Here there is no room to say it, so they wait. */
const RULES_LEFT_OUT: Record<string, string> = {
  KEYWORD: 'Keyword rules do not come along. Add this one by hand.',
  API: 'Rules for the JSON answer do not come along. Add this one by hand.',
};

const plain = (type: string): string => type.toUpperCase().replace(/\(S\)/, '').replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');

const TYPE_NAMES = new Map<string, string>([
  ...Object.keys(TYPE_LABELS).map((type): [string, string] => [type, type]),
  ...Object.entries(TYPE_LABELS).map(([type, label]): [string, string] => [plain(label), type]),
  ['', 'HTTP'], ['HTTPS', 'HTTP'], ['HTTP_HTTPS', 'HTTP'], ['HTTP_S', 'HTTP'],
  ['TCP', 'PORT'], ['TCP_PORT', 'PORT'], ['ICMP', 'PING'], ['CRON', 'HEARTBEAT'], ['CRON_JOB', 'HEARTBEAT'],
]);

/**
 * The type of each row. "HTTP" for all when there is no type column, or when it
 * is about something else, like "Website" and "Shop" in a list of clients.
 */
export function sheetTypes(titles: string[], rows: string[][]): (cells: string[]) => string {
  const column = titles.findIndex((title) => TYPE_TITLES.has(title));
  const nameOf = (cells: string[]) => plain(cells[column] ?? '');
  const isMonitors = column >= 0 && (titles.some((title) => MONITOR_TITLES.has(title))
    || rows.some((cells) => !['', 'WEBSITE'].includes(nameOf(cells)) && TYPE_NAMES.has(nameOf(cells))));
  return (cells) => (isMonitors ? TYPE_NAMES.get(nameOf(cells)) ?? 'UNKNOWN' : 'HTTP');
}

const UNKNOWN_LABEL = 'Unknown type';
const MARK = ' \u00b7 ';

/**
 * A row that stayed behind is shown as "Port \u00b7 db.acme.com". When it comes back
 * to be fixed there are no titles above it, so the type has to be in the line.
 */
export function markedRow(line: string): MonitorRow | null {
  const [label, ...rest] = line.trim().split(MARK);
  const type = label === UNKNOWN_LABEL ? 'UNKNOWN' : Object.keys(TYPE_LABELS).find((key) => TYPE_LABELS[key] === label);
  return rest.length > 0 && type && type !== 'HTTP' ? { type, host: rest.join(MARK), port: '', name: '' } : null;
}

/** The address of the check, or the row as it is shown and why it stays behind. Not for HTTP rows. */
export function readMonitorRow({ type, host, port: portCell, name }: MonitorRow): { url: string } | { address: string; reason: string } {
  const notRead = (reason: string, shown = host || name) => ({ address: `${TYPE_LABELS[type] ?? UNKNOWN_LABEL}${MARK}${shown}`, reason });

  const blocked = RULES_LEFT_OUT[type] ?? TYPE_BLOCKS[type];
  if (blocked) return notRead(blocked);
  const kind = type === 'PING' ? 'ping' : type === 'PORT' ? 'tcp' : type === 'UDP' ? 'udp' : null;
  if (!kind) return notRead("We don't know this kind of monitor. Add it by hand.");
  // More than one thing in the cell: half of it is never used.
  if (/[\s,;|]/.test(host)) return notRead(NOT_CERTAIN);

  const port = /^\d+$/.test(portCell) ? portCell : '';
  const bare = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const ownPort = bare.match(/^[^:/?#]+:(\d+)(?=[/?#]|$)/)?.[1];
  if (kind !== 'ping' && port && ownPort && port !== ownPort) {
    return notRead(`It has two ports, ${ownPort} and ${port}. Write the right one.`, hostOf(bare) ?? host);
  }
  const address = readAddress(kind !== 'ping' && port && !ownPort && !bare.includes('@') ? `${hostOf(bare) ?? bare}:${port}` : bare, kind);
  return 'problem' in address ? notRead(address.problem) : { url: address.url };
}
