// ============================================================================
// FOLDER ACCESS (Pro): the rules for view-only guests
//
// An account owner can let someone see the checks in chosen folders and
// nothing else. Those people are NOT team members. Their grant lives in its own
// collection, teamFolderMembers, which team-access.ts, firestore.rules, the
// live feed, API keys and MCP never read, so every one of those refuses them.
// Never store a folder list on teamMembers: code that ignores the field would
// give full access.
//
// Only shared-checks.ts serves these people, and only what is allowed here.
//
// Pure: no Firebase imports, so every rule can be unit-tested.
// ============================================================================

import { KeyAccessError, canAccessCheck, parseKeyAccess } from "./public-api-access";
import { folderPathError, normalizeFolderParam } from "./public-api-folder";

export const FOLDER_MEMBERS_COLLECTION = "teamFolderMembers";
export const FOLDER_INVITES_COLLECTION = "teamFolderInvites";

export interface FolderMemberDoc {
  ownerUid: string;
  memberUid: string;
  folders: string[];
  email: string;
  name?: string | null;
  ownerName?: string | null;
  ownerEmail?: string | null;
  invitedByUid: string;
  joinedAt: number;
  updatedAt: number;
}

export interface FolderInviteDoc {
  ownerUid: string;
  email: string;
  folders: string[];
  invitedByUid: string;
  ownerName?: string | null;
  ownerEmail?: string | null;
  createdAt: number;
  expiresAt: number;
}

/** Drop folders that another folder in the list already covers. */
function withoutCovered(folders: string[]): string[] {
  return folders.filter((f) => !folders.some((other) => other !== f && f.startsWith(`${other}/`)));
}

/**
 * The folders an owner picked, cleaned up. Throws KeyAccessError with a
 * message for the owner. At least one folder is required.
 */
export function parseGrantFolders(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new KeyAccessError("Choose at least one folder");
  }
  const access = parseKeyAccess({ folders: raw });
  if (!access || access.folders.length === 0) throw new KeyAccessError("Choose at least one folder");
  for (const folder of access.folders) {
    const error = folderPathError(folder);
    if (error) throw new KeyAccessError(error);
  }
  return withoutCovered(access.folders);
}

/**
 * The folders on a stored grant. One entry that is not a clean folder path
 * makes the whole list worthless: a broken grant opens nothing.
 */
export function readGrantFolders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const clean = raw.every((f) => typeof f === "string" && f !== "" && normalizeFolderParam(f) === f);
  return clean ? withoutCovered([...new Set(raw as string[])]) : [];
}

/** True when a check in this folder is covered by the granted folders. */
export function folderIsGranted(folders: string[], checkFolder: unknown): boolean {
  return folders.length > 0 && canAccessCheck({ checkIds: [], folders }, "", checkFolder);
}

/**
 * The folders `memberUid` may see in `ownerUid`'s account, from the stored
 * grant. The ids are compared too: a doc id is two uids joined by "_", so the
 * id alone is not proof of who the grant is for.
 */
export function grantedFolders(grant: unknown, ownerUid: string, memberUid: string): string[] {
  if (!grant || typeof grant !== "object" || ownerUid === memberUid) return [];
  const doc = grant as Partial<FolderMemberDoc>;
  if (doc.ownerUid !== ownerUid || doc.memberUid !== memberUid) return [];
  return readGrantFolders(doc.folders);
}

// ── What a guest is shown ───────────────────────────────────────────────────

/** The only Firestore fields read for the shared list. */
export const SHARED_CHECK_SOURCE_FIELDS = [
  "userId", "name", "url", "folder", "status", "disabled", "maintenanceMode",
  "responseTime", "lastChecked", "lastError", "orderIndex",
] as const;

export interface SharedCheck {
  id: string;
  name: string;
  url: string | null;
  folder: string;
  status: SharedStatus;
  responseTime: number | null;
  lastChecked: number | null;
  lastError: string | null;
}

export type SharedStatus = "online" | "offline" | "degraded" | "unknown" | "disabled" | "maintenance";

const MASK = "[hidden]";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_LABEL = /^(?:bot|token|tokens|key|keys|apikey|api[-_]key|secret|secrets|auth|password|pass|hook|hooks|webhook|webhooks)$/i;

/** Does this piece of a URL look like a credential and not like a word? */
function looksSecret(piece: string): boolean {
  if (UUID.test(piece)) return true;
  const mixed = /[a-z]/.test(piece) && /[A-Z]/.test(piece);
  const digits = /\d/.test(piece);
  if (piece.length >= 20 && mixed && digits) return true;
  return piece.split(/[^A-Za-z0-9]+/).some((chunk) => {
    const chunkDigits = /\d/.test(chunk);
    const chunkLetters = /[A-Za-z]/.test(chunk);
    if (chunk.length >= 16 && chunkDigits && chunkLetters) return true;
    if (chunk.length >= 20 && /[a-z]/.test(chunk) && /[A-Z]/.test(chunk)) return true;
    return chunk.length >= 32;
  });
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safePath(pathname: string): string {
  const segments = pathname.split("/");
  return segments.map((segment, i) => {
    if (!segment) return segment;
    const plain = decode(segment);
    if (/[=;]/.test(plain) || looksSecret(plain)) return MASK;
    // /token/abc123: a short secret given away by the word before it.
    const before = i > 0 ? decode(segments[i - 1]) : "";
    if (SECRET_LABEL.test(before) && /\d/.test(plain) && !/^v\d+$/i.test(plain)) return MASK;
    return segment;
  }).join("/");
}

/**
 * A check's address without what can be a secret: login details, the whole
 * query string and fragment, and path parts that look like a token. Null when
 * there is nothing safe to show. A heartbeat address IS its secret.
 */
export function safeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const text = raw.trim();
  if (/^heartbeat:/i.test(text)) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!url.host) return null;
  const host = url.host.split(".").map((label) => (looksSecret(label) ? MASK : label)).join(".");
  const path = url.pathname === "/" ? "" : safePath(url.pathname);
  return `${hasScheme ? `${url.protocol}//` : ""}${host}${path}`;
}

