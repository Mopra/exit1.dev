import { parseCSVLine, readAddress, TYPES_LEFT_OUT, type LeftOutRow } from './bulk-import.ts';
import { hostOf } from './monitor-host.ts';
import { cleanAddress, mentionsAddress } from './site-list-rows.ts';
import { TYPE_BLOCKS, TYPE_LABELS } from './uptimerobot-import.ts';

/**
 * Pasted rows that say what kind of monitor they are, as UptimeRobot has it. A
 * ping or port row read as a website would report a healthy server as down, so
 * each row becomes its own kind of check, or is shown with the reason it can't.
 * A sheet that only looks a bit like that is left alone. Pure rules.
 */

/** A row that is shown and not added. */
export interface HeldRow extends LeftOutRow {
  /** We did read it. It is a kind that does not come along. */
  understood?: boolean;
}

export interface MonitorRow {
  /** UptimeRobot's name for the type, like "PING", or one of ours. */
  type: string;
  host: string;
  port: string;
  name: string;
}

export const NOT_CERTAIN = 'Put one address on each line, in quotes if it holds a comma.';
const TWO_ADDRESSES = 'More than one cell can be the address. Write only the right one.';
const NO_ADDRESS = 'There is no web address here.';

const TYPE_TITLES = new Set(['type', 'monitor type', 'check type', 'protocol']);
/** Titles that only a list of monitors has. */
const MONITOR_TITLES = new Set(['url/ip', 'url ip', 'friendly name', 'monitor type', 'monitor url']);
/** Titles of an address that only count in a list of monitors. */
export const MONITOR_ADDRESS_TITLES = new Set(['monitor url', 'ip', 'ip address']);

const LABELS: Record<string, string> = { ...TYPE_LABELS, WEBSOCKET: 'WebSocket', DOMAIN: 'Domain', LLM: 'LLM', UNKNOWN: 'Unknown type' };

/** Why a kind stays behind. Bulk Import makes the first two a plain website check, with a note we have no room for here. */
const LEFT_OUT: Record<string, string> = {
  ...TYPE_BLOCKS,
  KEYWORD: 'Keyword rules do not come along. Add this one by hand.',
  API: 'Rules for the JSON answer do not come along. Add this one by hand.',
  DOMAIN: TYPES_LEFT_OUT.domain,
  LLM: TYPES_LEFT_OUT.llm,
};

const plain = (type: string): string => type.toUpperCase().replace(/\(S\)/, '').replace(/[^A-Z0-9]+/g, '_')
  .replace(/^_|_$/g, '').replace(/_(?:MONITOR|MONITORING|CHECK)$/, '');

/** What people write for each type. The last two rows are our own CSV: a website check, as without a type. */
const TYPE_NAMES = new Map<string, string>([
  ...Object.entries(LABELS).flatMap(([type, label]): [string, string][] => [[type, type], [plain(label), type]]),
  ['HTTPS', 'HTTP'], ['HTTP_HTTPS', 'HTTP'], ['HTTP_S', 'HTTP'], ['WEB', 'HTTP'],
  ['TCP', 'PORT'], ['TCP_PORT', 'PORT'], ['UDP_PORT', 'UDP'], ['ICMP', 'PING'], ['CRON', 'HEARTBEAT'], ['CRON_JOB', 'HEARTBEAT'],
  ['REST', 'HTTP'], ['REST_ENDPOINT', 'HTTP'],
  ['REDIRECT', 'HTTP'],
]);

/** Words nobody uses for a kind of client or site. "API", "DNS" and "Domain" are such words, so they need more around them. */
const UNMISTAKABLE = new Set(['PING', 'PORT', 'UDP', 'KEYWORD', 'HEARTBEAT', 'WEBSOCKET']);

const typeNamed = (text: string): string | undefined => TYPE_NAMES.get(plain(text));
const isUnmistakable = (text: string): boolean => UNMISTAKABLE.has(typeNamed(text) ?? '');

