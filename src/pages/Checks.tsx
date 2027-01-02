import React, { useState, useCallback, useMemo, useEffect, Suspense } from 'react';
import { trackCheckCreated } from '@/lib/analytics';
import { lazyWithRetry as lazy } from '../utils/lazyWithRetry';
import { useAuth } from '@clerk/clerk-react';
import { useLocation, useNavigate } from 'react-router-dom';
import CheckForm from '../components/check/CheckForm';
import { defaultIntervalSeconds, fastestIntervalSeconds, slowedLine, slowerAfterRefusal } from '../lib/default-interval';
import { usePlanSettled } from '../hooks/usePlanSettled';
import CheckTable from '../components/check/CheckTable';
import { StatusScreen } from '../components/check/StatusScreen';
import LoadingSkeleton from '../components/layout/LoadingSkeleton';
import { useChecks } from '../hooks/useChecks';
import { useStableCallback } from '../hooks/useStableCallback';
import { useCheckStream } from '../hooks/useCheckStream';
import { WsConnectionIndicator, WsFallbackBanner } from '../components/WsConnectionStatus';
import { useWebsiteUrl } from '../hooks/useWebsiteUrl';
import { useMobile } from '../hooks/useMobile';
import { useSilentChecks } from '../hooks/useSilentChecks';
import { tellsSomeone } from '../../functions/src/check-coverage';
import { SilentChecksBanner } from '../components/check/SilentChecksBanner';
import { httpsCallable } from "@/lib/callable";
import { functions } from '../firebase';
import { Button, DowngradeBanner, ErrorModal, SearchInput, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger, UpgradeBanner } from '../components/ui';
import { PageHeader, PageContainer } from '../components/layout';
import { Plus, Globe, Upload, Download } from 'lucide-react';
import { useAuthReady } from '../AuthReadyProvider';
import { useAccount } from '@/AccountProvider';
import { parseFirebaseError } from '../utils/errorHandler';
import type { ParsedError } from '../utils/errorHandler';
import { toast } from 'sonner';
import type { ResponseValidation, Website } from '../types';
import { usePlan } from "@/hooks/usePlan";
import {
  TIER_DISPLAY_NAME,
  nextTierWithMore,
} from "@/lib/subscription";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useUserPreferences } from "../hooks/useUserPreferences";
import CheckFolderView from "../components/check/CheckFolderView";
import { getDefaultExpectedStatusCodes } from '../lib/check-defaults';
import { httpCheckSettings, isHttpCheckType } from '../lib/check-http-settings';
import { generateFriendlyName } from '../lib/check-utils';
import { describeRegionResult, planRegionMove } from '../lib/bulk-region';
import BulkImportModal from '../components/check/BulkImportModal';
import { ExportChecksModal, type ExportSubmitParams } from '../components/check/ExportChecksModal';
import { MaintenanceDialog } from '../components/check/MaintenanceDialog';
import { billingPlansHref } from '../lib/billing-links';
import { checkNowNotice } from '../lib/check-now-notice';
import { checksListView } from '../lib/checks-list-view';

const CheckMapView = lazy(() => import("../components/check/CheckMapView"));

