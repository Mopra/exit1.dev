import { onCall, HttpsError } from "firebase-functions/v2/https";
import { firestore, getUserTierLive } from "./init";
import { CONFIG } from "./config";
import { CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV } from "./env";
import { resolveAccount } from "./team-access";
import { ALL_SCOPES, type ApiScope } from "./api-scopes";
import { REVOKED_BY_USER } from "./plan-cut-policy";
import { KeyAccessError, parseExpiresInSeconds, parseKeyAccess, readStoredAccess, type KeyAccess } from "./public-api-access";

const API_KEYS_COLLECTION = 'apiKeys';

type ApiKeyDoc = {
  userId: string;
  name?: string;
  hash: string;
  prefix: string;
  last4: string;
  enabled: boolean;
  disabledReason?: string | null;
  scopes?: string[];
  expiresAt?: number | null;
  access?: KeyAccess | null;
  createdAt: number;
  lastUsedAt?: number;
  lastUsedPath?: string;
  /** Team member who minted the key inside the owner's account (userId). */
  createdByUid?: string;
};

async function generateApiKey(): Promise<string> {
  const { randomBytes } = await import('crypto');
  // ek_live_ + 32 bytes hex (64 chars)
  return `ek_live_${randomBytes(32).toString('hex')}`;
}

async function hashApiKey(key: string): Promise<string> {
  const { createHash } = await import('crypto');
  const pepper = process.env.API_KEY_PEPPER || '';
  return createHash('sha256').update(pepper + key).digest('hex');
}

function extractPrefix(key: string): string {
  return key.slice(0, 12);
}

function last4(key: string): string {
  return key.slice(-4);
}

// Create API key (returns plaintext once)
export const createApiKey = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  // Keys belong to the account. A teammate's key counts against the account's
  // key limit and is stamped with who made it, so removing them switches it
  // off (team.ts) and the public API can re-check their membership.
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;

  const userTier = await getUserTierLive(uid);
  const maxKeys = CONFIG.getMaxApiKeysForTier(userTier);

  // Unreachable today — every tier mints at least one key (Free included, since
  // MCP access follows API access). Kept so a future tier with maxApiKeys: 0
  // fails with an explanation rather than a confusing "maximum of 0" message.
  if (maxKeys === 0) {
    throw new HttpsError("permission-denied", "API keys are not available on your plan. Upgrade to create API keys.");
  }

  const existing = await firestore
    .collection(API_KEYS_COLLECTION)
    .where('userId', '==', uid)
    .get();
  if (existing.size >= maxKeys) {
    const nextTier = CONFIG.nextTierWithMore(userTier, 'maxApiKeys');
    const upsell = nextTier ? ` Upgrade to ${nextTier.name} for up to ${nextTier.max}.` : '';
    throw new HttpsError(
      "resource-exhausted",
      `You have reached the maximum of ${maxKeys} API key${maxKeys === 1 ? '' : 's'} for your plan.${upsell}`,
    );
  }

  const { name = '' , scopes = [], expiresInSeconds, access: rawAccess } = request.data || {};

  // Only scopes the API knows. An unknown string was stored as is; harmless
  // today (hasScope matches exactly) but it would turn into a grant the day a
  // scope with that name is added.
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string' || !ALL_SCOPES.includes(s as ApiScope))) {
    throw new HttpsError("invalid-argument", `scopes must be a list of: ${ALL_SCOPES.join(', ')}`);
  }
  const grantedScopes = [...new Set(scopes as ApiScope[])];

  let expiresIn: number | null;
  let access: KeyAccess | null;
  try {
    expiresIn = parseExpiresInSeconds(expiresInSeconds);
    access = parseKeyAccess(rawAccess);
  } catch (e) {
    if (e instanceof KeyAccessError) throw new HttpsError("invalid-argument", e.message);
    throw e;
  }

  // Every granted check must be the caller's own.
  if (access && access.checkIds.length > 0) {
    const refs = access.checkIds.map((id) => firestore.collection('checks').doc(id));
    const docs = await firestore.getAll(...refs);
    if (docs.some((d) => !d.exists || d.data()?.userId !== uid)) {
      throw new HttpsError("invalid-argument", "One or more of the selected checks was not found");
    }
  }

  const key = await generateApiKey();
  const hash = await hashApiKey(key);
  const now = Date.now();
  const expiresAt = expiresIn === null ? null : now + expiresIn * 1000;

  const docRef = await firestore.collection(API_KEYS_COLLECTION).add({
    userId: uid,
    name: String(name).slice(0, 100),
    hash,
    prefix: extractPrefix(key),
    last4: last4(key),
    enabled: true,
    scopes: grantedScopes,
    expiresAt,
    access,
    createdAt: now,
    ...(account.isMember ? { createdByUid: account.actorUid } : {}),
  } as ApiKeyDoc);

  return {
    id: docRef.id,
    key, // show once
    name,
    prefix: extractPrefix(key),
    last4: last4(key),
    createdAt: now,
    expiresAt,
    access,
  };
});

