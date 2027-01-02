import { nameFromUrl, parseCSVLine, readAddress, type ParsedCheck } from './bulk-import.ts';
import { hostOf } from './monitor-host.ts';
import { MONITOR_ADDRESS_TITLES, NOT_CERTAIN, hasOtherPort, markedRow, oneHost, readMonitorRow, sheetTypes, type HeldRow, type MonitorRow } from './site-list-types.ts';
import { cleanAddress, hasScheme, isOneAddress, mentionsAddress, quotedAddress, readCells, type Cell } from './site-list-rows.ts';
import { getTierLimits } from './subscription.ts';
import { addressKey, MAX_IMPORT_PER_DAY } from './uptimerobot-import.ts';
import { CHECK_NAME_MAX_LENGTH } from '../../functions/src/check-name.ts';

/**
 * The address field in onboarding: from whatever was pasted to the sites in it.
 * Looser than Bulk Import, which reads one address per line: here a line can
 * hold several, or one address among the other cells of a sheet. What is not
 * certain is shown as not read. Pure rules. The server has the last word.
 */

export interface SiteList {
  sites: ParsedCheck[];
  /** What can't be read as an address, and monitors of a kind that does not come along. */
  wrong: HeldRow[];
  /** Addresses that were on the list more than once. */
  doubles: number;
  /** The whole field is one address. It is sent as it was written, with no list to look at first. */
  asTyped: boolean;
}

/** Titles of a column with addresses. */
const ADDRESS_TITLES = new Set([
  'url', 'urls', 'url/ip', 'url ip', 'website url', 'website', 'websites', 'web site', 'site', 'sites', 'domain', 'domains', 'domain name',
  'address', 'web address', 'link', 'links', 'host', 'hostname',
]);
const NAME_TITLES = new Set(['name', 'friendly name', 'client', 'clients', 'customer', 'customers']);

const NO_ADDRESS = 'There is no web address here.';
const EMAIL_ADDRESS = 'This is an email address.';

/** The address as a check, or why it can't be one. */
function readSite(word: string): { url: string; type: ParsedCheck['type'] } | { problem: string } {
  const address = readAddress(word, 'website');
  if ('problem' in address) return address;
  const host = hostOf(address.url);
  if (!host) return { problem: 'This is not a valid address.' };
  if (host.startsWith('[')) return address;
  const labels = host.split('.');
  const complete = labels.length > (labels[0] === 'www' ? 2 : 1);
  if (!complete || !labels.every((label) => /^[a-z0-9_-]+$/.test(label))) {
    return { problem: 'This is not a full address. Write it like acme.com.' };
  }
  return address;
}

const isAddress = (cell: Cell): cell is { address: string } => 'address' in cell;
const textOf = (cell: Cell): string => (isAddress(cell) ? cell.address : cell.text);

/** A cell as the name of a check, or null. */
function asName(cell: string): string | null {
  const name = cell.trim().replace(/^(?:[-*\u2022\u2013\u2014]+|\d+[.)])(?:\s+|$)/, '').replace(/[\s:\u2013\u2014-]+$/, '');
  return /\p{L}/u.test(name) && name.length <= CHECK_NAME_MAX_LENGTH ? name : null;
}

interface ReadLine {
  sites: { address: string; name: string | null }[];
  wrong: HeldRow[];
}

const notRead = (line: string, reason: string): ReadLine => ({ sites: [], wrong: [{ address: line.trim(), reason }] });

/** A row of a sheet that says what kind of monitor it is. */
function readMonitor(row: MonitorRow): ReadLine {
  const read = readMonitorRow(row);
  return 'reason' in read ? { sites: [], wrong: [read] } : { sites: [{ address: read.url, name: asName(row.name) }], wrong: [] };
}

