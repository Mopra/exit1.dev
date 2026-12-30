// URL and status code parsing for the check form. Pure: no React, no component.
// Moved out of src/components/check/CheckForm.tsx unchanged.

export type UrlProtocol = 'https://' | 'http://' | 'tcp://' | 'udp://' | 'ping://' | 'ws://' | 'wss://';

export const DEFAULT_URL_PROTOCOL: UrlProtocol = 'https://';

export const normalizeProtocol = (raw?: string | null): UrlProtocol | null => {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'http://') return 'http://';
  if (lower === 'https://') return 'https://';
  if (lower === 'tcp://') return 'tcp://';
  if (lower === 'udp://') return 'udp://';
  if (lower === 'ping://') return 'ping://';
  if (lower === 'ws://') return 'ws://';
  if (lower === 'wss://') return 'wss://';
  return null;
};

export const splitUrlProtocol = (
  value?: string | null,
  fallbackProtocol: UrlProtocol = DEFAULT_URL_PROTOCOL
): { protocol: UrlProtocol; rest: string } => {
  const raw = (value ?? '').trim();
  if (!raw) {
    return { protocol: fallbackProtocol, rest: '' };
  }
  const match = raw.match(/^(https?:\/\/|tcp:\/\/|udp:\/\/|ping:\/\/|wss?:\/\/)(.*)$/i);
  if (!match) {
    return { protocol: fallbackProtocol, rest: raw };
  }
  const protocol = normalizeProtocol(match[1]) ?? fallbackProtocol;
  return { protocol, rest: match[2] };
};

export const buildFullUrl = (value: string, protocol: UrlProtocol): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  if (/^(https?:\/\/|tcp:\/\/|udp:\/\/|ping:\/\/|wss?:\/\/)/i.test(trimmed)) {
    return trimmed;
  }
  return `${protocol}${trimmed}`;
};

export const parseSocketTarget = (value: string): { hostname: string; port: number } | null => {
  try {
    const urlObj = new URL(value);
    if (!urlObj.hostname || !urlObj.port) return null;
    const port = Number(urlObj.port);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { hostname: urlObj.hostname, port };
  } catch {
    return null;
  }
};

/**
 * Parses a status codes string that can contain individual codes and ranges.
 * Examples: "200", "200, 201, 204", "200-299", "200-299, 301-308, 400"
 */
export const parseStatusCodes = (input: string): number[] => {
  const codes: number[] = [];
  const parts = input.split(',').map(s => s.trim()).filter(s => s);

  for (const part of parts) {
    // Check if it's a range (e.g., "200-299")
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (!isNaN(start) && !isNaN(end) && start <= end && start >= 100 && end <= 599) {
        for (let i = start; i <= end; i++) {
          if (!codes.includes(i)) {
            codes.push(i);
          }
        }
      }
    } else {
      // Single code
      const code = parseInt(part, 10);
      if (!isNaN(code) && code >= 100 && code <= 599 && !codes.includes(code)) {
        codes.push(code);
      }
    }
  }

  return codes.sort((a, b) => a - b);
};
