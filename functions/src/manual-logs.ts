import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { resolveAccount, resolveAccountId } from "./team-access";
import { assertCheckOwnership } from "./check-ownership";
import { addManualLogDoc, listManualLogs } from "./user-logs-repo";

const MANUAL_LOG_MESSAGE_MAX = 2000;
const MANUAL_LOG_LIMIT = 500;
const ALLOWED_STATUSES = new Set(["online", "offline", "unknown", "disabled"]);

function normalizeMessage(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

function normalizeStatus(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const trimmed = value.trim();
  if (!ALLOWED_STATUSES.has(trimmed)) return "unknown";
  return trimmed;
}

function normalizeTimestamp(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return Date.now();
}

export const getManualLogs = onCall({ cors: true }, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const { websiteId, startDate, endDate, limit } = request.data || {};
  if (!websiteId) {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }

  await assertCheckOwnership(uid, String(websiteId));

  const start = Number.isFinite(startDate) ? Number(startDate) : undefined;
  const end = Number.isFinite(endDate) ? Number(endDate) : undefined;
  if (typeof start === "number" && typeof end === "number" && end < start) {
    throw new HttpsError("invalid-argument", "End date must be after start date");
  }

  const cappedLimit = Math.min(Number(limit) || MANUAL_LOG_LIMIT, MANUAL_LOG_LIMIT);

  try {
    const rows = await listManualLogs(uid, String(websiteId), { start, end, limit: cappedLimit });

    const logs = rows.map((row) => {
      const data = row.data as {
        websiteId: string;
        message: string;
        status?: string;
        timestamp: number;
        createdAt: number;
        updatedAt: number;
      };
      return {
        id: row.id,
        websiteId: data.websiteId,
        message: data.message,
        status: data.status || "unknown",
        timestamp: data.timestamp,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
      };
    });

    return { success: true, data: logs };
  } catch (error) {
    logger.error("Failed to load manual logs:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to load manual logs");
  }
});

export const addManualLog = onCall({ cors: true }, async (request) => {
  const { accountId: uid, actorUid } = await resolveAccount(request, "write");

  const { websiteId, message, timestamp, status } = request.data || {};
  if (!websiteId) {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }

  const trimmed = normalizeMessage(message);
  if (!trimmed) {
    throw new HttpsError("invalid-argument", "Message is required");
  }
  if (trimmed.length > MANUAL_LOG_MESSAGE_MAX) {
    throw new HttpsError(
      "invalid-argument",
      `Message must be ${MANUAL_LOG_MESSAGE_MAX} characters or fewer`
    );
  }

  await assertCheckOwnership(uid, String(websiteId));

  try {
    const now = Date.now();
    const logTimestamp = normalizeTimestamp(timestamp);
    const normalizedStatus = normalizeStatus(status);
    const payload = {
      userId: uid,
      // The signed-in person who wrote it, which differs from userId for team members.
      createdBy: actorUid,
      websiteId: String(websiteId),
      message: trimmed,
      status: normalizedStatus,
      timestamp: logTimestamp,
      createdAt: now,
      updatedAt: now,
    };
    const logDocId = await addManualLogDoc(uid, payload);

    return {
      success: true,
      data: {
        id: logDocId,
        websiteId: payload.websiteId,
        message: payload.message,
        status: payload.status,
        timestamp: payload.timestamp,
        createdAt: payload.createdAt,
        updatedAt: payload.updatedAt,
      },
    };
  } catch (error) {
    logger.error("Failed to add manual log:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to add manual log");
  }
});
