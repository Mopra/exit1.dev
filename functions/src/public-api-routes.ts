// Route naming and the scope each route needs, for the public API router.
// The scope mapping is authorisation: public-api-routes.test.ts pins it for every route.
import * as logger from "firebase-functions/logger";
import { API_SCOPES, type ApiScope } from "./api-scopes";

// --- Route helpers ---

export function getRouteName(segments: string[], method: string): string {
  // /v1/public/alerts/...
  if (segments[2] === 'alerts') {
    // /v1/public/alerts/email[/test]
    if (segments[3] === 'email') {
      if (segments.length === 5 && segments[4] === 'test') return 'alerts_email_test';
      if (segments.length === 4) return method === 'PATCH' ? 'alerts_email_update' : 'alerts_email_get';
    }
    // /v1/public/alerts/webhooks[/:id[/test]]
    if (segments[3] === 'webhooks') {
      if (segments.length === 6 && segments[5] === 'test') return 'alerts_webhook_test';
      if (segments.length === 5) return 'alerts_webhook_delete';
      if (segments.length === 4) return method === 'POST' ? 'alerts_webhook_create' : 'alerts_webhooks_list';
    }
    return 'alerts_default';
  }
  // /v1/public/sla-reports[/:id]
  if (segments[2] === 'sla-reports') {
    return segments.length === 4 ? 'sla_reports_detail' : 'sla_reports_list';
  }
  // /v1/public/status-pages/:id/snapshot
  if (segments.length === 5 && segments[2] === 'status-pages' && segments[4] === 'snapshot') {
    return 'status_pages_snapshot';
  }
  // /v1/public/account
  if (segments.length === 3 && segments[2] === 'account') {
    return 'account_get';
  }
  // /v1/public/checks/status (fixed name; must win over /checks/:id)
  if (segments.length === 4 && segments[2] === 'checks' && segments[3] === 'status' && method === 'GET') {
    return 'checks_status';
  }
  // /v1/public/checks/:id/history
  if (segments.length === 5 && segments[2] === 'checks' && segments[4] === 'history') {
    return 'checks_history';
  }
  // /v1/public/checks/:id/stats
  if (segments.length === 5 && segments[2] === 'checks' && segments[4] === 'stats') {
    return 'checks_stats';
  }
  // /v1/public/checks/:id/toggle
  if (segments.length === 5 && segments[2] === 'checks' && segments[4] === 'toggle') {
    return 'checks_toggle';
  }
  // /v1/public/checks/:id
  if (segments.length === 4 && segments[2] === 'checks') {
    if (method === 'PATCH') return 'checks_update';
    if (method === 'DELETE') return 'checks_delete';
    return 'checks_detail';
  }
  // /v1/public/checks
  if (segments.length === 3 && segments[2] === 'checks') {
    if (method === 'POST') return 'checks_create';
    return 'checks_list';
  }
  return 'default';
}

export function getRequiredScope(method: string, routeName: string): ApiScope {
  if (routeName.startsWith('alerts_')) {
    // Reads are GET-only; everything else touches a delivery channel.
    return method === 'GET' ? API_SCOPES.ALERTS_READ : API_SCOPES.ALERTS_WRITE;
  }
  if (routeName === 'account_get') return API_SCOPES.CHECKS_READ;
  if (routeName === 'checks_delete') return API_SCOPES.CHECKS_DELETE;
  if (method === 'POST' || method === 'PATCH') return API_SCOPES.CHECKS_WRITE;
  return API_SCOPES.CHECKS_READ;
}

// Helper function to safely parse BigQuery timestamp
export function parseBigQueryTimestamp(
  timestamp: unknown,
  entryId: string,
  fallback: number = Date.now()
): number {
  try {
    if (!timestamp) {
      logger.warn(`Missing timestamp for entry ${entryId}, using fallback`);
      return fallback;
    }

    if (typeof timestamp === 'object' && timestamp !== null && 'value' in timestamp) {
      const value = (timestamp as { value: unknown }).value;
      if (typeof value === 'string' && value) {
        const parsed = new Date(value).getTime();
        if (!isNaN(parsed)) {
          return parsed;
        }
        logger.warn(`Invalid timestamp value for entry ${entryId}: ${value}`);
      }
    } else if (timestamp instanceof Date) {
      return timestamp.getTime();
    } else if (typeof timestamp === 'number') {
      if (!isNaN(timestamp) && timestamp > 0) {
        return timestamp;
      }
      logger.warn(`Invalid timestamp number for entry ${entryId}: ${timestamp}`);
    } else if (typeof timestamp === 'string') {
      const parsed = new Date(timestamp).getTime();
      if (!isNaN(parsed)) {
        return parsed;
      }
      logger.warn(`Invalid timestamp string for entry ${entryId}: ${timestamp}`);
    } else {
      logger.warn(`Unexpected timestamp format for entry ${entryId}:`, typeof timestamp);
    }
  } catch (e) {
    logger.error(`Error parsing timestamp for entry ${entryId}:`, e);
  }
  return fallback;
}
