import { httpsCallable } from "@/lib/callable";
import { getErrorMessage, serverReason, type CallableError, type ErrorWording } from "@/lib/callable-error";
import type { MapLocation } from '@/lib/public-status-view';
import { functions } from '../firebase';
import { statsCache, historyCache, reportMetricsCache, cacheKeys } from '../utils/cache';
import { failureOf } from '../lib/report-request';
import { reportCacheKey } from '../lib/report-rolling';
import type {
  ApiResponse,
  AddWebsiteRequest,
  UpdateWebsiteRequest,
  ToggleWebsiteStatusRequest,
  SaveWebhookRequest,
  UpdateWebhookRequest,
  SystemStatus,
  PaginatedResponse,
  CheckHistory,
  ReportMetrics,
  Website,
  LogNote,
  ManualLogEntry,
  ManualCheckResult,
  ApiKey,
  CreateApiKeyResponse,
  CreateApiKeyOptions,
  OrganizationBillingProfile,
  McpAuthorizationRequest,
  AgentClaim,
  McpConnection,
  PublicMonitorFollow,
  EmailProviderSettingsInput,
  WebhookEvent,
  AlertCoverageReport,
  NoChannelNotifyResult,
  LifecycleSweepResult
} from './types';
import type { DomainExpiry, DomainIntelligenceItem, IncidentStatus, LinkedDowntime, SlaPreviewDraft, SlaReportInput, StatusPageCustomDomain } from '../types';

export type IncidentUpdateInput = { status: IncidentStatus; message: string; createdAt?: number };

export type ManageIncidentRequest =
  | { action: 'create'; statusPageId: string; title: string; affectedCheckIds: string[]; linkedDowntime: LinkedDowntime | null; startedAt?: number; update: IncidentUpdateInput }
  | { action: 'edit'; statusPageId: string; incidentId: string; title?: string; affectedCheckIds?: string[]; linkedDowntime?: LinkedDowntime | null; startedAt?: number }
  | { action: 'delete'; statusPageId: string; incidentId: string }
  | { action: 'addUpdate'; statusPageId: string; incidentId: string; update: IncidentUpdateInput }
  | { action: 'editUpdate'; statusPageId: string; incidentId: string; updateId: string; update: Partial<IncidentUpdateInput> }
  | { action: 'deleteUpdate'; statusPageId: string; incidentId: string; updateId: string };

// ---------- domain-intelligence types ----------

interface RdapDomainInfo {
  expiryDate?: number;
  createdDate?: number;
  updatedDate?: number;
  registrar?: string;
  registrarUrl?: string;
  nameservers?: string[];
  registryStatus?: string[];
  daysUntilExpiry?: number;
}

// ---------- API client ----------

export class Exit1ApiClient {
  private functions = functions;

  // ---- generic call helpers ----

