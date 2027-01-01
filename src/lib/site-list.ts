import { nameFromUrl, readAddress, type LeftOutRow, type ParsedCheck } from './bulk-import.ts';
import { hostOf } from './monitor-host.ts';
import { hasScheme, isEmail, readRow, readTitleRow, type Cell, type Row, type TitleRow } from './site-list-rows.ts';
import { addressKey } from './uptimerobot-import.ts';
import { CHECK_NAME_MAX_LENGTH } from '../../functions/src/check-name.ts';

/**
 * The address field in onboarding: from whatever was pasted to the sites in it.
 * Looser than Bulk Import, which reads one address per line: here a line can
 * hold several, or one address among the other cells of a sheet. Pure rules.
 * The server has the last word.
 */

export interface SiteList {
  sites: ParsedCheck[];
  /** What looks like it was meant as an address but is not one. */
  wrong: LeftOutRow[];
  /** Addresses that were on the list more than once. */
  doubles: number;
  /** One line with one address, or with none we can find: send it as it was written. */
  asTyped: boolean;
  /** At least one line could be read in two ways, so it is in `wrong`. */
  unclear: boolean;
}

/** Titles of a column with addresses. */
const ADDRESS_TITLES = new Set([
  'url', 'urls', 'website', 'websites', 'web site', 'site', 'sites', 'domain', 'domains', 'domain name',
  'address', 'web address', 'link', 'links', 'host', 'hostname',
]);
const NAME_TITLES = new Set(['name', 'client', 'clients', 'customer', 'customers']);
const COLUMN_TITLES = new Set([...ADDRESS_TITLES, ...NAME_TITLES]);

const NO_ADDRESS = 'There is no web address here.';
const NAME_OR_SITE = "We can't tell a name from a site here. Put each site on its own line.";

