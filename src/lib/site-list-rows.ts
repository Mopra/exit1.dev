import { parse } from 'tldts';
import { parseCSVLine } from './bulk-import.ts';

/**
 * One pasted line, cut into addresses and the text beside them. A comma or a
 * space can end an address or sit inside one. Where the line does not say
 * which, the answer is "unclear" and never a guess. Pure rules.
 */

export type Cell = { address: string } | { text: string };

export interface Row {
  cells: Cell[];
  /** Cells sit in columns: cut at tabs or commas, not at the spaces in a sentence. */
  columns: boolean;
  /** A tab, a quote or a title row says these are the cells of a sheet. */
  sheet: boolean;
  /** The whole line is one address, to be kept exactly as it was written. */
  whole?: boolean;
}

export type UnclearRow = { unclear: string };

const NO_END = "We can't tell where the address ends. Put it on its own line or in quotes.";
const TOO_MANY_CELLS = 'This row has more cells than the first row. Put quotes around the address.';

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCHEMES = /(?:^|[\s,;"'<(])[a-z][a-z0-9+.-]*:\/\//gi;
const EMAIL = /^[^\s@/:]+@[^\s@/]+$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
/** What only the later part of one address looks like: "12345678.html", "b/c", "x=1". */
const INSIDE_ADDRESS = /[/?=&]|\.(?:html?|php|aspx?|jsp|xml|json|pdf|jpe?g|png|gif|webp|svg|css|js|txt)\b/i;

export const hasScheme = (address: string): boolean => SCHEME.test(address);
export const isEmail = (address: string): boolean => EMAIL.test(address);

const schemeCount = (text: string): number => text.match(SCHEMES)?.length ?? 0;

/** Without the quotes and brackets around it, and without the full stop after a bare host. */
function unwrap(raw: string): string {
  let bare = raw.trim().replace(/^[\s"'<([\u201c\u2018]+/, '');
  for (const [open, close] of [['(', ')'], ['[', ']']]) {
    while (bare.endsWith(close) && !bare.includes(open)) bare = bare.slice(0, -1);
  }
  bare = bare.replace(/[\s"'>\u201d\u2019]+$/, '');
  return /[/?#]/.test(bare.replace(SCHEME, '')) ? bare : bare.replace(/[.,;)\]]+$/, '');
}

/** "acme.com", "acme.com:8080/shop", an IP address. Not "Node.js", "v2.0" or "page.html". */
function isHostFirst(token: string): boolean {
  const host = unwrap(token).match(/^([^\s/?#:@,;]+)(?::\d+)?(?=[/?#]|$)/)?.[1];
  if (!host?.includes('.')) return false;
  if (IPV4.test(host) || /^www\./i.test(host)) return true;
  // "Dr.Smith": nobody writes the end of a domain as a name.
  const ending = parse(host);
  return Boolean(ending.domain && (ending.isIcann || ending.isPrivate));
}

const startsAddress = (token: string): boolean => {
  const bare = unwrap(token);
  return bare.includes('://') || EMAIL.test(bare) || isHostFirst(bare);
};

interface CutOptions {
  /** The line stands alone, so text after the address can only be a part of it. */
  alone: boolean;
  /** Other lines show that a comma here stands between columns. */
  commaIsColumn: boolean;
}

/** A line with no tabs and no quotes. */
function cutLine(line: string, { alone, commaIsColumn }: CutOptions): Row | UnclearRow {
  const separators = [...line.matchAll(/\s*[,;][\s,;]*|\s+/g)];
  const schemes = schemeCount(line);
  const onlyAddress = alone && schemes <= 1;
  const cells: Cell[] = [];
  let columns = false;
  let commaCut = commaIsColumn;
  let start = 0;
  let tokenStart = 0;
  let inAddress = false;
  let inPath = false;
  let inQuery = false;
  let loginEnd = 0;

  const add = (end: number) => {
    const piece = line.slice(start, end);
    if (inAddress) cells.push({ address: unwrap(piece) });
    else if (piece.trim()) cells.push({ text: piece });
  };

  for (let i = 0; i <= separators.length; i++) {
    const at = separators[i]?.index ?? line.length;
    const end = at + (separators[i]?.[0].length ?? 0);
    const token = line.slice(tokenStart, at);
    if (tokenStart === start) {
      inAddress = startsAddress(token);
      inPath = inQuery = false;
      // A comma can be a part of the password in "https://user:pa,ss@acme.com".
      const login = inAddress && line.slice(start, start + 300).match(/^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@,;]*:(?!\d+[,;])[^\s/?#@]*@/i);
      loginEnd = login ? start + login[0].length : 0;
    }
    const address = token.replace(tokenStart === start ? SCHEME : '', '');
    inPath ||= inAddress && at > loginEnd && /[/?#]/.test(address);
    inQuery ||= inAddress && address.includes('?');

    if (i === separators.length) {
      add(at);
      break;
    }

    const next = line.slice(end, separators[i + 1]?.index ?? line.length);
    const nextIsAddress = startsAddress(next);
    const comma = /[,;]/.test(line.slice(at, end));
    const glued = comma && end - at === 1;

    const decide = (): 'cut' | 'keep' | 'unclear' => {
      if (!inAddress) return comma || nextIsAddress ? 'cut' : 'keep';
      if (at < loginEnd) return 'keep';
      if (!inPath) return 'cut';
      const afterSlash = !inQuery && line[at - 1] === '/';
      if (!next) return onlyAddress && !afterSlash ? 'keep' : 'cut';
      if (SCHEME.test(unwrap(next))) return glued && inQuery ? 'unclear' : 'cut';
      const rest = line.slice(at + 1, at + 300).split(/\s|[,;](?=[a-z][a-z0-9+.-]*:\/\/)/i)[0];
      const restHasAddress = rest.split(/[,;]/).some(isHostFirst);
      const goesOn = glued && !restHasAddress
        && (INSIDE_ADDRESS.test(rest) || (/\d/.test(line[at - 1]) && /^\d/.test(next)));
      if (afterSlash && !goesOn) return 'cut';
      if (nextIsAddress && !inQuery) {
        if (comma && !glued) return 'cut';
        if (!comma) return schemes === 0 ? 'cut' : 'unclear';
        if (schemes === 0) return 'unclear';
      }
      if (comma && commaCut) return goesOn ? 'unclear' : 'cut';
      return onlyAddress || goesOn ? 'keep' : 'unclear';
    };

    const decision = decide();
    if (decision === 'unclear') return { unclear: NO_END };
    if (decision === 'cut') {
      add(at);
      columns ||= comma;
      // Text before a comma: the address after it is a column too.
      commaCut ||= comma && !inAddress;
      start = end;
    }
    tokenStart = end;
  }

  const whole = start === 0 && cells.length === 1 && 'address' in cells[0] && !/^["'<([\u201c\u2018]/.test(line);
  return { cells, columns, sheet: false, whole };
}

/** One cell of a sheet. Its text stays text, also when a word in it looks like a domain. */
function readCell(raw: string): Cell[] | UnclearRow {
  const bare = unwrap(raw);
  if (!bare) return [{ text: '' }];
  if (bare.includes('://')) {
    const row = cutLine(bare, { alone: true, commaIsColumn: false });
    return 'unclear' in row ? row : row.cells;
  }
  if (EMAIL.test(bare)) return [{ address: bare }];
  const tokens = bare.split(/[\s,;]+/).filter(Boolean);
  if (tokens.every(isHostFirst)) return tokens.map((token) => ({ address: unwrap(token) }));
  if (isHostFirst(tokens[0]) && /[/?]/.test(tokens[0])) return [{ address: bare }];
  return [{ text: bare }];
}

function readCells(raw: string[]): Row | UnclearRow {
  const cells: Cell[] = [];
  for (const cell of raw) {
    const read = readCell(cell);
    if ('unclear' in read) return read;
    cells.push(...read);
  }
  return { cells, columns: true, sheet: true };
}

const isQuoted = (line: string): boolean =>
  /(?:^|[,;\t[])\s*"/.test(line) && (line.match(/"/g)?.length ?? 0) % 2 === 0;

/** The separator of a row that has quotes, by the ones outside them. */
function separatorOf(line: string): string | null {
  const outside = line.replace(/"[^"]*"/g, '');
  if (outside.includes('\t')) return '\t';
  const count = (separator: string) => outside.split(separator).length;
  if (count(',') === 1 && count(';') === 1) return null;
  return count(';') > count(',') ? ';' : ',';
}

/** The titles on the first line of a sheet, and what stands between them. */
export interface TitleRow {
  titles: string[];
  separator: string;
}

export function readRow(line: string, titleRow: TitleRow | null, options: CutOptions): Row | UnclearRow {
  const separator = titleRow && titleRow.titles.length > 1 && line.includes(titleRow.separator)
    ? titleRow.separator
    : line.includes('\t') || isQuoted(line) ? separatorOf(line) : null;

  if (!separator) {
    if (!isQuoted(line)) return cutLine(line, options);
    const [cell] = parseCSVLine(line);
    // Quotes around one address with a path say where it ends.
    const [start] = cell.split(/[\s,;]/);
    if (schemeCount(cell) < 2 && startsAddress(start) && /[/?]/.test(start.replace(SCHEME, ''))) {
      return { cells: [{ address: cell }], columns: false, sheet: false };
    }
    return cutLine(cell, { alone: false, commaIsColumn: false });
  }

  const cells = parseCSVLine(line, separator);
  if (titleRow && separator === titleRow.separator && separator !== '\t' && !isQuoted(line)) {
    if (cells.slice(titleRow.titles.length).some(Boolean)) return { unclear: TOO_MANY_CELLS };
    // "https://acme.com/7,114.html": the comma was in the address, not between cells.
    const cutOpen = cells.some((cell, i) => {
      const next = cells[i + 1];
      if (!next || !startsAddress(cell) || startsAddress(next)) return false;
      const digits = /\d$/.test(cell) && /^\d/.test(next) && cells.length < titleRow.titles.length;
      return digits || (!/\s/.test(next) && INSIDE_ADDRESS.test(next));
    });
    if (cutOpen) return { unclear: NO_END };
  }
  return readCells(cells);
}

const cellText = (cell: string): string => cell.trim().replace(/^"|"$/g, '').trim().toLowerCase();

/** The first line as column titles, or null when it holds a site or no title we know. */
export function readTitleRow(line: string, known: ReadonlySet<string>): TitleRow | null {
  let best: TitleRow | null = null;
  let most = 0;
  for (const separator of ['\t', ',', ';']) {
    const titles = line.split(separator).map(cellText);
    const count = titles.filter((title) => known.has(title)).length;
    if (count > most && !titles.some(startsAddress)) {
      most = count;
      best = { titles, separator };
    }
  }
  return best;
}