// List API keys (sanitized)
export const listApiKeys = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;

  const snap = await firestore
    .collection(API_KEYS_COLLECTION)
    .where('userId', '==', uid)
    .get();

  const keys = snap.docs.map((d) => {
    const data = d.data() as ApiKeyDoc;
    return {
      id: d.id,
      name: data.name || '',
      prefix: data.prefix,
      last4: data.last4,
      enabled: data.enabled,
      disabledReason: data.disabledReason || null,
      createdAt: data.createdAt,
      lastUsedAt: data.lastUsedAt || null,
      scopes: data.scopes || [],
      expiresAt: data.expiresAt ?? null,
      access: data.access ? readStoredAccess(data.access) : null,
      createdByUid: data.createdByUid || null,
      // The owner manages every key; a teammate only the ones they made.
      canManage: !account.isMember || data.createdByUid === account.actorUid,
    };
  });

  // Sort by createdAt descending (newest first)
  keys.sort((a, b) => b.createdAt - a.createdAt);

  return { success: true, data: keys };
});

// Revoke API key
export const revokeApiKey = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;
  const { id } = request.data || {};
  if (!id) throw new HttpsError("invalid-argument", "Key ID required");

  const ref = firestore.collection(API_KEYS_COLLECTION).doc(id);
  const doc = await ref.get();
  if (!doc.exists) throw new HttpsError("not-found", "Key not found");
  const data = doc.data() as ApiKeyDoc;
  if (data.userId !== uid) throw new HttpsError("permission-denied", "Insufficient permissions");
  if (account.isMember && data.createdByUid !== account.actorUid) {
    throw new HttpsError("permission-denied", "Only the account owner can manage keys made by someone else");
  }

  await ref.update({ ...REVOKED_BY_USER, lastUsedAt: Date.now() });
  return { success: true };
});

// Delete API key (only allowed after revoke)
export const deleteApiKey = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const account = await resolveAccount(request, "read");
  const uid = account.accountId;
  const { id } = request.data || {};
  if (!id) throw new HttpsError("invalid-argument", "Key ID required");

  const ref = firestore.collection(API_KEYS_COLLECTION).doc(id);
  const doc = await ref.get();
  if (!doc.exists) throw new HttpsError("not-found", "Key not found");
  const data = doc.data() as ApiKeyDoc;
  if (data.userId !== uid) throw new HttpsError("permission-denied", "Insufficient permissions");
  if (account.isMember && data.createdByUid !== account.actorUid) {
    throw new HttpsError("permission-denied", "Only the account owner can manage keys made by someone else");
  }
  if (data.enabled) throw new HttpsError("failed-precondition", "Revoke the key before deleting");

  await ref.delete();
  return { success: true };
});