const Checks: React.FC = () => {
  const { userId } = useAuth();
  const { accountId, canWrite } = useAccount();
  const authReady = useAuthReady();
  const { websiteUrl, isValidUrl, hasProcessed, clearWebsiteUrl } = useWebsiteUrl();
  const [formLoading, setFormLoading] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingCheck, setEditingCheck] = useState<Website | null>(null);
  const [duplicatingCheck, setDuplicatingCheck] = useState<Website | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const hasAutoCreatedRef = React.useRef(false);
  const [pendingCheck, setPendingCheck] = useState<{ name: string; url: string } | null>(null);
  const { nano, pro, tier, maxChecks, onReverseTrial } = usePlan();
  const planSettled = usePlanSettled();
  const minIntervalSeconds = fastestIntervalSeconds(tier, onReverseTrial);
  const [silentOnly, setSilentOnly] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const { preferences, loading: preferencesLoading, updateSorting } = useUserPreferences(userId);
  // Local state for immediate UI updates - Firestore is only for persistence
  // Initialize to null so we know when to sync from Firestore vs when user has made a choice
  const [checksSortBy, setChecksSortBy] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useLocalStorage<'none' | 'folder'>('checks-group-by-v1', 'none');
  const effectiveGroupBy = groupBy;
  const [checksView, setChecksView] = useLocalStorage<'table' | 'folders' | 'map'>('checks-view-v1', 'table');
  const isMobile = useMobile(640);
  // Folders/Map views are desktop-only; force back to table when viewport drops to mobile.
  useEffect(() => {
    if (isMobile && checksView !== 'table') {
      setChecksView('table');
    }
  }, [isMobile, checksView, setChecksView]);
  const effectiveChecksView = isMobile ? 'table' : checksView;
  const [errorModal, setErrorModal] = useState<{
    isOpen: boolean;
    error: ParsedError;
  }>({
    isOpen: false,
    error: { title: '', message: '' }
  });
  const [showBulkImport, setShowBulkImport] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [maintenanceDialog, setMaintenanceDialog] = useState<{
    open: boolean;
    checks: Website[];
  }>({ open: false, checks: [] });
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);

  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const state = location.state as { intent?: string } | null;
    // Lifecycle emails link to /checks?add=1. Open the same form, then drop
    // the parameter so a refresh does not reopen it.
    const params = new URLSearchParams(location.search);
    const addFromLink = params.get('add') === '1';
    if (state?.intent === 'create-check' || addFromLink) {
      setEditingCheck(null);
      setDuplicatingCheck(null);
      setShowForm(true);
      params.delete('add');
      const search = params.toString();
      navigate(
        { pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash },
        { replace: true, state: null },
      );
    }
  }, [location, navigate]);

  // Use enhanced hook with direct Firestore operations
  const {
    checks: firestoreChecks,
    loading: checksLoading,
    deleteCheck,
    bulkDeleteChecks,
    reorderAndCommit,
    toggleCheckStatus,
    toggleMaintenanceMode,
    scheduleMaintenanceWindow,
    cancelScheduledMaintenance,
    setRecurringMaintenance,
    deleteRecurringMaintenance,
    bulkToggleCheckStatus,
    updateCheck,
    bulkUpdateSettings,
    bulkMoveToFolder,
    restoreCheckFolders,
    manualCheck,
    debouncedSetCheckFolder,
    flushPendingFolderUpdates,
    renameFolder,
    deleteFolder,
    refresh,
    optimisticUpdates,
    folderUpdates,
    manualChecksInProgress
  } = useChecks(accountId, () => {});

  // Phase 5: WS is authoritative for live fields. `effectiveChecks` merges
  // Firestore config-fields with the WS overlay's live-fields per region.
  // When a region is in fallback (or no WS connection yet), that region's
  // checks pass through unmodified. `useChecks` operations (delete, toggle,
  // etc.) still target check IDs which are unchanged, so the mutation path
  // is unaffected.
  const {
    effectiveChecks: checks,
    staleCheckIds: wsStaleCheckIds,
    regions: wsRegions,
    aggregateState: wsAggregateState,
    fallbackRegion: wsFallbackRegion,
  } = useCheckStream(firestoreChecks);

  const hasFolders = React.useMemo(() => (
    checks.some((check) => (check.folder ?? '').trim().length > 0)
  ), [checks]);

  // Which of these can go down with no one told? Judged per check with the real
  // delivery gate, not "is there an address saved": most saved settings documents
  // are in 'Selected only' mode and deliver nothing for a check nobody ticked.
  const alerts = useSilentChecks(checks);
  const silentDownCount = useMemo(
    () => checks.filter((c) => alerts.warnIds.has(c.id) && c.status === 'offline' && !c.maintenanceMode).length,
    [checks, alerts.warnIds],
  );
  // The filter lets go by itself once there is nothing left to show.
  const showSilentOnly = silentOnly && alerts.ready && alerts.warnIds.size > 0;
  const turnOnEmailFor = (ids: Iterable<string>) => {
    const wanted = new Set(ids);
    return alerts.turnOnEmail(
      checks.filter((c) => wanted.has(c.id)).map((c) => ({
        id: c.id,
        folder: c.folder?.trim() || null,
        down: c.status === 'offline' && !c.maintenanceMode,
      })),
    );
  };

  // Per-user check cap, from usePlan() — mirrors TIER_LIMITS[tier].maxChecks
  // (Free 50, Indie 100, Nano 250, Pro 1000). Must not be a paid/free boolean:
  // that class of gate reported the wrong number to three of the four tiers.
  //
  // Pass the effective cap so the upsell can never name a tier that isn't
  // actually an increase over what this user already has.
  const nextCheckTier = nextTierWithMore(tier, 'maxChecks', maxChecks);
  const atCheckLimit = checks.length >= maxChecks;
  const isGrandfathered = checks.length > maxChecks;
  // `checks` is rebuilt on every status tick; the import preview only needs the addresses.
  const checkUrls = checks.map((c) => c.url).join('\n');
  const importPlan = useMemo(() => ({
    tier,
    maxChecks,
    minIntervalSeconds,
    inFreeWeek: onReverseTrial,
    existingUrls: checkUrls ? checkUrls.split('\n') : [],
  }), [tier, maxChecks, minIntervalSeconds, onReverseTrial, checkUrls]);
  const hasDowngradedChecks = React.useMemo(() =>
    checks.some((c) => c.disabledReason === 'plan_downgrade'),
  [checks]);
  // Every downgrade now prunes to the target cap rather than blanking the
  // account — handlePlanDowngrade stopped disabling all checks when Free moved
  // to 50. The Free branch differs only in also mentioning the interval reset.
  // `disabledReason` is cleared on re-enable, so this banner self-clears.
  const downgradeMessage = tier === 'free'
    ? `Your plan was downgraded to Free. Checks beyond your ${maxChecks} were disabled and intervals reset to 5 minutes — nothing was deleted.`
    : `Some checks were disabled when your plan changed. You can re-enable up to ${maxChecks} checks on ${TIER_DISPLAY_NAME[tier]}.`;

  // Wrapper for debounced folder updates that matches the expected signature
  // (the debounced version returns a cleanup function, but components expect void)
  const handleSetFolderDebounced = React.useCallback((id: string, folder: string | null) => {
    debouncedSetCheckFolder(id, folder);
  }, [debouncedSetCheckFolder]);

  // Maintenance mode: handle single check or bulk entry/exit
  const handleToggleMaintenance = useCallback((check: Website) => {
    if (check.maintenanceMode) {
      // Exit maintenance immediately (no dialog needed)
      if (!nano) {
        toast('Maintenance mode is a Nano feature', {
          description: 'Suppress alerts during planned downtime.',
          action: { label: 'Upgrade to Nano', onClick: () => navigate(billingPlansHref('nano')) },
        });
        return;
      }
      toggleMaintenanceMode(check.id, false)
        .then(() => toast.success('Maintenance mode disabled'))
        .catch((err: Error) => toast.error(err.message || 'Failed to exit maintenance'));
    } else {
      // Show dialog to pick duration
      if (!nano) {
        toast('Maintenance mode is a Nano feature', {
          description: 'Suppress alerts during planned downtime.',
          action: { label: 'Upgrade to Nano', onClick: () => navigate(billingPlansHref('nano')) },
        });
        return;
      }
      setMaintenanceDialog({ open: true, checks: [check] });
    }
  }, [nano, toggleMaintenanceMode, navigate]);

  const handleBulkToggleMaintenance = useCallback((selected: Website[], enabled: boolean) => {
    if (!nano) {
      toast('Maintenance mode is a Nano feature', {
        description: 'Suppress alerts during planned downtime.',
        action: { label: 'Upgrade to Nano', onClick: () => navigate(billingPlansHref('nano')) },
      });
      return;
    }
    if (enabled) {
      setMaintenanceDialog({ open: true, checks: selected });
    } else {
      // Exit maintenance for all selected
      Promise.all(
        selected
          .filter(c => c.maintenanceMode)
          .map(c => toggleMaintenanceMode(c.id, false))
      )
        .then(() => toast.success(`Exited maintenance for ${selected.filter(c => c.maintenanceMode).length} check(s)`))
        .catch((err: Error) => toast.error(err.message || 'Failed to exit maintenance'));
    }
  }, [nano, toggleMaintenanceMode, navigate]);

  const handleMaintenanceConfirm = useCallback(async (result: import('../components/check/MaintenanceDialog').MaintenanceDialogResult) => {
    setMaintenanceLoading(true);
    try {
      const checks = maintenanceDialog.checks;
      const count = checks.length;
      if (result.mode === 'now') {
        await Promise.all(checks.map(c => toggleMaintenanceMode(c.id, true, result.duration!, result.reason)));
        toast.success(`Maintenance mode enabled for ${count} check${count !== 1 ? 's' : ''}`);
      } else if (result.mode === 'scheduled') {
        await Promise.all(checks.map(c => scheduleMaintenanceWindow(c.id, result.startTime!, result.duration!, result.reason)));
        toast.success(`Maintenance scheduled for ${count} check${count !== 1 ? 's' : ''}`);
      } else if (result.mode === 'recurring') {
        await Promise.all(checks.map(c => setRecurringMaintenance(c.id, result.daysOfWeek!, result.startTimeMinutes!, result.durationMinutes!, result.timezone!, result.reason)));
        toast.success(`Recurring maintenance set for ${count} check${count !== 1 ? 's' : ''}`);
      }
      setMaintenanceDialog({ open: false, checks: [] });
    } catch (err) {
      toast.error((err as { message?: string }).message || 'Failed to configure maintenance');
    } finally {
      setMaintenanceLoading(false);
    }
  }, [maintenanceDialog.checks, toggleMaintenanceMode, scheduleMaintenanceWindow, setRecurringMaintenance]);

  const handleCancelScheduledMaintenance = useCallback(async (check: Website) => {
    try {
      await cancelScheduledMaintenance(check.id);
      toast.success('Scheduled maintenance cancelled');
    } catch (err) {
      toast.error((err as { message?: string }).message || 'Failed to cancel scheduled maintenance');
    }
  }, [cancelScheduledMaintenance]);

  const handleDeleteRecurringMaintenance = useCallback(async (check: Website) => {
    try {
      await deleteRecurringMaintenance(check.id);
      toast.success('Recurring maintenance deleted');
    } catch (err) {
      toast.error((err as { message?: string }).message || 'Failed to delete recurring maintenance');
    }
  }, [deleteRecurringMaintenance]);

  const handleEditRecurringMaintenance = useCallback((check: Website) => {
    setMaintenanceDialog({ open: true, checks: [check] });
  }, []);

  const handleDuplicate = useCallback((check: Website) => {
    setEditingCheck(null);
    setDuplicatingCheck(check);
    setShowForm(true);
  }, []);

  // Bulk folder move with a one-click Undo. Folders are derived from the
  // per-check folder strings, so a mis-aimed select-all + move erases the
  // whole folder tree — the undo restores every check's previous folder.
  const handleBulkMoveToFolder = useCallback(async (ids: string[], folder: string | null) => {
    const previousFolders = await bulkMoveToFolder(ids, folder);
    const count = ids.length;
    toast.success(`Moved ${count} check${count !== 1 ? 's' : ''} to ${folder ?? 'root'}`, {
      description: 'Folder updated successfully.',
      duration: 10000,
      action: {
        label: 'Undo',
        onClick: () => {
          restoreCheckFolders(previousFolders)
            .then(() => toast.success(`Restored previous folders for ${count} check${count !== 1 ? 's' : ''}`))
            .catch((err: unknown) => toast.error(err instanceof Error ? err.message : 'Failed to undo folder move'));
        },
      },
    });
  }, [bulkMoveToFolder, restoreCheckFolders]);

  const handleCheckNow = useCallback((id: string) => {
    manualCheck(id).then((result) => {
      const notice = checkNowNotice(result);
      if (notice) toast(notice.title, { description: notice.description });
    }).catch((error: unknown) => {
      toast.error('Check failed to run', {
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    });
  }, [manualCheck]);

  // The hook puts the rows back when the server refuses. Say why.
  const sayWhy = useCallback((title: string) => (error: unknown) => {
    toast.error(title, { description: error instanceof Error ? error.message : 'Please try again.' });
  }, []);
  const handleDelete = useCallback((id: string) => {
    deleteCheck(id).catch(sayWhy('Check not deleted'));
  }, [deleteCheck, sayWhy]);
  const handleBulkDelete = useCallback((ids: string[]) => {
    bulkDeleteChecks(ids).catch(sayWhy('Some checks were not deleted'));
  }, [bulkDeleteChecks, sayWhy]);
  const handleToggleStatus = useCallback((id: string, disabled: boolean) => {
    toggleCheckStatus(id, disabled).catch(sayWhy(disabled ? 'Check not disabled' : 'Check not enabled'));
  }, [toggleCheckStatus, sayWhy]);
  const handleBulkToggleStatus = useCallback((ids: string[], disabled: boolean) => {
    bulkToggleCheckStatus(ids, disabled).catch(sayWhy(disabled ? 'Some checks were not disabled' : 'Some checks were not enabled'));
  }, [bulkToggleCheckStatus, sayWhy]);

  const handleUseGet = useCallback((id: string) => {
    // On failure bulkUpdateSettings puts the old value back and says why.
    bulkUpdateSettings([id], { httpMethod: 'GET' }).then(
      () => toast.success('Changed to GET', { description: 'We will check it again right away.' }),
      () => {},
    );
  }, [bulkUpdateSettings]);

  const handleRefreshMetadata = useCallback(async (check: Website) => {
    const toastId = toast.loading(`Fetching geo data for ${check.name || check.url}…`);
    try {
      const { apiClient } = await import('../api/client');
      const result = await apiClient.refreshCheckMetadata(check.id);
      if (!result.success) {
        toast.error(result.error || 'Failed to refresh geo data', { id: toastId });
        return;
      }
      const data = result.data;
      if (data?.hasGeo) {
        const where = [data.city, data.country].filter(Boolean).join(', ');
        toast.success(where ? `Geo data updated: ${where}` : 'Geo data updated', { id: toastId });
      } else if (data?.ip) {
        toast.warning(`Resolved ${data.ip} but geo lookup returned no data`, { id: toastId });
      } else {
        toast.warning(data?.message || 'Could not resolve target', { id: toastId });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to refresh geo data', { id: toastId });
    }
  }, []);

  // Flush pending folder updates when component unmounts
  React.useEffect(() => {
    return () => {
      flushPendingFolderUpdates();
    };
  }, [flushPendingFolderUpdates]);

  // Default: group by folder if the user already has folders
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const existing = window.localStorage.getItem('checks-group-by-v1');
      if (existing === null) {
        if (hasFolders) {
          setGroupBy('folder');
        }
      }
    } catch {
      // ignore localStorage failures
    }
  }, [hasFolders, setGroupBy]);

  // Sync sort from Firestore when local state hasn't been set yet
  React.useEffect(() => {
    // Only sync from Firestore if local state is null (not yet initialized)
    // and preferences have loaded
    if (checksSortBy === null && !preferencesLoading) {
      const savedSort = preferences?.sorting?.checks || 'custom';
      setChecksSortBy(savedSort);
    }
  }, [checksSortBy, preferences?.sorting, preferences?.sorting?.checks, preferencesLoading]);

  // Effective sort value (use 'custom' as fallback while loading)
  const effectiveSortBy = checksSortBy ?? 'custom';

  // Handle sort change - update local state immediately, persist to Firestore in background
  const handleSortChange = useCallback((sortOption: string) => {
    setChecksSortBy(sortOption);
    // Persist to Firestore for cross-session/device sync
    updateSorting('checks', sortOption)
      .then(() => {})
      .catch((err) => {
        console.error('[Checks] Failed to persist sort preference:', err);
        toast.error('Failed to save sort preference');
      });
  }, [updateSorting]);

  // Filter checks based on search query
  const filteredChecks = useMemo(() => {
    const listed = showSilentOnly ? checks.filter((c) => alerts.warnIds.has(c.id)) : checks;
    if (!searchQuery.trim()) return listed;

    const query = searchQuery.toLowerCase();
    return listed.filter(check =>
      check.name.toLowerCase().includes(query) ||
      check.url.toLowerCase().includes(query) ||
      (check.type || 'website').toLowerCase().includes(query) ||
      (check.status || '').toLowerCase().includes(query)
    );
  }, [checks, searchQuery, showSilentOnly, alerts.warnIds]);

  const handleUpsert = async (data: {
    id?: string;
    name: string;
    url: string;
    type: 'website' | 'rest_endpoint' | 'llm' | 'tcp' | 'udp' | 'ping' | 'websocket' | 'redirect' | 'dns' | 'heartbeat' | 'domain';
    checkFrequency?: number;
    responseTimeLimit?: number | null;
    httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
    expectedStatusCodes?: number[];
    requestHeaders?: { [key: string]: string };
    requestBody?: string;
    responseValidation?: ResponseValidation;
    redirectValidation?: {
      expectedTarget: string;
      matchMode: 'contains' | 'exact';
    } | null;
    maxRedirects?: number | null;
    immediateRecheckEnabled?: boolean;
    downConfirmationAttempts?: number;
    peerConfirmDisabled?: boolean;
    cacheControlNoCache?: boolean;
    ignoreSslErrors?: boolean;
    checkRegionOverride?: 'us-central1' | 'europe-west1' | 'asia-southeast1' | 'vps-eu-1' | 'vps-us-1' | null;
    timezone?: string | null;
    dnsRecordTypes?: string[];
    severity?: 1 | 2 | 3 | 4 | 5 | null;
    public?: boolean;
    publicSlug?: string | null;
    emailAlerts?: boolean;
  }) => {
    if (!userId || !authReady) {
      console.error('Cannot add check: userId or authReady is missing');
      throw new Error('Authentication required');
    }

    setFormLoading(true);
    try {
      const immediateRecheckEnabled =
        data.immediateRecheckEnabled === undefined ? undefined : data.immediateRecheckEnabled === true;
      const checkData = {
        ...(data.id ? { id: data.id } : {}),
        url: data.url,
        name: data.name,
        type: data.type,
        checkFrequency: data.checkFrequency || 5, // Default 5 min (backend expects minutes) — best the free tier allows
        ...httpCheckSettings(data),
        ...(isHttpCheckType(data.type) && data.redirectValidation !== undefined ? { redirectValidation: data.redirectValidation } : {}),
        ...(immediateRecheckEnabled !== undefined ? { immediateRecheckEnabled } : {}),
        ...(data.downConfirmationAttempts !== undefined ? { downConfirmationAttempts: data.downConfirmationAttempts } : {}),
        ...(data.peerConfirmDisabled !== undefined ? { peerConfirmDisabled: data.peerConfirmDisabled } : {}),
        ...(data.responseTimeLimit !== undefined ? { responseTimeLimit: data.responseTimeLimit } : {}),
        ...(data.checkRegionOverride !== undefined ? { checkRegionOverride: data.checkRegionOverride } : {}),
        ...(data.timezone !== undefined ? { timezone: data.timezone } : {}),
        ...(data.dnsRecordTypes?.length ? { dnsRecordTypes: data.dnsRecordTypes } : {}),
        ...(data.severity !== undefined ? { severity: data.severity } : {}),
        ...(data.public !== undefined ? { public: data.public } : {}),
        ...(data.publicSlug !== undefined ? { publicSlug: data.publicSlug } : {}),
      };

      let newCheckId: string | null = null;
      let slowed = '';
      if (data.id) {
        await updateCheck({
          id: data.id,
          url: data.url,
          name: data.name,
          type: data.type,
          checkFrequency: data.checkFrequency || 5,
          ...httpCheckSettings(data),
          ...(isHttpCheckType(data.type) && data.redirectValidation !== undefined ? { redirectValidation: data.redirectValidation ?? undefined } : {}),
          ...(immediateRecheckEnabled !== undefined ? { immediateRecheckEnabled } : {}),
          ...(data.downConfirmationAttempts !== undefined ? { downConfirmationAttempts: data.downConfirmationAttempts } : {}),
          ...(data.peerConfirmDisabled !== undefined ? { peerConfirmDisabled: data.peerConfirmDisabled } : {}),
          ...(data.responseTimeLimit !== undefined ? { responseTimeLimit: data.responseTimeLimit } : {}),
          ...(data.checkRegionOverride !== undefined ? { checkRegionOverride: data.checkRegionOverride } : {}),
          ...(data.timezone !== undefined ? { timezone: data.timezone } : {}),
          ...(data.dnsRecordTypes?.length ? { dnsRecordTypes: data.dnsRecordTypes } : {}),
          ...(data.severity !== undefined ? { severity: data.severity } : {}),
          ...(data.public !== undefined ? { public: data.public } : {}),
          ...(data.publicSlug !== undefined ? { publicSlug: data.publicSlug } : {}),
        });
      } else {
        const fn = httpsCallable<unknown, { id: string }>(functions, "addCheck");
        try {
          newCheckId = (await fn(checkData)).data.id;
        } catch (error) {
          const slower = slowerAfterRefusal((error as Error | null)?.message, checkData.checkFrequency);
          if (slower === null) throw error;
          newCheckId = (await fn({ ...checkData, checkFrequency: slower })).data.id;
          slowed = slowedLine(true, onReverseTrial);
        }
        trackCheckCreated({ surface: 'checks', check_type: data.type ?? 'website' });
      }

      // Show success toast
      const newCheck = newCheckId ? { id: newCheckId, folder: null } : null;
      const noOneTold = newCheck !== null && data.type !== 'domain' && !data.emailAlerts
        && alerts.ready && !tellsSomeone(alerts.newCheck);
      toast.success(`Check ${data.id ? 'updated' : 'added'} successfully!`, {
        description: [
          data.id
            ? `${data.name} settings saved.`
            : noOneTold
              ? `${data.name} is now being monitored, but no one is told if it goes down.`
              : `${data.name} is now being monitored.`,
          slowed,
        ].filter(Boolean).join(' '),
        duration: noOneTold || slowed ? 10000 : 4000,
        ...(noOneTold && alerts.canTurnOn
          ? { action: { label: 'Turn on email', onClick: () => { void alerts.turnOnEmail([newCheck]); } } }
          : {}),
      });
      // The check exists either way: a failure here shows its own message.
      if (newCheck && data.emailAlerts) await alerts.turnOnEmail([newCheck]);

      // Refresh (realtime subscription will also update UI)
      refresh();
    } catch (error) {
      console.error('Error saving check:', error);
      const parsedError = parseFirebaseError(error);
      setErrorModal({
        isOpen: true,
        error: parsedError
      });
      throw error;
    } finally {
      setFormLoading(false);
    }
  };

  const closeErrorModal = () => {
    setErrorModal({
      isOpen: false,
      error: { title: '', message: '' }
    });
  };

  // Same identity on every render, always the latest handleUpsert: the effect
  // below can list it without running again on each render.
  const upsertLatest = useStableCallback(handleUpsert);

  // Auto-create check if website URL is provided from marketing site
  React.useEffect(() => {
    // Before the plan is known the check would start at Free's speed.
    if (websiteUrl && isValidUrl && hasProcessed && authReady && planSettled && !hasAutoCreatedRef.current) {
      const currentWebsiteUrl = websiteUrl; // Store the URL before clearing
      hasAutoCreatedRef.current = true;

      // Auto-create the check
      const friendlyName = generateFriendlyName(currentWebsiteUrl);
      const fullUrl = currentWebsiteUrl.startsWith('http') ? currentWebsiteUrl : `https://${currentWebsiteUrl}`;
      const checkData = {
        name: friendlyName,
        url: fullUrl,
        type: 'website' as const,
        checkFrequency: defaultIntervalSeconds(tier) / 60,
        httpMethod: 'GET' as const,
        expectedStatusCodes: getDefaultExpectedStatusCodes('website'),
        requestHeaders: {},
        requestBody: '',
        responseValidation: {}
      };

      // Show pending row while check is being created
      setPendingCheck({ name: friendlyName, url: fullUrl });

      // Call handleAdd directly
      upsertLatest(checkData)
        ?.then(() => setPendingCheck(null))
        .catch(() => setPendingCheck(null));

      // Clear the website URL
      clearWebsiteUrl();

      // Note: handleAdd will show its own success toast, so we don't need this one
    }
  }, [websiteUrl, isValidUrl, hasProcessed, authReady, planSettled, clearWebsiteUrl, upsertLatest, tier]);

  // Pro+ CSV export. The modal collects columns / date-range / include-history,
  // then we call the backend and either download a single CSV (checks only) or
  // bundle checks + history into a zip on the client. See
  // `functions/src/csv-export.ts` for the round-trip contract with BulkImport.
  const downloadBlob = useCallback((blob: Blob, filename: string) => {
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(objectUrl);
  }, []);

  const handleExportSubmit = useCallback(async (params: ExportSubmitParams) => {
    if (!pro) return;
    setIsExporting(true);
    try {
      const { apiClient } = await import('../api/client');
      const result = await apiClient.exportChecksCsv(params);
      if (!result.success || !result.data) {
        toast.error(result.error || 'Failed to export checks');
        return;
      }
      const {
        checksCsv,
        checksFilename,
        checksRowCount,
        historyCsv,
        historyFilename,
        historyRowCount,
        historyTruncated,
      } = result.data;

      if (historyCsv && historyFilename) {
        // Bundle both into a zip so the user gets a single download.
        const { default: JSZip } = await import('jszip');
        const zip = new JSZip();
        zip.file(checksFilename, checksCsv);
        zip.file(historyFilename, historyCsv);
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        const zipName = checksFilename.replace(/\.csv$/, '') + '-with-history.zip';
        downloadBlob(zipBlob, zipName);
        const msg = historyTruncated
          ? `Exported ${checksRowCount} check${checksRowCount !== 1 ? 's' : ''} + ${historyRowCount?.toLocaleString() ?? 0} runs (truncated — window exceeded 500k rows)`
          : `Exported ${checksRowCount} check${checksRowCount !== 1 ? 's' : ''} + ${historyRowCount?.toLocaleString() ?? 0} run${historyRowCount === 1 ? '' : 's'}`;
        if (historyTruncated) toast.warning(msg);
        else toast.success(msg);
      } else {
        downloadBlob(new Blob([checksCsv], { type: 'text/csv;charset=utf-8' }), checksFilename);
        toast.success(`Exported ${checksRowCount} check${checksRowCount !== 1 ? 's' : ''}`);
      }
      setShowExport(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to export checks');
    } finally {
      setIsExporting(false);
    }
  }, [pro, downloadBlob]);

  if (!authReady) {
    return <LoadingSkeleton />;
  }

  return (
    <PageContainer>
      <PageHeader
        title="Checks"
        description="Monitor your websites and API endpoints"
        icon={Globe}
        actions={
          <div className="flex items-center gap-2">
            <WsConnectionIndicator
              aggregateState={wsAggregateState}
              regions={wsRegions}
            />
            <div className="hidden sm:block h-5 w-px bg-border mx-1" aria-hidden />
            <Button
              variant="outline"
              onClick={() => setShowBulkImport(true)}
              aria-label="Bulk Import"
              className="gap-2 cursor-pointer"
              title={!canWrite ? "Viewers can't make changes" : atCheckLimit ? "Upgrade to Nano to add more checks" : "Import multiple checks at once"}
              disabled={!canWrite || atCheckLimit}
            >
              <Upload className="w-4 h-4" />
              <span className="hidden sm:inline">Bulk Import</span>
            </Button>
            <Button
              variant="outline"
              onClick={() => setShowExport(true)}
              className="gap-2 cursor-pointer hidden sm:inline-flex"
              title={pro ? "Export checks to CSV" : "Available on Pro"}
              disabled={!pro || isExporting || checks.length === 0}
            >
              <Download className="w-4 h-4" />
              <span className="hidden sm:inline">{isExporting ? 'Exporting…' : 'Export'}</span>
            </Button>
            <Button
              onClick={() => {
                setEditingCheck(null);
                setDuplicatingCheck(null);
                setShowForm(true);
              }}
              className="gap-2 cursor-pointer"
              title={!canWrite ? "Viewers can't make changes" : atCheckLimit ? "Upgrade to Nano to add more checks" : undefined}
              disabled={!canWrite || atCheckLimit}
            >
              <Plus className="w-4 h-4" />
              <span className="hidden sm:inline">Add Check</span>
            </Button>
          </div>
        }
      />

      <WsFallbackBanner fallbackRegion={wsFallbackRegion} />

      {checks.length > 0 && (
        <div className="px-2 sm:px-4 md:px-6 pt-4 pb-2">
          <StatusScreen checks={checks} wsState={wsAggregateState} />
        </div>
      )}

      <SearchInput
        value={searchQuery}
        onChange={setSearchQuery}
        placeholder="Search checks..."
      />

      {/*
        Above the plan banners on purpose. "No one is told if these go down" is a
        more urgent fact than "you have reached your check limit".
      */}
      {alerts.ready && alerts.warnIds.size > 0 && (
        <div className="px-2 sm:px-4 md:px-6 pt-3">
          <SilentChecksBanner
            silentCount={alerts.warnIds.size}
            watchedCount={alerts.watchedCount}
            downCount={silentDownCount}
            emailTo={alerts.emailTo}
            bouncedTo={alerts.bouncedTo}
            onTurnOn={alerts.canTurnOn ? () => { void turnOnEmailFor(alerts.warnIds); } : undefined}
            turningOn={alerts.turningOn}
            onLeaveOff={() => alerts.leaveOff([...alerts.warnIds])}
            filtered={showSilentOnly}
            onToggleFilter={alerts.warnIds.size < checks.length ? () => setSilentOnly(!showSilentOnly) : undefined}
          />
        </div>
      )}

      {hasDowngradedChecks && (
        <div className="px-2 sm:px-4 md:px-6 pt-3">
          <DowngradeBanner message={downgradeMessage} />
        </div>
      )}

      {atCheckLimit && !hasDowngradedChecks && (
        <div className="px-2 sm:px-4 md:px-6 pt-3">
          <UpgradeBanner message={isGrandfathered
            ? `Your ${TIER_DISPLAY_NAME[tier]} plan now includes ${maxChecks} checks. Your existing ${checks.length} checks will keep running${nextCheckTier ? `, but upgrade to ${nextCheckTier.name} to add more` : ''}.`
            : `You've reached the ${TIER_DISPLAY_NAME[tier]} plan limit of ${maxChecks} checks.${nextCheckTier ? ` Upgrade to ${nextCheckTier.name} to monitor up to ${nextCheckTier.max}.` : ''}`
          } targetTier={nextCheckTier?.tier} />
        </div>
      )}

      <Tabs
        value={effectiveChecksView}
        onValueChange={(v) => setChecksView(v as 'table' | 'folders' | 'map')}
        className="flex flex-1 flex-col min-h-0"
      >
        {/* View switcher — Folders/Map are desktop-only */}
        {!isMobile && (
          <div className="px-2 sm:px-4 md:px-6 pt-3">
            {/* Bracketed key selector: an LED over each key, the lit one is the view in use. */}
            <div className="inline-flex w-fit self-start flex-col">
              <div className="flex items-center gap-2 text-muted-foreground" aria-hidden>
                <span className="h-[6px] flex-1 border-l border-t border-border" />
                <span className="panel-label leading-none">View</span>
                <span className="h-[6px] flex-1 border-r border-t border-border" />
              </div>
              <TabsList
                aria-label="Checks view"
                className="h-auto w-fit gap-2 overflow-visible rounded-none bg-transparent p-0 pt-1 backdrop-blur-none supports-[backdrop-filter]:bg-transparent [&>[data-slot=tabs-indicator]]:hidden"
              >
                {([['table', 'Table'], ['folders', 'Folders'], ['map', 'Map']] as const).map(([value, label]) => (
                  <div key={value} className="flex flex-col items-center gap-1.5">
                    <span className={`led ${effectiveChecksView === value ? 'led-on' : ''}`} aria-hidden />
                    <TabsTrigger
                      value={value}
                      className="key panel-label h-8 min-w-[5.5rem] flex-none rounded-md border-white/[0.06] bg-card px-3 text-muted-foreground touch-manipulation hover:text-foreground data-[state=active]:bg-black/40 data-[state=active]:text-foreground dark:data-[state=active]:bg-black/40 dark:data-[state=active]:border-white/[0.06]"
                    >
                      {label}
                    </TabsTrigger>
                  </div>
                ))}
              </TabsList>
            </div>
          </div>
        )}

        {/* Checks content */}
        <div className="flex-1 px-2 pt-4 pb-2 sm:p-4 md:p-6 min-h-0 max-w-full overflow-x-hidden">
          <div className="max-w-full overflow-x-hidden">
            {/* Until the first snapshot an empty list means "not known yet": no view may show its empty state. */}
            {checksListView({ loading: checksLoading, count: firestoreChecks.length }) === 'loading' ? (
              <div className="space-y-3" role="status" aria-label="Loading checks">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
                <span className="sr-only">Loading checks...</span>
              </div>
            ) : (
            <>
            <TabsContent value="table" className="h-full">
              <CheckTable
                checks={filteredChecks}
                staleCheckIds={wsStaleCheckIds}
                silentIds={alerts.ready ? alerts.silentIds : undefined}
                warnIds={alerts.ready ? alerts.warnIds : undefined}
                onTurnOnEmail={alerts.canTurnOn ? (id) => { void turnOnEmailFor([id]); } : undefined}
                onUseGet={canWrite ? handleUseGet : undefined}
                bulkEmailTo={alerts.canTurnOn && !alerts.bouncedTo ? alerts.emailTo : undefined}
                onDelete={handleDelete}
                onBulkDelete={handleBulkDelete}
                onReorderAndCommit={reorderAndCommit}
                onToggleStatus={handleToggleStatus}
                onToggleMaintenance={handleToggleMaintenance}
                onBulkToggleMaintenance={handleBulkToggleMaintenance}
                onCancelScheduledMaintenance={handleCancelScheduledMaintenance}
                onEditRecurringMaintenance={handleEditRecurringMaintenance}
                onDeleteRecurringMaintenance={handleDeleteRecurringMaintenance}
                onBulkToggleStatus={handleBulkToggleStatus}
                allChecks={firestoreChecks}
                onBulkUpdateSettings={async (ids, { emailAlerts, ...settings }, onProgress) => {
                  if (emailAlerts) {
                    // It shows its own message. Throwing keeps the dialog open.
                    if (!(await turnOnEmailFor(ids))) throw new Error('Email alerts were not turned on');
                    if (Object.keys(settings).length === 0) return;
                  }
                  // Planned before the update: afterwards every check is in place.
                  const region = settings.checkRegionOverride;
                  const regionResult = region === 'vps-eu-1' || region === 'vps-us-1'
                    ? describeRegionResult(planRegionMove(firestoreChecks.filter(c => ids.includes(c.id)), region), region)
                    : null;
                  await bulkUpdateSettings(ids, settings, onProgress);
                  if (regionResult && Object.keys(settings).length === 1) {
                    toast.success('Region changed', { description: regionResult });
                    return;
                  }
                  const count = ids.length;
                  toast.success(`Updated ${count} check${count !== 1 ? 's' : ''}`, {
                    description: regionResult ?? 'Settings applied successfully.',
                  });
                }}
                onBulkMoveToFolder={handleBulkMoveToFolder}
                onCheckNow={handleCheckNow}
                onRefreshMetadata={handleRefreshMetadata}
                onEdit={(check) => {
                  setEditingCheck(check);
                  setDuplicatingCheck(null);
                  setShowForm(true);
                }}
                onDuplicate={handleDuplicate}
                isNano={nano}
                minIntervalSeconds={minIntervalSeconds}
                groupBy={effectiveGroupBy}
                onGroupByChange={(next) => setGroupBy(next)}
                onSetFolder={handleSetFolderDebounced}
                searchQuery={searchQuery}
                onAddFirstCheck={() => {
                  setEditingCheck(null);
                  setDuplicatingCheck(null);
                  setShowForm(true);
                }}
                optimisticUpdates={optimisticUpdates}
                folderUpdates={folderUpdates}
                manualChecksInProgress={manualChecksInProgress}
                sortBy={effectiveSortBy}
                onSortChange={handleSortChange}
                pendingCheck={pendingCheck}
              />
            </TabsContent>

            {!isMobile && (
              <TabsContent value="folders" className="h-auto">
                <CheckFolderView
                  checks={filteredChecks}
                  onSetFolder={handleSetFolderDebounced}
                  onRenameFolder={renameFolder}
                  onDeleteFolder={deleteFolder}
                  onBulkMoveToFolder={handleBulkMoveToFolder}
                />
              </TabsContent>
            )}

            {!isMobile && (
              <TabsContent value="map" className="h-full">
                <Suspense fallback={<LoadingSkeleton />}>
                  <CheckMapView checks={filteredChecks} onOpenCheck={(id) => navigate(`/checks/${id}`)} />
                </Suspense>
              </TabsContent>
            )}
            </>
            )}
          </div>
        </div>
      </Tabs>

      {/* Add Check Form Slide-out */}
      <CheckForm
        mode={editingCheck ? 'edit' : 'create'}
        initialCheck={editingCheck}
        duplicateFrom={duplicatingCheck}
        onSubmit={handleUpsert}
        loading={formLoading}
        isOpen={showForm}
        onClose={() => {
          setShowForm(false);
          setEditingCheck(null);
          setDuplicatingCheck(null);
        }}
        prefillWebsiteUrl={websiteUrl}
        newCheckAlerts={alerts.ready ? { channels: alerts.newCheck, emailTo: alerts.emailTo, bouncedTo: alerts.bouncedTo, canTurnOn: alerts.canTurnOn } : undefined}
      />

      {/* Error Modal */}
      <ErrorModal
        isOpen={errorModal.isOpen}
        onClose={closeErrorModal}
        title={errorModal.error.title}
        message={errorModal.error.message}
      />

      {/* Bulk Import Modal */}
      <BulkImportModal
        open={showBulkImport}
        onOpenChange={setShowBulkImport}
        onSuccess={refresh}
        plan={importPlan}
        alerts={alerts.ready ? {
          channels: alerts.newCheck,
          emailTo: alerts.emailTo,
          bouncedTo: alerts.bouncedTo,
          canTurnOn: alerts.canTurnOn,
          turningOn: alerts.turningOn,
          turnOnEmail: alerts.turnOnEmail,
        } : undefined}
      />

      {/* Export Checks Modal */}
      <ExportChecksModal
        open={showExport}
        onOpenChange={(open) => {
          if (!isExporting) setShowExport(open);
        }}
        onSubmit={handleExportSubmit}
        checkCount={checks.length}
        isSubmitting={isExporting}
      />

      {/* Maintenance Mode Dialog */}
      <MaintenanceDialog
        open={maintenanceDialog.open}
        onOpenChange={(open) => {
          if (!open) setMaintenanceDialog({ open: false, checks: [] });
        }}
        onConfirm={handleMaintenanceConfirm}
        checkName={maintenanceDialog.checks.length === 1 ? (maintenanceDialog.checks[0].name || maintenanceDialog.checks[0].url) : undefined}
        loading={maintenanceLoading}
        existingRecurring={maintenanceDialog.checks.length === 1 ? maintenanceDialog.checks[0].maintenanceRecurring : undefined}
        defaultTab={maintenanceDialog.checks.length === 1 && maintenanceDialog.checks[0].maintenanceRecurring ? 'recurring' : undefined}
      />
    </PageContainer>
  );
};

export default Checks;