/** The address as a check, or why it can't be one. */
function readSite(word: string): { url: string; type: ParsedCheck['type'] } | { problem: string } {
  if (isEmail(word)) return { problem: 'This is an email address.' };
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
/** A sheet often has a contact beside the site. That is no mistake. */
const isWeb = (cell: Cell): boolean => isAddress(cell) && !isEmail(cell.address);
const textOf = (cell: Cell): string => (isAddress(cell) ? cell.address : cell.text);

/** Per column: in how many rows it holds an address, and in how many a text. */
function countColumns(rows: Row[]): { addresses: number; texts: number }[] {
  const columns: { addresses: number; texts: number }[] = [];
  for (const { cells } of rows) {
    cells.forEach((cell, i) => {
      columns[i] ??= { addresses: 0, texts: 0 };
      if (isWeb(cell)) columns[i].addresses++;
      else if (!isAddress(cell) && /\p{L}/u.test(cell.text)) columns[i].texts++;
    });
  }
  return columns;
}

/**
 * Which cells of a row are its sites. A name can look like a domain, like
 * "Hotels.com", so an address with https:// wins, and then the column that
 * holds addresses in most rows.
 */
function sitesIn(
  row: Row,
  titleRow: TitleRow | null,
  columns: ReturnType<typeof countColumns>,
  /** The field put https:// before the first address, so that says nothing about the others. */
  ownScheme: boolean,
  sameShape: boolean,
): number[] | 'unclear' {
  const { cells } = row;
  const all = cells.flatMap((cell, i) => (isWeb(cell) ? [i] : []));
  if (all.length < 2 && !(titleRow && row.sheet)) return all;

  if (titleRow && row.sheet) {
    const titled = cells.flatMap((_, i) => (ADDRESS_TITLES.has(titleRow.titles[i]) ? [i] : []));
    const found = titled.filter((i) => all.includes(i));
    if (found.length > 0) return found;
    // An empty address cell is a missing address. One with text in it is a swapped column.
    if (titled.length > 0) return all.length === 1 && titled.some((i) => textOf(cells[i]).trim()) ? all : [];
    if (titleRow.titles.some((title) => ADDRESS_TITLES.has(title))) return [];
  }

  const address = (i: number) => textOf(cells[i]);
  const withScheme = all.filter((i) => hasScheme(address(i)));
  const bare = all.filter((i) => !hasScheme(address(i)));
  if (withScheme.length > 0 && bare.length > 0) {
    if (row.sheet) return withScheme;
    if (withScheme.length === 1 && bare.length === 1) {
      const sameSite = nameFromUrl(address(withScheme[0])) === nameFromUrl(`https://${address(bare[0])}`)
        && !/[^/]\/[^/]/.test(address(withScheme[0]));
      const canBeName = !/[/?#]/.test(address(bare[0]));
      if (canBeName && sameSite) return withScheme;
      if (canBeName && row.columns && !ownScheme) return sameShape ? withScheme : 'unclear';
    }
    return all;
  }
  // Commas only make columns when every line has the same number of them.
  if (!row.columns || (!row.sheet && !sameShape)) return all;
  const most = Math.max(...all.map((i) => columns[i].addresses));
  return all.filter((i) => columns[i].texts === 0 || columns[i].addresses === most);
}

/** The first text beside the site that can be a name, or null. */
function nameBeside(cells: Cell[], site: number, titleRow: TitleRow | null): string | null {
  const beside = cells.filter((cell, i) => i !== site && !(isAddress(cell) && isEmail(cell.address)));
  const titled = titleRow ? cells.filter((_, i) => i !== site && NAME_TITLES.has(titleRow.titles[i])) : [];
  for (const cell of [...titled, ...beside].flatMap((c) => textOf(c).split('|'))) {
    const text = cell
      .trim()
      .replace(/^(?:[-*\u2022\u2013\u2014]+|\d+[.)])(?:\s+|$)/, '')
      .replace(/[\s:\u2013\u2014-]+$/, '')
      .replace(/^["'(\s]+|["')\s]+$/g, '');
    if (/\p{L}/u.test(text) && text.length <= CHECK_NAME_MAX_LENGTH) return text;
  }
  return null;
}

/** "acme.com, Acme" or "acme.com/shop, Acme" on every line: here a comma stands between columns. */
const hasCommaColumns = (lines: string[]): boolean =>
  lines.length > 1 && (
    lines.every((line) => /[,;]\s+\S/.test(line))
    || lines.some((line) => {
      const row = /^\s*(?:https?:\/\/)?[^\s,;/?#]+\/?\s*[,;]/i.test(line) ? readRow(line, null, { alone: false, commaIsColumn: false }) : null;
      return row !== null && 'cells' in row && row.columns && row.cells.length > 1 && isAddress(row.cells[0]) && !isAddress(row.cells[1]);
    })
  );

export function readSiteList(content: string): SiteList {
  const list: SiteList = { sites: [], wrong: [], doubles: 0, asTyped: false, unclear: false };
  const seen = new Set<string>();
  // A tab at the start is an empty first cell, so only spaces go.
  const lines = content.split(/[\r\n]+/).map((line) => line.replace(/^[^\S\t]+|[^\S\t]+$/g, '')).filter((line) => /[\p{L}\p{N}]/u.test(line));
  const alone = lines.length === 1;
  const titleRow = alone || lines.length === 0 ? null : readTitleRow(lines[0], COLUMN_TITLES);
  const body = titleRow ? lines.slice(1) : lines;

  const commaIsColumn = hasCommaColumns(body);
  const read = body.map((line) => readRow(line, titleRow, { alone, commaIsColumn }));
  const columns = countColumns(read.filter((row): row is Row => 'cells' in row && row.columns));
  const sameShape = !alone && read.every((row) => 'cells' in row && row.columns && row.cells.length === (read[0] as Row).cells.length);
  const ownScheme = /^https:\/\/[^\s]/i.test(content.trim()) && content.indexOf('://') === content.lastIndexOf('://');

  read.forEach((row, index) => {
    const line = body[index].trim();
    if ('unclear' in row) {
      list.wrong.push({ address: line, reason: row.unclear });
      list.unclear = true;
      return;
    }
    const { cells } = row;
    const emails = cells.filter((cell) => isAddress(cell) && isEmail(cell.address));
    const sites = sitesIn(row, titleRow, columns, ownScheme && index === 0, sameShape);
    if (sites === 'unclear') {
      list.wrong.push({ address: line, reason: NAME_OR_SITE });
      list.unclear = true;
      return;
    }
    const addresses = sites.length > 0 ? sites.map((i) => textOf(cells[i])) : cells.some(isWeb) ? [] : emails.map(textOf);
    if (alone && (row.whole || addresses.length === 0)) list.asTyped = true;

    if (addresses.length === 0) {
      list.wrong.push({ address: line, reason: NO_ADDRESS });
      return;
    }
    // Beside one address, other text is its name. Between several it is one that
    // went wrong, unless these are the cells of a sheet.
    if (addresses.length > 1 && !row.sheet) {
      for (const cell of cells) {
        if (!isAddress(cell) && /\p{L}/u.test(cell.text)) list.wrong.push({ address: cell.text.trim(), reason: NO_ADDRESS });
      }
    }
    const name = sites.length === 1 ? nameBeside(cells, sites[0], row.sheet ? titleRow : null) : null;

    for (const address of addresses) {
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
  });

  return list;
}

/** One address, as most people write, goes the quick way with a live check. */
export const isList = ({ sites, wrong, unclear }: SiteList): boolean => unclear || sites.length + wrong.length > 1;

export const countSites = (count: number): string => `${count} ${count === 1 ? 'site' : 'sites'}`;

/**
 * What a screen reader hears while a list is added: the start and each quarter.
 * The button shows every step, which is too much to read out.
 */
export function addingLine(done: number, total: number): string {
  const quarter = total < 40 ? 0 : Math.floor((done / total) * 4);
  return quarter < 1 || quarter > 3 ? `Adding ${countSites(total)}.` : `${Math.floor((total * quarter) / 4)} of ${total} sites done.`;
}

/** "12 sites found, 1 looks wrong, 2 doubles removed" */
export function listSummary({ sites, wrong, doubles }: SiteList): string {
  return [
    `${countSites(sites.length)} found`,
    ...(wrong.length > 0 ? [`${wrong.length} ${wrong.length === 1 ? 'looks' : 'look'} wrong`] : []),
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
