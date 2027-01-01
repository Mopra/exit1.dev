import { nameFromUrl, readAddress, type LeftOutRow, type ParsedCheck } from './bulk-import.ts';
import { hostOf } from './monitor-host.ts';
import { addressKey } from './uptimerobot-import.ts';
import { CHECK_NAME_MAX_LENGTH } from '../../functions/src/check-name.ts';

/**
 * The address field in onboarding: from whatever was pasted to the sites in it.
 * Looser than Bulk Import, which reads one address per line: here a line can
 * hold several, apart by commas, semicolons, spaces or tabs, or one address
 * among the other cells of a sheet. Pure rules. The server has the last word.
 */

export interface SiteList {
  sites: ParsedCheck[];
  /** What looks like it was meant as an address but is not one. */
  wrong: LeftOutRow[];
  /** Addresses that were on the list more than once. */
  doubles: number;
}

/** Column titles a copied sheet can start with. */
const COLUMN_TITLES = new Set([
  'url', 'urls', 'website', 'websites', 'web site', 'site', 'sites', 'domain', 'domains', 'domain name',
  'address', 'web address', 'link', 'links', 'host', 'hostname', 'name', 'client', 'clients', 'customer', 'customers',
]);

const HOST_START = /^(?:[a-z][a-z0-9+.-]*:\/\/|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.\p{L}[\p{L}\p{N}-]+(?![\p{L}\p{N}_.@-]))/iu;
const EMAIL = /^[^\s@/:]+@[^\s@/]+$/;

/** Without the quotes, brackets and commas that come along when a list is copied. */
function withoutWrapping(word: string): string {
  let bare = word.replace(/^["'<\u201c\u2018]+/, '').replace(/["'>\u201d\u2019,;.]+$/, '');
  if (/^\(.*\)$/.test(bare) || /^\[[^\]]*[^\]:0-9a-f][^\]]*\]$/i.test(bare)) bare = bare.slice(1, -1);
  return bare;
}

/**
 * "a.com,b.com" is two addresses, but a comma can also sit inside one, as in
 * "/map/55.6,12.5" or "?ids=1,2".
 */
function splitAtSeparators(word: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (const piece of word.split(/([,;])/)) {
    if (piece === ',' || piece === ';') {
      current += piece;
      continue;
    }
    const before = current.slice(0, -1);
    const insideAddress = /[/?]/.test(before.replace(/^[^/?]*:\/\//, ''));
    const startsAnother = piece === '' || (HOST_START.test(withoutWrapping(piece)) && !before.includes('?'));
    if (current && (!insideAddress || startsAnother)) {
      parts.push(before);
      current = piece;
    } else {
      current += piece;
    }
  }
  parts.push(current);
  return parts.map(withoutWrapping).filter(Boolean);
}

/** Meant as an address, going by how it is written. "Acme" and "v2.0" are not. */
const looksLikeAddress = (word: string): boolean =>
  HOST_START.test(word) || word.includes('://') || EMAIL.test(word) || /^www\./i.test(word)
  || /^\d{1,3}(\.\d{1,3}){3}(?![\d.])/.test(word);

/** The address as a check, or why it can't be one. */
function readSite(word: string): { url: string; type: ParsedCheck['type'] } | { problem: string } {
  if (EMAIL.test(word)) return { problem: 'This is an email address.' };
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

/** The name in the other cells of a line that holds one address, or null. */
function nameBeside(line: string, addressAsWritten: string): string | null {
  const cells = line.replace(addressAsWritten, '\t').split(/[\t,;|]/);
  for (const cell of cells) {
    const text = cell
      .trim()
      .replace(/^(?:[-*•]+|\d+[.)])\s+/, '')
      .replace(/[\s:\u2013\u2014-]+$/, '')
      .replace(/^["'(\s]+|["')\s]+$/g, '');
    if (/\p{L}/u.test(text) && text.length <= CHECK_NAME_MAX_LENGTH) return text;
  }
  return null;
}

const isColumnTitles = (line: string): boolean =>
  line.split(/[\t,;]/).some((cell) => COLUMN_TITLES.has(cell.trim().replace(/^"|"$/g, '').toLowerCase()));

export function readSiteList(content: string): SiteList {
  const list: SiteList = { sites: [], wrong: [], doubles: 0 };
  const seen = new Set<string>();
  const lines = content.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line));

  lines.forEach((line, index) => {
    const words = line.split(/\s+/).flatMap(splitAtSeparators);
    const candidates = words.filter(looksLikeAddress);
    // A sheet often has a contact beside the site. That is no mistake.
    const webAddresses = candidates.filter((word) => !EMAIL.test(word));
    const addresses = webAddresses.length > 0 ? webAddresses : candidates;

    if (addresses.length === 0) {
      const isTitleRow = index === 0 && lines.length > 1 && isColumnTitles(line);
      if (!isTitleRow) list.wrong.push({ address: line, reason: 'There is no web address here.' });
      return;
    }

    // Beside one address, other text is its name. Between several, it is one that
    // went wrong, unless tabs say these are the columns of a sheet.
    if (addresses.length > 1 && !line.includes('\t')) {
      for (const word of words) {
        if (!looksLikeAddress(word) && /\p{L}/u.test(word)) {
          list.wrong.push({ address: word, reason: 'There is no web address here.' });
        }
      }
    }
    const name = addresses.length === 1 ? nameBeside(line, addresses[0]) : null;

    for (const word of addresses) {
      const site = readSite(word);
      if ('problem' in site) {
        list.wrong.push({ address: word, reason: site.problem });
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
export const isList = ({ sites, wrong }: SiteList): boolean => sites.length + wrong.length > 1;

export const countSites = (count: number): string => `${count} ${count === 1 ? 'site' : 'sites'}`;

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