function readLine(line: string): ReadLine {
  const marked = markedRow(line);
  if (marked && 'plainLine' in marked) return readLine(marked.plainLine);
  if (marked) return 'unclear' in marked ? notRead(line, marked.unclear) : readMonitor(marked);
  const cells = readCells(line);
  if (!cells) return notRead(line, NOT_CERTAIN);
  const all = cells.filter(isAddress);
  const withScheme = all.filter(({ address }) => hasScheme(address));
  const sites = withScheme.length > 0 ? withScheme : all;
  if (sites.length === 0) return notRead(line, /[^\s@]@[^\s@]+\.\w/.test(line) ? EMAIL_ADDRESS : NO_ADDRESS);
  // "Hotels.com, hotels.dk" and "Hotels.com Group<tab>hotels.dk": no scheme tells the name from the site.
  // When all are written that way, as in "Acme.com, Beta.com", it is just how they write.
  const capitals = all.filter(({ address }) => /^[A-Z][^A-Z]*$/.test(address)).length;
  const canBeNames = capitals > 0 && capitals < all.length;
  if (withScheme.length === 0 && (canBeNames || cells.some((cell) => !isAddress(cell) && mentionsAddress(cell.text)))) {
    return notRead(line, NOT_CERTAIN);
  }

  // Beside one site, other text is its name. So is its own domain, as in
  // "Hotels.com, https://www.hotels.com".
  const canBeName = (cell: Cell): boolean => {
    if (!isAddress(cell)) return asName(cell.text) !== null;
    const own = nameFromUrl(sites[0].address);
    return !sites.includes(cell) && !cell.address.includes('/') && cell.address !== own && nameFromUrl(`https://${cell.address}`) === own;
  };
  const named = sites.length === 1 ? cells.find(canBeName) : undefined;
  const isSheet = line.includes('\t');
  const unused = cells.filter((cell) => cell !== named && (isAddress(cell)
    ? !sites.includes(cell)
    : mentionsAddress(cell.text) || (sites.length > 1 && !isSheet && asName(cell.text) !== null)));
  return {
    sites: sites.map(({ address }) => ({ address, name: named ? asName(textOf(named)) : null })),
    wrong: unused.map((cell) => ({
      address: textOf(cell).trim(),
      reason: isAddress(cell) || mentionsAddress(cell.text) ? NOT_CERTAIN : NO_ADDRESS,
    })),
  };
}

/**
 * How to read the rows under a line with column titles, or null when it is no
 * such line. With `monitorsOnly`, also null when it is no list of monitors.
 */
