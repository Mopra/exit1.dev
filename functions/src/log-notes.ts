import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD } from "./env";
import { getUserTier } from "./init";
import { resolveAccount, resolveAccountId } from "./team-access";
import { assertCheckOwnership } from "./check-ownership";
import { addLogNoteDoc, deleteLogNoteDoc, getLogNote, listLogNotes, updateLogNoteFields } from "./user-logs-repo";

async function assertCommentsEntitled(uid: string): Promise<void> {
  const tier = await getUserTier(uid);
  if (tier !== "pro") {
    throw new HttpsError(
      "permission-denied",
      "Log comments are available on the Pro plan. Please upgrade to access this feature."
    );
  }
}

const NOTE_MESSAGE_MAX = 2000;

// For callables that use assertCommentsEntitled: it asks Clerk when the stored tier is old.
const CLERK_SECRETS = [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV];

const getLogKey = (websiteId: string, logId: string) => `${websiteId}:${logId}`;

function normalizeMessage(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

export const getLogNotes = onCall({ cors: true }, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const { websiteId, logId } = request.data || {};
  if (!websiteId || !logId) {
    throw new HttpsError("invalid-argument", "Website ID and log ID are required");
  }

  await assertCheckOwnership(uid, websiteId);

  try {
    const logKey = getLogKey(String(websiteId), String(logId));
    const rows = await listLogNotes(uid, logKey);
    const notes = rows.map((row) => {
      const data = row.data as {
        logId: string;
        websiteId: string;
        message: string;
        createdAt: number;
        updatedAt: number;
      };
      return {
        id: row.id,
        logId: data.logId,
        websiteId: data.websiteId,
        message: data.message,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
      };
    }).sort((a, b) => b.createdAt - a.createdAt);

    return { success: true, data: notes };
  } catch (error) {
    logger.error("Failed to load log notes:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to load log notes");
  }
});

export const addLogNote = onCall({ cors: true, secrets: CLERK_SECRETS }, async (request) => {
  const { accountId: uid, actorUid } = await resolveAccount(request, "write");

  const { websiteId, logId, message } = request.data || {};
  if (!websiteId || !logId) {
    throw new HttpsError("invalid-argument", "Website ID and log ID are required");
  }

  const trimmed = normalizeMessage(message);
  if (!trimmed) {
    throw new HttpsError("invalid-argument", "Message is required");
  }
  if (trimmed.length > NOTE_MESSAGE_MAX) {
    throw new HttpsError("invalid-argument", `Message must be ${NOTE_MESSAGE_MAX} characters or fewer`);
  }

  await assertCommentsEntitled(uid);
  await assertCheckOwnership(uid, websiteId);

  try {
    const now = Date.now();
    const logKey = getLogKey(String(websiteId), String(logId));
    const payload = {
      userId: uid,
      // The signed-in person who wrote it, which differs from userId for team members.
      createdBy: actorUid,
      websiteId: String(websiteId),
      logId: String(logId),
      logKey,
      message: trimmed,
      createdAt: now,
      updatedAt: now,
    };
    const noteDocId = await addLogNoteDoc(uid, payload);

    return {
      success: true,
      data: {
        id: noteDocId,
        logId: payload.logId,
        websiteId: payload.websiteId,
        message: payload.message,
        createdAt: payload.createdAt,
        updatedAt: payload.updatedAt,
      }
    };
  } catch (error) {
    logger.error("Failed to add log note:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to add log note");
  }
});

export const updateLogNote = onCall({ cors: true, secrets: CLERK_SECRETS }, async (request) => {
  const uid = await resolveAccountId(request, "write");

  const { websiteId, logId, noteId, message } = request.data || {};
  if (!websiteId || !logId || !noteId) {
    throw new HttpsError("invalid-argument", "Website ID, log ID, and note ID are required");
  }

  const trimmed = normalizeMessage(message);
  if (!trimmed) {
    throw new HttpsError("invalid-argument", "Message is required");
  }
  if (trimmed.length > NOTE_MESSAGE_MAX) {
    throw new HttpsError("invalid-argument", `Message must be ${NOTE_MESSAGE_MAX} characters or fewer`);
  }

  await assertCommentsEntitled(uid);
  await assertCheckOwnership(uid, websiteId);

  try {
    const logKey = getLogKey(String(websiteId), String(logId));
    const noteDocId = String(noteId);
    const stored = await getLogNote(uid, noteDocId);
    if (!stored) {
      throw new HttpsError("not-found", "Log note not found");
    }

    const data = stored as {
      userId: string;
      websiteId: string;
      logId: string;
      logKey: string;
      createdAt: number;
      updatedAt: number;
    };
    if (data.userId !== uid || data.logKey !== logKey) {
      throw new HttpsError("permission-denied", "Access denied");
    }

    const updatedAt = Date.now();
    await updateLogNoteFields(uid, noteDocId, { message: trimmed, updatedAt });

    return {
      success: true,
      data: {
        id: noteDocId,
        logId: data.logId,
        websiteId: data.websiteId,
        message: trimmed,
        createdAt: data.createdAt,
        updatedAt,
      }
    };
  } catch (error) {
    logger.error("Failed to update log note:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to update log note");
  }
});

export const deleteLogNote = onCall({ cors: true }, async (request) => {
  const uid = await resolveAccountId(request, "write");

  const { websiteId, logId, noteId } = request.data || {};
  if (!websiteId || !logId || !noteId) {
    throw new HttpsError("invalid-argument", "Website ID, log ID, and note ID are required");
  }

  await assertCheckOwnership(uid, websiteId);

  try {
    const logKey = getLogKey(String(websiteId), String(logId));
    const noteDocId = String(noteId);
    const stored = await getLogNote(uid, noteDocId);
    if (!stored) {
      throw new HttpsError("not-found", "Log note not found");
    }

    const data = stored as { userId: string; logKey: string };
    if (data.userId !== uid || data.logKey !== logKey) {
      throw new HttpsError("permission-denied", "Access denied");
    }

    await deleteLogNoteDoc(uid, noteDocId);
    return { success: true };
  } catch (error) {
    logger.error("Failed to delete log note:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to delete log note");
  }
});