  /** Call a Firebase callable and return `result.data` as `T`. */
  private async call<T>(
    name: string,
    args?: unknown,
    fallback = 'Request failed',
    wording?: ErrorWording,
  ): Promise<ApiResponse<T>> {
    try {
      const fn = httpsCallable(this.functions, name);
      const result = await fn(args ?? {});
      return { success: true, data: result.data as T };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error, fallback, wording), code: (error as CallableError | null)?.code };
    }
  }

  /** Call a Firebase callable whose response is `{ data: T }` and unwrap it. */
  private async callUnwrap<T>(
    name: string,
    args?: unknown,
    fallback = 'Request failed',
    wording?: ErrorWording,
  ): Promise<ApiResponse<T>> {
    try {
      const fn = httpsCallable(this.functions, name);
      const result = await fn(args ?? {});
      const wrapped = result.data as { data: T } | undefined;
      if (wrapped?.data !== undefined) {
        return { success: true, data: wrapped.data };
      }
      return { success: false, error: 'No data received' };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error, fallback, wording), code: (error as CallableError | null)?.code };
    }
  }

  /** Call a Firebase callable that returns no useful data. */
  private async callVoid(
    name: string,
    args?: unknown,
    fallback = 'Request failed',
    wording?: ErrorWording,
  ): Promise<ApiResponse> {
    try {
      const fn = httpsCallable(this.functions, name);
      await fn(args ?? {});
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error, fallback, wording), code: (error as CallableError | null)?.code };
    }
  }

  // ---- Website Management ----

  addWebsite(request: AddWebsiteRequest) {
    return this.call<{
      id: string;
      status?: 'online' | 'offline' | 'degraded';
      responseTime?: number;
      detailedStatus?: string;
    }>("addCheck", request, 'Failed to add website', 'server');
  }

  bulkAddChecks(checks: AddWebsiteRequest[]) {
    return this.call<{ results: Array<{ url: string; name?: string; success: boolean; id?: string; error?: string }> }>(
      "bulkAddChecks", { checks }, 'Failed to bulk import checks', 'server',
    );
  }

  exportChecksCsv(options: {
    columns?: string[];
    includeHistory?: boolean;
    startDate?: number;
    endDate?: number;
  } = {}) {
    return this.call<{
      success: boolean;
      checksCsv: string;
      checksFilename: string;
      checksRowCount: number;
      historyCsv?: string;
      historyFilename?: string;
      historyRowCount?: number;
      historyTruncated?: boolean;
    }>(
      "exportChecksCsv", options, 'Failed to export checks',
      {
        'functions/permission-denied': 'CSV export is available on the Pro plan',
      },
    );
  }

  getChecks() {
    return this.callUnwrap<Website[]>("getChecks", {}, 'Failed to get checks');
  }

  // url and name may be left out: updateCheck keeps the stored ones.
  updateWebsite(request: Partial<UpdateWebsiteRequest> & { id: string }) {
    return this.callVoid("updateCheck", request, 'Failed to update website', 'server');
  }

  deleteWebsite(id: string) {
    return this.callVoid("deleteWebsite", { id }, 'Failed to delete website', 'server');
  }

  toggleWebsiteStatus(request: ToggleWebsiteStatusRequest) {
    return this.call<{ disabled: boolean; message: string }>(
      "toggleCheckStatus", request, 'Failed to toggle website status', 'server',
    );
  }

  /** Enable many checks in one call. Each id gets its own result. */
  bulkEnableChecks(ids: string[]) {
    return this.call<{ results: Array<{ id: string; success: boolean; error?: string }> }>(
      "bulkEnableChecks", { ids }, 'Failed to enable checks', 'server',
    );
  }

  /** Delete many checks in one call (at most 1,000). Each id gets its own result. */
  bulkDeleteChecks(ids: string[]) {
    return this.call<{ results: Array<{ id: string; success: boolean; error?: string }> }>(
      "bulkDeleteChecks", { ids }, 'Failed to delete checks', 'server',
    );
  }

  // ---- Maintenance ----

  toggleMaintenanceMode(request: { checkId: string; enabled: boolean; duration?: number; reason?: string }) {
    return this.call<{ maintenanceMode: boolean; message: string }>(
      "toggleMaintenanceMode", request, 'Failed to toggle maintenance mode',
    );
  }

  scheduleMaintenanceWindow(request: { checkId: string; startTime: number; duration: number; reason?: string }) {
    return this.call<{ message: string }>("scheduleMaintenanceWindow", request, 'Failed to schedule maintenance');
  }

  cancelScheduledMaintenance(request: { checkId: string }) {
    return this.call<{ message: string }>("cancelScheduledMaintenance", request, 'Failed to cancel scheduled maintenance');
  }

  setRecurringMaintenance(request: { checkId: string; daysOfWeek: number[]; startTimeMinutes: number; durationMinutes: number; timezone: string; reason?: string }) {
    return this.call<{ message: string }>("setRecurringMaintenance", request, 'Failed to set recurring maintenance');
  }

  deleteRecurringMaintenance(request: { checkId: string }) {
    return this.call<{ message: string }>("deleteRecurringMaintenance", request, 'Failed to delete recurring maintenance');
  }

  // ---- Manual Checks ----

  manualCheck(websiteId: string) {
    return this.call<ManualCheckResult>(
      "manualCheck", { checkId: websiteId }, 'Failed to check website',
    );
  }

  refreshCheckMetadata(websiteId: string) {
    return this.call<{ success: boolean; hasGeo: boolean; country?: string; city?: string; ip?: string; message?: string }>(
      "refreshCheckMetadata", { checkId: websiteId }, 'Failed to refresh geo data',
    );
  }

  updateCheckRegions() {
    return this.call<{ updated: number; updates?: Array<{ id: string; from: string; to: string }> }>(
      "updateCheckRegions", {}, 'Failed to update check regions',
    );
  }

  // ---- Log Notes ----

  getLogNotes(websiteId: string, logId: string) {
    return this.callUnwrap<LogNote[]>("getLogNotes", { websiteId, logId }, 'Failed to load log notes');
  }

  addLogNote(websiteId: string, logId: string, message: string) {
    return this.callUnwrap<LogNote>("addLogNote", { websiteId, logId, message }, 'Failed to add log note');
  }

  updateLogNote(websiteId: string, logId: string, noteId: string, message: string) {
    return this.callUnwrap<LogNote>("updateLogNote", { websiteId, logId, noteId, message }, 'Failed to update log note');
  }

  deleteLogNote(websiteId: string, logId: string, noteId: string) {
    return this.callVoid("deleteLogNote", { websiteId, logId, noteId }, 'Failed to delete log note');
  }

  // ---- Manual Logs ----

  getManualLogs(websiteId: string, startDate?: number, endDate?: number) {
    return this.callUnwrap<ManualLogEntry[]>("getManualLogs", { websiteId, startDate, endDate }, 'Failed to load manual logs');
  }

  addManualLog(websiteId: string, message: string, timestamp?: number, status?: ManualLogEntry['status']) {
    return this.callUnwrap<ManualLogEntry>("addManualLog", { websiteId, message, timestamp, status }, 'Failed to create manual log');
  }

  // ---- BigQuery History & Stats (with caching) ----

  private static readonly BQ_ERRORS: Record<string, string> = {
    'functions/deadline-exceeded': 'Request timed out. The query may be too large. Please try a shorter time range',
  };

  async getCheckHistoryBigQuery(
    websiteId: string,
    page = 1,
    limit = 25,
    searchTerm = '',
    statusFilter = 'all',
    startDate?: number,
    endDate?: number,
    includeFullDetails = false,
    forExport = false,
  ): Promise<ApiResponse<PaginatedResponse<CheckHistory>>> {
    return this.callUnwrap<PaginatedResponse<CheckHistory>>(
      "getCheckHistoryBigQuery",
      { websiteId, page, limit, searchTerm, statusFilter, startDate, endDate, includeFullDetails, ...(forExport && { forExport }) },
      'Failed to get BigQuery check history',
      Exit1ApiClient.BQ_ERRORS,
    );
  }

  /**
   * One page for the Logs table: only the columns it shows. A backend that does
   * not know `columns` yet reads includeFullDetails and answers with full rows.
   */
  getCheckHistoryTablePage(
    websiteId: string,
    page: number,
    limit: number,
    searchTerm: string,
    statusFilter: string,
    startDate: number,
    endDate: number,
  ) {
    return this.callUnwrap<PaginatedResponse<CheckHistory>>(
      "getCheckHistoryBigQuery",
      { websiteId, page, limit, searchTerm, statusFilter, startDate, endDate, includeFullDetails: true, columns: 'table' },
      'Failed to get BigQuery check history',
      Exit1ApiClient.BQ_ERRORS,
    );
  }

  /** One check result with every column. Reads only the day it was recorded on. */
  async getCheckHistoryEntry(websiteId: string, id: string, timestamp: number): Promise<ApiResponse<CheckHistory>> {
    const response = await this.getCheckHistoryBigQuery(websiteId, 1, 25, '', 'all', timestamp, timestamp + 1, true);
    if (!response.success || !response.data) {
      return { success: false, error: response.error || 'Failed to load the details' };
    }
    const entry = response.data.data.find((item) => item.id === id);
    return entry ? { success: true, data: entry } : { success: false, error: 'This result could not be found' };
  }

  getCheckHistoryDailySummary(websiteId: string, startDate: number, endDate: number) {
    return this.callUnwrap<PaginatedResponse<CheckHistory>>(
      "getCheckHistoryDailySummary",
      { websiteId, startDate, endDate },
      'Failed to get daily summary',
      Exit1ApiClient.BQ_ERRORS,
    );
  }

  async getCheckStatsBigQuery(
    websiteId: string,
    startDate?: number,
    endDate?: number,
  ): Promise<ApiResponse<ReportMetrics['stats']>> {
    try {
      const timeRange = startDate && endDate ? `${startDate}_${endDate}` : 'default';
      const cacheKey = cacheKeys.stats(websiteId, timeRange);
      const cachedData = statsCache.get(cacheKey);
      if (cachedData) return { success: true, data: cachedData };

      const fn = httpsCallable(this.functions, "getCheckStatsBigQuery");
      const result = await fn({ websiteId, startDate, endDate });
      const wrapped = result.data as { data?: ReportMetrics['stats'] } | undefined;
      if (wrapped?.data) {
        statsCache.set(cacheKey, wrapped.data);
        return { success: true, data: wrapped.data };
      }
      return { success: false, error: 'No data received' };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error, 'Failed to get BigQuery check stats', Exit1ApiClient.BQ_ERRORS) };
    }
  }

  async getCheckStatsBatchBigQuery(
    websiteIds: string[],
    startDate?: number,
    endDate?: number,
  ): Promise<ApiResponse<Array<ReportMetrics['stats'] & { websiteId: string }>>> {
    return this.callUnwrap<Array<ReportMetrics['stats'] & { websiteId: string }>>(
      "getCheckStatsBatchBigQuery",
      { websiteIds, startDate, endDate },
      'Failed to get batch BigQuery check stats',
      Exit1ApiClient.BQ_ERRORS,
    );
  }

  // ---- Status Page ----

  private static readonly STATUS_ERRORS: Record<string, string> = {
    'functions/permission-denied': 'Permission denied. You may not have access to this status page',
    'functions/not-found': 'Status page not found',
  };

  getStatusPageUptime(statusPageId: string) {
    return this.callUnwrap<{ checkUptime: Array<{ checkId: string; uptimePercentage: number }> }>(
      "getStatusPageUptime", { statusPageId }, 'Failed to get status page uptime', Exit1ApiClient.STATUS_ERRORS,
    );
  }

  getStatusPageSnapshot(statusPageId: string) {
    return this.callUnwrap<{ checks: Array<{ checkId: string; name: string; url: string; status: string; lastChecked: number; responseTime?: number | null; uptimePercentage: number | null; folder?: string | null; maintenanceEndsAt?: number | null; upcomingMaintenance?: { startsAt: number; endsAt: number } | null; map?: MapLocation | null }> }>(
      "getStatusPageSnapshot", { statusPageId }, 'Failed to get status page data', Exit1ApiClient.STATUS_ERRORS,
    );
  }

  /** The public status page a custom domain points at. Works signed out. */
  resolveStatusPageHost(hostname: string) {
    return this.callUnwrap<{ statusPageId: string | null; disabled: boolean }>(
      "resolveStatusPageHost", { hostname }, 'Failed to resolve status page', Exit1ApiClient.STATUS_ERRORS,
    );
  }

  getStatusPageHeartbeat(statusPageId: string) {
    return this.callUnwrap<{ heartbeat: Array<{ checkId: string; days: Array<{ day: number; status: string; totalChecks: number; issueCount: number; onlineChecks?: number; offlineChecks?: number; upMs?: number; downMs?: number }> }>; days: number; startDate?: number; endDate?: number }>(
      "getStatusPageHeartbeat", { statusPageId }, 'Failed to get status page heartbeat', Exit1ApiClient.STATUS_ERRORS,
    );
  }

  // ---- Status page incidents ----

  /** create / edit / delete an incident, or add / edit / delete one of its updates. */
  manageStatusPageIncident(request: ManageIncidentRequest) {
    return this.call<{ success: boolean; incidentId: string }>(
      "manageStatusPageIncident", request, 'Failed to save incident', Exit1ApiClient.STATUS_ERRORS,
    );
  }

  getStatusPageCheckDowntimes(statusPageId: string, checkId: string) {
    return this.callUnwrap<{ downtimes: Array<{ startedAt: number; endedAt: number | null; durationMs: number }>; startDate: number; endDate: number }>(
      "getStatusPageCheckDowntimes", { statusPageId, checkId }, 'Failed to load downtime history', Exit1ApiClient.STATUS_ERRORS,
    );
  }

  // ---- Status page custom domains (Pro) ----
  // Backend: functions/src/custom-domains.ts. Each call returns the page's
  // customDomain mirror; the editor also gets it live through onSnapshot.

  /**
   * The custom domain callables throw user-facing messages ("Pro includes 10
   * custom domains...", "This hostname is connected to another status page",
   * validation errors). The shared map would replace resource-exhausted,
   * invalid-argument and permission-denied with generic text, so keep the
   * backend's message unless it is a bare transport error.
   */
  private static customDomainError(error: unknown, fallback: string): string {
    const e = (error ?? {}) as CallableError;
    const retryAfter = Number(e.details?.retryAfterSeconds);
    const transport = !e.code || e.code === 'functions/internal' || e.code === 'functions/unavailable'
      || e.code === 'functions/unauthenticated' || e.code === 'functions/deadline-exceeded';
    if ((Number.isFinite(retryAfter) && retryAfter > 0) || transport || !e.message) {
      return getErrorMessage(error, fallback);
    }
    return e.message;
  }

  /** Accepts the mirror bare, as `{ customDomain }` or as `{ data }`, so a backend shape tweak does not break the UI. */
  private static unwrapCustomDomain(data: unknown): StatusPageCustomDomain | null {
    if (!data || typeof data !== 'object') return null;
    const d = data as Record<string, unknown>;
    if (typeof d.hostname === 'string') return d as unknown as StatusPageCustomDomain;
    if (d.customDomain !== undefined) return Exit1ApiClient.unwrapCustomDomain(d.customDomain);
    if (d.data !== undefined) return Exit1ApiClient.unwrapCustomDomain(d.data);
    return null;
  }

  private async callCustomDomain(name: string, args: unknown, fallback: string): Promise<ApiResponse<StatusPageCustomDomain | null>> {
    try {
      const fn = httpsCallable(this.functions, name);
      const result = await fn(args);
      return { success: true, data: Exit1ApiClient.unwrapCustomDomain(result.data) };
    } catch (error: unknown) {
      return { success: false, error: Exit1ApiClient.customDomainError(error, fallback) };
    }
  }

  /** Attach a hostname to a status page. Starts in `pending` until the TXT record is seen. */
  claimStatusPageDomain(statusPageId: string, hostname: string) {
    return this.callCustomDomain('claimStatusPageDomain', { statusPageId, hostname }, 'Failed to connect the domain');
  }

  /** Check now / Retry / Reconnect: advances the domain one step and returns the mirror. */
  checkStatusPageDomain(statusPageId: string) {
    return this.callCustomDomain('checkStatusPageDomain', { statusPageId }, 'Failed to check the domain');
  }

  /** Remove the domain from the page. Must run before deleting a page that has one. */
  releaseStatusPageDomain(statusPageId: string) {
    return this.callCustomDomain('releaseStatusPageDomain', { statusPageId }, 'Failed to remove the domain');
  }

  // ---- Client and SLA reports (Pro) ----
  // Callables in functions/src/sla-reports.ts. Every write goes through them:
  // firestore.rules make sla_reports read-only for clients.

  /** Create (no reportId) or update a report. Returns its id. */
  async upsertSlaReport(input: SlaReportInput, reportId?: string): Promise<ApiResponse<{ reportId: string }>> {
    const res = await this.call<{ reportId?: string; id?: string }>(
      'upsertSlaReport', reportId ? { reportId, ...input } : input, 'Failed to save the report', 'server',
    );
    if (!res.success) return { success: false, error: res.error };
    return { success: true, data: { reportId: res.data?.reportId ?? res.data?.id ?? reportId ?? '' } };
  }

  deleteSlaReport(reportId: string) {
    return this.callVoid('deleteSlaReport', { reportId }, 'Failed to delete the report');
  }

  /** Save the client note for one month ('YYYY-MM'). An empty note removes it. */
  setSlaReportNote(reportId: string, period: string, note: string) {
    return this.callVoid('setSlaReportNote', { reportId, period, note }, 'Failed to save the note', 'server');
  }

  /** Recompute one month now (missing month, or one computed in an old time zone). */
  async refreshSlaReport(reportId: string, period?: string): Promise<ApiResponse> {
    const res = await this.call<{ recomputed?: boolean; rateLimited?: boolean }>(
      'refreshSlaReport', period ? { reportId, period } : { reportId }, 'Failed to compute this month',
      { 'functions/resource-exhausted': 'Too many recalculations this hour. Try again later.' },
    );
    // Rate-limited with an old doc on file: the server hands back the old one.
    if (res.success && res.data?.rateLimited) {
      return { success: false, error: 'Too many recalculations this hour. Try again later.' };
    }
    return res.success ? { success: true } : { success: false, error: res.error };
  }

  /** Send this month's email to the signed-in user only. */
  sendSlaReportTest(reportId: string, period?: string) {
    return this.call<{ sentTo?: string }>(
      'sendSlaReportTest', period ? { reportId, period } : { reportId }, 'Failed to send the test email',
      { 'functions/resource-exhausted': 'Too many test emails this hour. Try again later.' },
    );
  }

  /** HTML of the monthly email. `draft` holds unsaved values, `period` picks a month of a saved report. */
  previewSlaReportEmail(reportId: string | null, draft: SlaPreviewDraft, period?: string) {
    return this.call<{ html: string; subject?: string }>(
      'previewSlaReportEmail',
      { draft, ...(reportId ? { reportId } : {}), ...(period ? { period } : {}) },
      'Failed to build the email preview',
    );
  }

  /** The client report email with example data. Works on every plan. */
  previewSampleClientReport() {
    return this.call<{ html: string; subject?: string }>(
      'previewSlaReportEmail', { sample: true }, 'Failed to load the example',
    );
  }

  // ---- Report Metrics (with caching) ----

  async getReportMetrics(
    websiteId: string,
    startDate: number,
    endDate: number,
  ): Promise<ApiResponse<ReportMetrics> & { retryAfterSeconds?: number; reason?: string | null }> {
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const cacheKey = cacheKeys.reportMetrics(websiteId, reportCacheKey(startDate, endDate, timeZone));
      const cachedData = reportMetricsCache.get(cacheKey);
      if (cachedData) return { success: true, data: cachedData as ReportMetrics };

      const fn = httpsCallable(this.functions, "getCheckReportMetrics");
      const result = await fn({ websiteId, startDate, endDate, timeZone });
      const wrapped = result.data as { data?: ReportMetrics } | undefined;
      // Without `report` the answer is from a backend that still counts wrong.
      if (wrapped?.data?.report) {
        reportMetricsCache.set(cacheKey, wrapped.data);
        return { success: true, data: wrapped.data };
      }
      return { success: false, error: 'The report did not load. Please try again' };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error, 'The report did not load. Please try again', {
          'functions/internal': 'The report did not load. Please try again',
          'functions/deadline-exceeded': 'The report took too long to load. Please try again',
          'functions/resource-exhausted': serverReason(error) ?? 'Too many reports at once. Please try again in a moment',
        }),
        retryAfterSeconds: (error as CallableError | null)?.details?.retryAfterSeconds,
        reason: failureOf(error).reason,
      };
    }
  }

  async getCheckHistoryForStats(
    websiteId: string,
    startDate: number,
    endDate: number,
  ): Promise<ApiResponse<CheckHistory[]>> {
    try {
      const timeRange = `${startDate}_${endDate}`;
      const cacheKey = cacheKeys.historyForStats(websiteId, timeRange);
      const cached = historyCache.get(cacheKey);
      if (cached) return { success: true, data: cached as CheckHistory[] };

      const fn = httpsCallable(this.functions, "getCheckHistoryForStats");
      const result = await fn({ websiteId, startDate, endDate });
      const wrapped = result.data as { data?: CheckHistory[] } | undefined;
      if (wrapped?.data) {
        historyCache.set(cacheKey, wrapped.data, 10 * 60 * 1000);
        return { success: true, data: wrapped.data };
      }
      return { success: false, error: 'No data received' };
    } catch (error: unknown) {
      return { success: false, error: getErrorMessage(error, 'Failed to get BigQuery check history for stats') };
    }
  }

  // ---- Webhooks ----

  saveWebhook(request: SaveWebhookRequest) {
    return this.call<{ id: string }>("saveWebhookSettings", request, 'Failed to save webhook');
  }

  updateWebhook(request: UpdateWebhookRequest) {
    return this.callVoid("updateWebhookSettings", request, 'Failed to update webhook');
  }

  deleteWebhook(id: string) {
    return this.callVoid("deleteWebhook", { id }, 'Failed to delete webhook');
  }

  testWebhook(id: string) {
    return this.call<{ status: number; statusText: string; message: string }>(
      "testWebhook", { id }, 'Failed to test webhook',
    );
  }

  // Telegram: mint a one-time bot deep link, then poll until the user presses
  // Start (or adds the bot to a group). The returned url is saved as a webhook.
  createTelegramLink() {
    return this.call<{ code: string; url: string; groupUrl: string; expiresAt: number }>(
      "createTelegramLink", {}, 'Failed to create Telegram link',
    );
  }

  getTelegramLink(code: string) {
    return this.call<
      { linked: false; expired: boolean } | { linked: true; chatTitle: string | null; url: string }
    >("getTelegramLink", { code }, 'Failed to check Telegram link');
  }

  // ---- System ----

  getSystemStatus() {
    return this.call<SystemStatus>("getSystemStatus", {}, 'Failed to get system status');
  }

  // ---- Deploy Mode (admin only) ----

  enableDeployMode(request: { durationMinutes?: number; reason?: string }) {
    return this.call<{ expiresAt: number }>("enableDeployMode", request, 'Failed to enable deploy mode');
  }

  disableDeployMode() {
    return this.callVoid("disableDeployMode", {}, 'Failed to disable deploy mode');
  }

  // ---- Phase 7 heartbeat-defer toggle (admin only) ----

  toggleHeartbeatDefer(enabled: boolean) {
    return this.call<{ enabled: boolean }>(
      "toggleHeartbeatDefer",
      { enabled },
      `Failed to ${enabled ? 'enable' : 'disable'} heartbeat-defer`,
    );
  }

  // ---- Transactional email provider switch (admin only) ----

  setEmailProvider(settings: EmailProviderSettingsInput) {
    return this.call<{ settings: EmailProviderSettingsInput }>(
      "setEmailProvider",
      settings,
      'Failed to update the email provider',
    );
  }

  // ---- Account ----

  /** Ends a paid plan or trial first. `reason` is the optional "What made you leave?" answer. */
  deleteUserAccount(reason = '') {
    return this.call<{ deletedCounts: { checks: number; webhooks: number }; message: string }>(
      "deleteUserAccount", { reason }, 'Failed to delete user account',
    );
  }

  // ---- Organization ----

  updateOrganizationBillingProfile(organizationId: string, profile: OrganizationBillingProfile | null) {
    return this.callVoid(
      "updateOrganizationBillingProfile",
      { organizationId, profile },
      'Failed to update organization billing profile',
    );
  }

  // ---- API Keys ----

  createApiKey(name: string, { scopes = [], expiresInSeconds = null, access = null }: CreateApiKeyOptions = {}) {
    return this.call<CreateApiKeyResponse>(
      "createApiKey",
      { name, scopes, expiresInSeconds, access },
      'Failed to create API key',
    );
  }

  listApiKeys() {
    return this.callUnwrap<ApiKey[]>("listApiKeys", {}, 'Failed to list API keys');
  }

  revokeApiKey(id: string) {
    return this.callVoid("revokeApiKey", { id }, 'Failed to revoke API key');
  }

  deleteApiKey(id: string) {
    return this.callVoid("deleteApiKey", { id }, 'Failed to delete API key');
  }

  // ---- MCP / agent connections ----

  getMcpAuthorizationRequest(requestId: string) {
    return this.callUnwrap<McpAuthorizationRequest>(
      "getMcpAuthorizationRequest",
      { requestId },
      'Failed to load the authorization request',
    );
  }

  getAgentClaim() {
    return this.callUnwrap<AgentClaim>("getAgentClaim", {}, 'Failed to load this account');
  }

  /** Take ownership of an agent-created account, keeping or cutting the agent's access. */
  claimAgentAccount(keepAgentAccess: boolean, emailAlerts: boolean) {
    return this.call<{ success: boolean }>(
      "claimAgentAccount",
      { keepAgentAccess, emailAlerts },
      'Failed to claim the account',
    );
  }

  /** Approve or deny a pending MCP authorization. Returns where to send the browser next. */
  decideMcpAuthorization(requestId: string, approved: boolean) {
    return this.call<{ success: boolean; redirectTo: string }>(
      "approveMcpAuthorization",
      { requestId, approved },
      approved ? 'Failed to approve the connection' : 'Failed to cancel the connection',
    );
  }

  listMcpConnections() {
    return this.callUnwrap<McpConnection[]>("listMcpConnections", {}, 'Failed to list agent connections');
  }

  revokeMcpConnection(clientId: string) {
    return this.callVoid("revokeMcpConnection", { clientId }, 'Failed to revoke the connection');
  }

  // ---- Followed services (public monitors) ----

  listPublicMonitorFollows() {
    return this.callUnwrap<PublicMonitorFollow[]>("listPublicMonitorFollows", {}, 'Failed to load followed services');
  }

  followPublicMonitor(slug: string) {
    return this.callUnwrap<PublicMonitorFollow>("followPublicMonitor", { slug }, 'Failed to follow this service');
  }

  unfollowPublicMonitor(checkId: string) {
    return this.callVoid("unfollowPublicMonitor", { checkId }, 'Failed to unfollow this service');
  }

  // ---- Domain Intelligence ----

  private static readonly DOMAIN_PERM_ERROR: Record<string, string> = {
    'functions/permission-denied': 'Domain Intelligence is only available for Nano subscribers',
  };

  getDomainIntelligence() {
    return this.callUnwrap<{ domains: DomainIntelligenceItem[]; count: number }>(
      "getDomainIntelligence", {}, 'Failed to get domain intelligence data',
    );
  }

  enableDomainExpiry(checkId: string, alertThresholds?: number[]) {
    return this.callUnwrap<{ checkId: string; domainExpiry: DomainExpiry }>(
      "enableDomainExpiry", { checkId, alertThresholds },
      'Failed to enable domain expiry monitoring',
      Exit1ApiClient.DOMAIN_PERM_ERROR,
    );
  }

  disableDomainExpiry(checkId: string) {
    return this.callVoid("disableDomainExpiry", { checkId }, 'Failed to disable domain expiry monitoring');
  }

  updateDomainExpiry(checkId: string, alertThresholds: number[]) {
    return this.callVoid("updateDomainExpiry", { checkId, alertThresholds }, 'Failed to update domain expiry settings');
  }

  refreshDomainExpiry(checkId: string) {
    return this.callUnwrap<{ checkId: string } & RdapDomainInfo>(
      "refreshDomainExpiry", { checkId },
      'Failed to refresh domain expiry data',
      { 'functions/resource-exhausted': 'Daily refresh limit reached (50/day)' },
    );
  }

  bulkEnableDomainExpiry(checkIds: string[]) {
    return this.callUnwrap<{ results: Array<{ checkId: string; success: boolean; error?: string; domain?: string }> }>(
      "bulkEnableDomainExpiry", { checkIds },
      'Failed to enable domain expiry monitoring',
      Exit1ApiClient.DOMAIN_PERM_ERROR,
    );
  }

  // ---- Onboarding ----

  /**
   * Turn on email alerts for every check, present and future.
   *
   * Used by the onboarding alert step. `checkFilter.mode: 'all'` is the load-bearing
   * part: the app's default is `'include'`, which only alerts on checks the user has
   * explicitly ticked, so a saved recipient with the default filter still delivers
   * nothing. Both `events` and `checkFilter.defaultEvents` are sent because the
   * delivery gate reads whichever is present.
   */
  enableEmailAlertsForAllChecks(recipients: string[], events: WebhookEvent[]) {
    // A dedicated callable that MERGES with any existing document. Calling
    // `saveEmailSettings` here replaced recipients and events wholesale, which for
    // a returning user meant three saved addresses became one.
    return this.call<{ success: boolean }>(
      "enableEmailAlertsForAllChecks",
      { recipients, events },
      'Failed to turn on email alerts',
    );
  }

  submitOnboardingResponse(request: {
    sources: string[];
    useCases: string[];
    teamSize: string;
    planChoice: 'personal' | 'nano' | null;
  }) {
    return this.call<{ success: boolean }>(
      "submitOnboardingResponse", request, 'Failed to save onboarding response',
    );
  }

  getOnboardingStatus() {
    return this.call<{ completed: boolean; completedAt: number | null }>(
      "getOnboardingStatus", {}, 'Failed to fetch onboarding status',
    );
  }

  // ---- Alert coverage (admin) ----

  /** How many users can actually receive a down alert. Read-only, sends nothing. */
  getAlertCoverageReport() {
    return this.call<AlertCoverageReport>(
      "getAlertCoverageReport", {}, 'Failed to load alert coverage',
    );
  }

  /**
   * Email users who own a live check with no reachable alert channel.
   *
   * `dryRun` defaults to true here as well as on the server: this reaches hundreds
   * of real inboxes and is not retractable, so the send has to be typed out.
   */
  /**
   * Send the no-alert-channel notice to everyone still uncovered, ignoring the
   * nightly cap. The sweep sends the same email on a schedule; this is the button
   * for draining a backlog faster. One notice per user either way.
   */
  notifyUsersWithoutAlertChannel(options: { dryRun: boolean; limit?: number }) {
    return this.call<NoChannelNotifyResult>(
      "notifyUsersWithoutAlertChannel",
      {
        dryRun: options.dryRun !== false,
        limit: options.limit ?? 1000,
      },
      'Failed to run the alert-coverage notifier',
    );
  }

  /** Fire pending lifecycle events and refresh activation contact properties. */
  runLifecycleSweep(options: { dryRun: boolean }) {
    return this.call<LifecycleSweepResult>(
      "runLifecycleSweep",
      { dryRun: options.dryRun !== false },
      'Failed to run the lifecycle sweep',
    );
  }

  getOnboardingResponses(limit = 200) {
    return this.call<{
      rows: Array<{
        user_id: string;
        timestamp: number;
        sources: string[];
        use_cases: string[];
        team_size: string | null;
        plan_choice: string | null;
        email: string | null;
      }>;
      total: number;
    }>("getOnboardingResponses", { limit }, 'Failed to fetch onboarding responses');
  }

  deleteOnboardingResponses(rows: Array<{ user_id: string; timestamp: number }>) {
    return this.call<{ deleted: number; pending: number }>(
      "deleteOnboardingResponses", { rows }, 'Failed to delete onboarding responses',
    );
  }
}

// Export singleton instance
export const apiClient = new Exit1ApiClient();