/** A check's name. Names often start life as the URL, so URLs in them are cleaned too. */
export function safeName(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return "Unnamed check";
  const words = text.split(/\s+/).map((word) => {
    if (/heartbeat:\/\//i.test(word)) return "Heartbeat";
    const isUrl = word.includes("://") || /^[^/?#@]+\.[^/?#@]+[/?#]/.test(word) || /^[^/\s]+:[^/\s]+@/.test(word);
    if (isUrl) return safeUrl(word) ?? MASK;
    return looksSecret(word) ? MASK : word;
  });
  return words.join(" ");
}

/**
 * A probe error as one of a fixed set of sentences. The stored text can hold
 * URLs, expected response texts and pieces of the response, so none of it is
 * passed on. Only a three digit HTTP status is copied out.
 *
 * Response checks come first: their text quotes the owner's own words, which
 * could match any of the later patterns.
 */
export function safeError(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const text = raw.trim();
  if (/^(response (did not contain|contained forbidden)|jsonpath|no json assertion|\d+ json assertions)/i.test(text)) {
    return "The response did not have the expected content";
  }
  if (/heartbeat/i.test(text)) return "No heartbeat received in time";
  if (/redirect/i.test(text)) return "The redirect was not as expected";
  if (/timed? ?out|timeout|ETIMEDOUT/i.test(text)) return "Timed out";
  if (/ECONNREFUSED|refused/i.test(text)) return "Connection refused";
  if (/ECONNRESET|EPIPE|socket hang up|reset/i.test(text)) return "Connection was cut off";
  if (/ENOTFOUND|EAI_AGAIN|NXDOMAIN|\bDNS\b/i.test(text)) return "The domain name could not be looked up";
  if (/EHOSTUNREACH|ENETUNREACH|unreachable/i.test(text)) return "The server could not be reached";
  if (/certificate|\bcert\b|\bSSL\b|\bTLS\b/i.test(text)) return "Certificate problem";
  const http = text.match(/\b(?:HTTP|status(?: code)?)[ :]*([1-5]\d\d)\b/i);
  if (http) return `HTTP ${http[1]}`;
  if (/^ping|packet loss/i.test(text)) return "No answer to ping";
  return "The check failed";
}

const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function sharedStatus(doc: Record<string, unknown>): SharedStatus {
  if (doc.disabled === true) return "disabled";
  if (doc.maintenanceMode === true) return "maintenance";
  const s = doc.status;
  return s === "online" || s === "offline" || s === "degraded" ? s : "unknown";
}

/** One check as a guest sees it. Built field by field: a new field on the check doc never shows up here by itself. */
export function toSharedCheck(id: string, doc: Record<string, unknown>): SharedCheck {
  const status = sharedStatus(doc);
  return {
    id,
    name: safeName(doc.name ?? doc.url),
    url: safeUrl(doc.url),
    folder: normalizeFolderParam(typeof doc.folder === "string" ? doc.folder : null) ?? "",
    status,
    responseTime: finite(doc.responseTime),
    lastChecked: finite(doc.lastChecked),
    // A recovered check can keep its old error on the doc.
    lastError: status === "offline" || status === "degraded" ? safeError(doc.lastError) : null,
  };
}

// ── History ─────────────────────────────────────────────────────────────────

export const SHARED_HISTORY_DAYS = 7;
const HOUR_MS = 60 * 60 * 1000;

/** Oldest moment read, on the hour so the first bucket is a whole one. Never more than 7 days back. */
export function sharedHistoryStart(now: number): number {
  return Math.ceil((now - SHARED_HISTORY_DAYS * 24 * HOUR_MS) / HOUR_MS) * HOUR_MS;
}

export interface SharedHistoryHour {
  /** Start of the hour, epoch ms. */
  hour: number;
  /** True when a confirmed failure outside maintenance was recorded in it. */
  down: boolean;
  avgResponseTime: number | null;
  lastError: string | null;
}

export function toSharedHistoryHour(row: Record<string, unknown>): SharedHistoryHour | null {
  const hour = Number(row.hour_ms);
  if (!Number.isFinite(hour) || hour <= 0) return null;
  const down = Number(row.down_count) > 0;
  const avg = row.avg_ms === null || row.avg_ms === undefined ? null : Number(row.avg_ms);
  return {
    hour,
    down,
    avgResponseTime: avg !== null && Number.isFinite(avg) ? Math.round(avg) : null,
    lastError: down ? safeError(row.last_error) : null,
  };
}