function readTitles([line, ...rows]: string[], monitorsOnly: boolean): ((row: string) => ReadLine) | null {
  for (const separator of ['\t', ',', ';']) {
    const titles = parseCSVLine(line, separator).map((title) => title.toLowerCase().replace(/_/g, ' '));
    const typeOf = sheetTypes(titles, () => rows.map((row) => parseCSVLine(row, separator)));
    if (monitorsOnly && !typeOf) continue;
    const ordinary = titles.findIndex((title) => ADDRESS_TITLES.has(title));
    const site = ordinary < 0 && typeOf ? titles.findIndex((title) => MONITOR_ADDRESS_TITLES.has(title)) : ordinary;
    if (site < 0 || titles.some((title) => mentionsAddress(title))) continue;
    if (titles.length === 1) return readLine;
    const name = titles.findIndex((title) => NAME_TITLES.has(title));
    const port = titles.indexOf('port');
    const isHost = (i: number) => ADDRESS_TITLES.has(titles[i]) || MONITOR_ADDRESS_TITLES.has(titles[i]);
    return (row) => {
      const cells = parseCSVLine(row, separator);
      const cell = cells[site] ?? '';
      const type = typeOf?.(cells) ?? 'HTTP';
      // "wss://" says it all, and is read as any other address.
      if (type !== 'HTTP' && !(type === 'WEBSOCKET' && /^wss?:/i.test(cell) && !hasOtherPort(cell, cells[port] ?? ''))) {
        // With more cells than titles, any of them can be in the wrong column. So all of them are shown.
        if (cells.slice(titles.length).some(Boolean)) return readMonitor({ type, host: cells.filter(Boolean).join(', '), port: '', name: '' });
        const host = oneHost(cells.filter((_, i) => isHost(i)));
        // A line that is no row of this sheet, as an address on its own. It keeps its text.
        if (type === 'UNKNOWN' && !host && !cells[name]) return notRead(row, mentionsAddress(row) ? NOT_CERTAIN : NO_ADDRESS);
        const read = readMonitor({ type, host, port: cells[port] ?? '', name: cells[name] ?? '' });
        const unused = read.sites.length > 0 ? cells.filter((other, i) => !isHost(i) && i !== name && mentionsAddress(other)) : [];
        return { ...read, wrong: [...read.wrong, ...unused.map((other) => ({ address: other, reason: NOT_CERTAIN }))] };
      }
      const address = row.includes(`"${cell}"`) ? quotedAddress(cell) : cleanAddress(cell);
      if (!address || cells.slice(titles.length).some(Boolean)) return notRead(row, mentionsAddress(row) ? NOT_CERTAIN : NO_ADDRESS);
      const unused = cells.filter((other, i) => i !== site && (i === name ? other.includes('://') : mentionsAddress(other)));
      return {
        sites: [{ address, name: asName(cells[name] ?? '') }],
        wrong: unused.map((other) => ({ address: other, reason: NOT_CERTAIN })),
      };
    };
  }
  return null;
}

export function readSiteList(content: string): SiteList {
  const list: SiteList = { sites: [], wrong: [], doubles: 0, asTyped: !content.trim() || (isOneAddress(content.trim()) && !markedRow(content)) };
  const lines = content.split(/[\r\n]+/).filter((line) => /[\p{L}\p{N}]/u.test(line));
  // A list of monitors can have a line or two above its titles.
  const above = [0, 1, 2, 3].find((i) => i < lines.length - 1 && readTitles(lines.slice(i), true)) ?? 0;
  const underTitles = lines.length > 1 ? readTitles(lines.slice(above), false) : null;
  const seen = new Set<string>();

  for (const [i, line] of lines.entries()) {
    if (underTitles && i === above) continue;
    const { sites, wrong } = (underTitles && i > above ? underTitles : readLine)(line);
    list.wrong.push(...wrong);
    for (const { address, name } of sites) {
      const site = readSite(address);
      if ('problem' in site) {
        list.wrong.push({ address, reason: site.problem });
        continue;
      }
      const key = addressKey(site.url);
      if (seen.has(key)) {
        list.doubles++;
        continue;
      }
      seen.add(key);
      list.sites.push({ ...site, name: name ?? nameFromUrl(site.url) });
    }
  }
  return list;
}

/** A single address goes the quick way with a live check. All else is shown before it is added. */
export const isList = ({ asTyped }: SiteList): boolean => !asTyped;

/** The text in the field, and whether the https:// in front of it is ours. */
export interface FieldState {
  value: string;
  added: boolean;
}

/**
 * The field puts https:// before an address while it is typed. It takes its own
 * off again when someone types theirs, or when it turns out to be a list.
 */
