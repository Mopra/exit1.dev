import { parse } from 'tldts';

/**
 * One pasted line, cut into addresses and the text beside them. A cell is an
 * address only when all of it is. Where a comma could be a part of the address
 * or its end, the line is not read: half an address is never given. Pure rules.
 */

export type Cell = { address: string } | { text: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Nothing in it that could also stand between two cells. */
const CLEAN = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^\s,;|"'<>()[\]/?#@]+@)?)?[^\s,;|"'<>()[\]/?#@:]+(?::\d+)?(?:[/?#][^\s,;|"<>]*)?$/i;
/** The host, after "user:password@" if that is there. A port is no password. */
const HOST_FIRST = /^(?:[^\s/?#@,;|]*:(?!\d+[,;|])[^\s/?#]*@)?[^\s/?#,;|"'<>()]+(?:[/?#]|$)/;
/** Between cells for certain. A comma, semicolon or pipe right inside a word is not here. */
const BETWEEN_CELLS = /(\s*[,;|]+\s[\s,;|]*|\s+[,;|]+|[,;|]+(?=$|\0|[a-z][a-z0-9+.-]*:\/\/)|(?<=\0)[,;|]+|\s+)/i;

export const hasScheme = (text: string): boolean => SCHEME.test(text);
const hasPath = (address: string): boolean => /[/?#]/.test(address.replace(SCHEME, ''));

/** "acme.com/shop", "www.acme" or an IP address. Not "Node.js", "v2.0" or "page.html". */
function startsWithDomain(word: string): boolean {
  const host = word.match(/^([^\s/?#:@]+)(?::\d+)?(?=[/?#]|$)/)?.[1];
  if (!host?.includes('.')) return false;
  if (IPV4.test(host) || /^www\./i.test(host)) return true;
  const ending = parse(host);
  return Boolean(ending.domain && (ending.isIcann || ending.isPrivate));
}

/** The address when all of the cell is one, without "<>" around it or a colon after it. */
export function cleanAddress(cell: string): string | null {
  const bare = cell.trim().replace(/^<(.*)>$|^\((.*)\)$/, '$1$2');
  const address = hasPath(bare) || hasScheme(bare) ? bare : bare.replace(/[.:]$/, '');
  // A mark at the end of a path can be the end of the sentence around it.
  if (hasPath(address) && (/[.:!']$/.test(address) || address.split('(').length !== address.split(')').length)) return null;
  return CLEAN.test(address) && (hasScheme(address) || startsWithDomain(address)) ? address : null;
}

/** Is there something in this text that was meant as an address? */
export const mentionsAddress = (text: string): boolean =>
  text.includes('://') || text.split(/[\s,;|"'<>()[\]]+/).some((word) => startsWithDomain(word.replace(/[.:!]+$/, '')));

/**
 * The whole text is one address, commas and spaces in its path included: it
 * starts with a scheme or has no space, and no other address follows.
 */
export function isOneAddress(text: string): boolean {
  const scheme = text.match(SCHEME)?.[0] ?? '';
  const rest = text.slice(scheme.length);
  if (/[\t\r\n]/.test(text) || (!scheme && (/\s/.test(text) || /^[^/?#]*:\/\//.test(text)))) return false;
  if (!HOST_FIRST.test(rest) || /[\s,;|"'<(][a-z][a-z0-9+.-]*:\/\//i.test(rest)) return false;
  return !rest.split(scheme ? /\s+/ : /[,;|]/).slice(1).some((word) => cleanAddress(word) !== null);
}

/** The address in a cell that had quotes around it: they say where it ends. */
export const quotedAddress = (cell: string): string | null =>
  isOneAddress(cell) && (hasScheme(cell) || startsWithDomain(cell)) ? cell : null;

/** The cells of a line, or null when it can be read in more than one way. */
export function readCells(line: string): Cell[] | null {
  const quoted: string[] = [];
  const masked = line.replace(/\0/g, '').replace(/"((?:[^"]|"")*)"/g, (_, cell: string) => {
    quoted.push(cell.replace(/""/g, '"').trim());
    return `\0${quoted.length - 1}\0`;
  });
  const isSheet = masked.includes('\t');
  const parts = isSheet ? masked.split(/(\t)/) : masked.split(BETWEEN_CELLS);
  const cells: Cell[] = [];
  let gap = '';

  for (let i = 0; i < parts.length; i += 2) {
    const before = gap;
    gap = parts[i + 1] ?? '';
    const part = parts[i].trim();
    const last = cells.at(-1);
    const afterPath = !isSheet && !before.trim() && last !== undefined && 'address' in last && hasPath(last.address);
    if (!part) {
      if (isSheet) cells.push({ text: '' });
      continue;
    }

    const quotedIndex = part.match(/^\0(\d+)\0$/)?.[1];
    const address = quotedIndex ? null : cleanAddress(part);
    // "acme.com/my page": a space can be a part of the path.
    if (afterPath && !(address && hasScheme(address))) return null;
    if (quotedIndex) {
      const text = quoted[Number(quotedIndex)];
      const whole = quotedAddress(text);
      if (!whole && mentionsAddress(text)) return null;
      cells.push(whole ? { address: whole } : { text });
    } else if (address) {
      cells.push({ address });
    } else if (isSheet || !mentionsAddress(part)) {
      if (part.includes('://') || (part.includes('\0') && quoted.some(mentionsAddress))) return null;
      // "Acme Ltd" is one text.
      if (!isSheet && before && !before.trim() && last && 'text' in last) last.text += before + part;
      else cells.push({ text: part });
    } else {
      // "acme.com,Acme" has one way to read it. "acme.com/a,b" does not.
      // Before an "@" the comma can be a part of a password.
      if (/:\/\/.*[,;|].*@/.test(part)) return null;
      const words = part.split(/[,;|]+/);
      for (const [n, word] of words.entries()) {
        const found = cleanAddress(word);
        if (!found && mentionsAddress(word)) return null;
        if (found && hasPath(found) && n < words.length - 1) return null;
        if (word) cells.push(found ? { address: found } : { text: word });
      }
    }
  }
  return cells;
}
