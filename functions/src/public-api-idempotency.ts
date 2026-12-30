// Idempotency keys for public API writes: a retried request with the same key
// gets the stored response back. Holds the one in-memory cache; use it only
// through checkIdempotency and saveIdempotency.
import { firestore } from "./init";

// --- Idempotency ---
const IDEMPOTENCY_COLLECTION = 'api_idempotency_keys';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const IDEMPOTENCY_KEY_MAX_LENGTH = 256;
const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/;

// In-memory idempotency cache to reduce Firestore reads on rapid retries
const IDEMPOTENCY_CACHE_TTL_MS = 5 * 60 * 1000;
const IDEMPOTENCY_CACHE_MAX = 2000;
const idempotencyCache = new Map<string, { statusCode: number; body: unknown; expiresAt: number }>();

interface IdempotencyRecord {
  userId: string;
  key: string;
  method: string;
  path: string;
  statusCode: number;
  responseBody: string;
  createdAt: number;
  expiresAt: number;
}

export async function checkIdempotency(
  userId: string,
  idempotencyKey: string,
  method: string,
  path: string
): Promise<{ hit: true; statusCode: number; body: unknown } | { hit: false } | { error: string }> {
  if (idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LENGTH || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return { error: 'Idempotency-Key must be 1-256 alphanumeric characters, hyphens, or underscores' };
  }

  const docId = `${userId}_${idempotencyKey}`;

  // Check in-memory cache first
  const cached = idempotencyCache.get(docId);
  if (cached && cached.expiresAt > Date.now()) {
    return { hit: true, statusCode: cached.statusCode, body: cached.body };
  }

  const docRef = firestore.collection(IDEMPOTENCY_COLLECTION).doc(docId);
  const doc = await docRef.get();

  if (!doc.exists) {
    return { hit: false };
  }

  const record = doc.data() as IdempotencyRecord;

  // Expired — delete stale doc so create() in saveIdempotency succeeds cleanly
  if (record.expiresAt <= Date.now()) {
    await docRef.delete().catch(() => {});
    return { hit: false };
  }

  // Same key, different request — reject
  if (record.method !== method || record.path !== path) {
    return { error: 'Idempotency key already used for a different request' };
  }

  const body = JSON.parse(record.responseBody);

  // Populate in-memory cache
  idempotencyCache.set(docId, { statusCode: record.statusCode, body, expiresAt: Date.now() + IDEMPOTENCY_CACHE_TTL_MS });
  if (idempotencyCache.size > IDEMPOTENCY_CACHE_MAX) {
    idempotencyCache.clear();
  }

  return { hit: true, statusCode: record.statusCode, body };
}

export async function saveIdempotency(
  userId: string,
  idempotencyKey: string,
  method: string,
  path: string,
  statusCode: number,
  responseBody: unknown
): Promise<void> {
  const docId = `${userId}_${idempotencyKey}`;
  const now = Date.now();
  const record: IdempotencyRecord = {
    userId,
    key: idempotencyKey,
    method,
    path,
    statusCode,
    responseBody: JSON.stringify(responseBody),
    createdAt: now,
    expiresAt: now + IDEMPOTENCY_TTL_MS,
  };

  // Use create() for atomic claim — if another request already saved, create() throws ALREADY_EXISTS.
  // This prevents the TOCTOU race between checkIdempotency and saveIdempotency.
  try {
    await firestore.collection(IDEMPOTENCY_COLLECTION).doc(docId).create(record);
  } catch (err: unknown) {
    const code = (err as { code?: number }).code;
    if (code === 6) {
      // ALREADY_EXISTS — another concurrent request won the race; this is fine,
      // the check was already created successfully, just skip saving.
      return;
    }
    throw err;
  }

  idempotencyCache.set(docId, { statusCode, body: responseBody, expiresAt: now + IDEMPOTENCY_CACHE_TTL_MS });
  if (idempotencyCache.size > IDEMPOTENCY_CACHE_MAX) {
    idempotencyCache.clear();
  }
}