export function fieldValue(typed: string, before: FieldState): FieldState {
  const isMore = /[\s,;|"<(]/.test(typed);
  if (/^https?:\/\/https?:\/\//i.test(typed)) return { value: typed.replace(/^https?:\/\//i, ''), added: false };
  // In a list pasted over what was there, the scheme is not ours. The first letter tells.
  const added = before.added && /^https:\/\//.test(typed)
    && (typed.length <= before.value.length + 1 || typed.startsWith(before.value.slice(0, 'https://'.length + 1)));
  if (added) return isMore ? { value: typed.slice('https://'.length), added: false } : { value: typed, added };
  // "https:/" is one that is being changed by hand.
  if (!typed || isMore || /^https?:/i.test(typed)) return { value: typed, added: false };
  return { value: `https://${typed}`, added: true };
}

/** A site that was not added, as a line that reads back to the same site. */
export function retryLine({ url, name }: { url: string; name?: string }): string {
  const quote = (text: string) => `"${text.replace(/"/g, '""')}"`;
  const address = cleanAddress(url) === url ? url : quote(url);
  const named = `${/["\t]/.test(name ?? '') ? quote(name ?? '') : name}\t${address}`;
  // A name like "Port \u00b7 1" would be read as a type of ours.
  return name && name !== nameFromUrl(url) && !markedRow(named) ? named : address;
}

export const countSites = (count: number): string => `${count} ${count === 1 ? 'site' : 'sites'}`;

/**
 * What a screen reader hears while a list is added: the start and each quarter.
 * The button shows every step, which is too much to read out.
 */
export function addingLine(done: number, total: number): string {
  const quarter = total < 40 ? 0 : Math.floor((done / total) * 4);
  return quarter < 1 || quarter > 3 ? `Adding ${countSites(total)}.` : `${Math.floor((total * quarter) / 4)} of ${total} sites done.`;
}

/** "12 sites found, 1 does not come along, 1 looks wrong, 2 doubles removed" */
export function listSummary({ sites, wrong, doubles }: SiteList): string {
  const stays = wrong.filter((row) => row.understood).length;
  const unread = wrong.length - stays;
  return [
    `${countSites(sites.length)} found`,
    ...(stays > 0 ? [`${stays} ${stays === 1 ? 'does' : 'do'} not come along`] : []),
    ...(unread > 0 ? [`${unread} ${unread === 1 ? 'looks' : 'look'} wrong`] : []),
    ...(doubles > 0 ? [`${doubles} ${doubles === 1 ? 'double' : 'doubles'} removed`] : []),
  ].join(', ');
}

export interface ListRoom {
  /** Sites the plan holds. */
  maxChecks: number;
  /** Sites that can be added in a day, whatever the plan. */
  maxPerDay: number;
  /** Sites this account already added here. */
  added: number;
}

/** How many more sites can be added now. */
export const roomFor = ({ maxChecks, maxPerDay, added }: ListRoom): number =>
  Math.max(0, Math.min(maxChecks, maxPerDay) - added);

/** What the plan means for this list, in full sentences. Empty when it all fits. */
export function limitNotes(
  found: number,
  room: ListRoom,
  /** Set during the free week with no card: what the Free plan keeps after it. */
  freeWeek: { keeps: number } | null,
): string[] {
  const fits = roomFor(room);
  const over = found - fits;
  const notes: string[] = [];
  if (over > 0) {
    const limit = room.maxChecks > room.maxPerDay
      ? `You can add ${room.maxPerDay} sites a day.`
      : `Your ${freeWeek ? 'free week' : 'plan'} holds ${room.maxChecks} sites.`;
    notes.push(fits === 0
      ? `${limit} There is no room for more.`
      : `${limit} There is room for the first ${fits}, so ${over} ${over === 1 ? 'is' : 'are'} left out.`);
  }
  if (freeWeek && room.added + Math.min(found, fits) > freeWeek.keeps) {
    notes.push(`When your free week ends, the Free plan keeps ${freeWeek.keeps} sites running and pauses the rest.`);
  }
  return notes;
}

/** The same for an import on the Checks page. Only the free week has something to tell there. */
export function importLimitNotes(
  found: number,
  { maxChecks, existing, inFreeWeek }: { maxChecks: number; existing: number; inFreeWeek: boolean },
): string[] {
  if (!inFreeWeek || found === 0) return [];
  return limitNotes(
    found,
    { maxChecks, maxPerDay: MAX_IMPORT_PER_DAY, added: existing },
    { keeps: getTierLimits('free').maxChecks },
  );
}