/**
 * The type of each row, or null when this is no list of monitors. "HTTP" means
 * read it as any other row. In a mixed sheet, as "Hosting", "API" and "Ping",
 * only the rows with an unmistakable type are taken for monitors.
 */
export function sheetTypes(titles: string[], rows: () => string[][]): ((cells: string[]) => string) | null {
  const columns = titles.flatMap((title, i) => (TYPE_TITLES.has(title) ? [i] : []));
  if (columns.length === 0) return null;
  const typeCell = (cells: string[]): string => {
    const found = columns.map((i) => cells[i]?.trim() ?? '');
    return found.find(isUnmistakable) ?? found.find(Boolean) ?? '';
  };
  const written = rows().map(typeCell).filter(Boolean);
  const someMonitors = written.some(isUnmistakable);
  const allKnown = written.every(typeNamed);
  // The titles alone say little: "Friendly name" can stand above "Shop" and "Blog" too.
  const allMonitors = titles.some((title) => MONITOR_TITLES.has(title))
    ? someMonitors || written.some((cell) => /^HTTP/.test(plain(cell))) || (allKnown && written.some((cell) => typeNamed(cell) !== 'HTTP'))
    : someMonitors && allKnown;
  if (!allMonitors && !someMonitors) return null;
  return (cells) => {
    const cell = typeCell(cells);
    if (!cell) return 'HTTP';
    return allMonitors || isUnmistakable(cell) ? typeNamed(cell) ?? 'UNKNOWN' : 'HTTP';
  };
}

const portIn = (address: string): string | undefined =>
  address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').match(/^(?:\[[^\]]*\]|[^:/?#]+):(\d+)(?=[/?#]|$)/)?.[1];

/** A port column that says something else than the WebSocket address beside it. */
export const hasOtherPort = (address: string, port: string): boolean =>
  /^\d+$/.test(port) && port !== (portIn(address) ?? (/^(ws|http):/i.test(address) ? '80' : '443'));

/** The one address in these cells. When they name two hosts or ports, all of them, which is then not read. */
export function oneHost(cells: string[]): string {
  const given = [...new Set(cells.map((cell) => cell.trim()).filter(Boolean))];
  const ports = new Set(given.map(portIn).filter(Boolean));
  const same = new Set(given.map((cell) => hostOf(cell) ?? cell)).size < 2 && ports.size < 2;
  return same ? given.find(portIn) ?? given[0] ?? '' : given.join(', ');
}

const MARK = ' \u00b7 ';
/** Stands where the address should be, so a name there is never read as one. */
const NO_HOST = 'no address';
const BULLET = /^(?:[-*\u2022\u2013\u2014]+|\d+[.)])\s+/;
/** "Port: ", "TCP - ", or the first cell of a row. Not "ping://" and not "Port-au-Prince". */
const TYPE_IN_FRONT = /^"?([^"\u00b7:,;|\t]{1,40}?)"?\s*(?::(?!\/\/)|[,;|\t]|\s[-\u2013\u2014]\s?|[-\u2013\u2014]\s)\s*(.*)$/;

