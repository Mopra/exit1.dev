type RequestHeaders = { [key: string]: string };

/**
 * The form's header text, one `Name: value` per line, as stored headers. Only the
 * first colon splits: a value may hold more of them, as in a URL. A line without a
 * name or a value is left out.
 */
export const parseRequestHeaders = (text: string | undefined): RequestHeaders => {
  const headers: RequestHeaders = {};
  for (const line of (text ?? '').split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name && value) headers[name] = value;
  }
  return headers;
};

/** Stored headers as the form's text. */
export const formatRequestHeaders = (headers: RequestHeaders | undefined): string =>
  Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`).join('\n');