/** "acme.com/shop" or anything with a scheme: it says itself what it is. */
const isWebAddress = (word: string): boolean => word.includes('://') || (/[/?#]/.test(word) && mentionsAddress(word));

/**
 * A line that starts with its type. With our own dot it is a row that stayed
 * behind and comes back to be fixed; `plainLine` is a website marked that way.
 * Otherwise the word can also be a name, as in "Ping: https://ping.com", so
 * only a bare host is read by it. Null: read it as any other line.
 */
export function markedRow(line: string): MonitorRow | { plainLine: string } | { unclear: string } | null {
  const text = line.trim().replace(BULLET, '');
  const [ours, ...parts] = text.split(/\s*\u00b7\s*/);
  const ourType = parts.length > 0 && plain(ours) ? typeNamed(ours) : undefined;
  if (ourType === 'HTTP') return { plainLine: text.slice(text.indexOf('\u00b7') + 1).trim() };
  if (ourType) {
    const host = parts.at(-1) ?? '';
    return { type: ourType, host: host === NO_HOST ? '' : host, port: '', name: parts.slice(0, -1).join(MARK) };
  }

  const [, spaced, bare] = text.match(/^(\S+)\s+(\S+)$/) ?? [];
  if (spaced && isUnmistakable(spaced) && /^[^:,;|-]+$/.test(spaced) && !isWebAddress(bare) && cleanAddress(bare)) {
    return { unclear: `Put a comma after "${spaced}" if that is the type, or https:// before the address if it is a website.` };
  }
  const [, label, rest] = text.match(TYPE_IN_FRONT) ?? [];
  // Without an address it is a line of titles, as "Port, Contact".
  if (!label || !isUnmistakable(label) || !mentionsAddress(rest) || rest.split(/[\s,;|]+/).some(isWebAddress)) return null;
  const cells = parseCSVLine(rest, [',', ';', '|', '\t'].find((mark) => rest.includes(mark))).filter(Boolean);
  // "port: 443 | 1.2.3.4" is a note beside an address.
  if (/^\d+$/.test(cells[0]) && /^[^,;|\t]*:/.test(text)) return null;
  const addresses = cells.filter((cell) => cleanAddress(cell));
  const others = cells.filter((cell) => !cleanAddress(cell));
  const type = typeNamed(label) ?? '';
  // A number in it can be a port or an interval, so it is not used for either.
  return addresses.length === 1 && !others.some(mentionsAddress)
    ? { type, host: addresses[0], port: '', name: others.find((cell) => /\p{L}/u.test(cell)) ?? '' }
    : { type, host: cells.join(', '), port: '', name: '' };
}

const KINDS = { PING: 'ping', PORT: 'tcp', UDP: 'udp', WEBSOCKET: 'websocket' } as const;

/** The address of the check, or the row as it is shown and why it stays behind. Not for HTTP rows. */
export function readMonitorRow({ type, host, port: portCell, name }: MonitorRow): { url: string } | HeldRow {
  // With the type and name in it, as there are no titles above it when it comes back to be fixed.
  const held = (reason: string, shownHost = host): HeldRow => ({
    address: [LABELS[type] ?? LABELS.UNKNOWN, name.trim(), shownHost].filter(Boolean).join(MARK), reason,
  });

  if (LEFT_OUT[type]) return { ...held(LEFT_OUT[type]), understood: true };
  if (!(type in KINDS)) return held("We don't know this kind of monitor. Add it by hand.");
  const kind = KINDS[type as keyof typeof KINDS];
  if (!host.trim()) return held(NO_ADDRESS, NO_HOST);
  // More than one thing in the cell: half of it is never used.
  if (/[\s,;|]/.test(host)) return held(host.includes(', ') ? TWO_ADDRESSES : NOT_CERTAIN);

  const bare = kind === 'websocket' ? host : host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  let address = bare;
  if (kind === 'websocket' && hasOtherPort(host, portCell)) return held(`Write the port in the address, like wss://example.com:${portCell.trim()}.`);
  if (kind === 'tcp' || kind === 'udp') {
    const port = /^\d+$/.test(portCell) ? portCell : '';
    const ownPort = portIn(bare);
    const wanted = ownPort ?? port;
    const justHost = hostOf(ownPort ? bare.replace(/:\d+(?=[/?#]|$)/, '') : bare) ?? bare;
    if (port && ownPort && port !== ownPort) return held(`It has two ports, ${ownPort} and ${port}. Write the right one.`, justHost);
    if (wanted && !(Number(wanted) >= 1 && Number(wanted) <= 65535)) {
      return held(`There is no port ${wanted}. A port is a number from 1 to 65535.`, `${justHost}:${wanted}`);
    }
    if (wanted && !ownPort && !bare.includes('@')) address = `${justHost}:${wanted}`;
  }
  const read = readAddress(address, kind);
  return 'problem' in read ? held(read.problem) : { url: read.url };
}
