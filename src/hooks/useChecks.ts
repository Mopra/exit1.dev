import { useEffect, useState, useRef, useCallback } from 'react';
import { toast } from 'sonner';
import { db } from '../firebase';
import {
  updateDoc,
  doc,
  writeBatch,
  collection,
  onSnapshot,
  getDocs,
  query,
  where,
  orderBy
} from 'firebase/firestore';
import type { Website } from '../types';
import { auth } from '../firebase'; // Added import for auth
import { onAuthStateChanged } from 'firebase/auth';
import { apiClient } from '../api/client';
import { checksCache, cacheKeys } from '../utils/cache';
import type { UpdateWebsiteRequest } from '../api/types';
import { responseError } from '../lib/callable-error';
import { putBackFailed, undoChange } from '../lib/optimistic-rollback';
import { changedSettingsFor, listNames } from '../lib/bulk-region';
import { normalizeFolder, folderHasPrefix, replaceFolderPrefix, getFolderPathError } from '../lib/folder-utils';

/** What a catch block here reads off a thrown value before re-throwing it. */
type ThrownError = { code?: string; message?: string };

// Development flag for debug logging
const DEBUG_MODE = import.meta.env.DEV && import.meta.env.VITE_DEBUG_CHECKS === 'true';

// Sparse orderIndex constants - reduces Firestore writes by ~98%
// Instead of sequential indices (0,1,2,3...), use large gaps (1000,2000,3000...)
// This allows inserting between items without reindexing all items
const ORDER_INDEX_GAP = 1000;

// Most checks the bulkDeleteChecks callable takes in one call.
const BULK_DELETE_MAX = 1000;
// The same for bulkEnableChecks.
const BULK_ENABLE_MAX = 1000;

// Debounce delay for folder updates (ms)
const FOLDER_DEBOUNCE_DELAY = 300;

/** Why the first failed call of a batch failed, in the server's words when it gave any. */
function firstFailureReason(results: PromiseSettledResult<{ success: boolean; error?: string }>[]): string | undefined {
  for (const r of results) {
    if (r.status === 'rejected') return (r.reason as Error | undefined)?.message;
    if (!r.value.success) return r.value.error;
  }
  return undefined;
}

export interface UseChecksOptions {
  /** If false, fetches checks once instead of subscribing to real-time updates. Default: true */
  realtime?: boolean;
  /** Callback for status changes (only works with realtime: true) */
  onStatusChange?: (name: string, previousStatus: string, newStatus: string) => void;
}

export function useChecks(
  userId: string | null, 
  log: (msg: string) => void,
  optionsOrOnStatusChange?: UseChecksOptions | ((name: string, previousStatus: string, newStatus: string) => void)
) {
  // Support both old signature (onStatusChange callback) and new signature (options object)
  const options: UseChecksOptions = typeof optionsOrOnStatusChange === 'function'
    ? { onStatusChange: optionsOrOnStatusChange, realtime: true }
    : { realtime: true, ...optionsOrOnStatusChange };
  
  const { realtime = true, onStatusChange } = options;

  // Stable refs so callbacks never destabilize useCallback/useEffect deps
  const logRef = useRef(log);
  useEffect(() => { logRef.current = log; });
  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => { onStatusChangeRef.current = onStatusChange; });

  const [checks, setChecks] = useState<Website[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the one-time fetch failed (realtime: false). Without it a failed read looks like "no checks".
  const [error, setError] = useState<string | null>(null);
  const [firebaseUid, setFirebaseUid] = useState<string | null>(null);
  const [isVisible, setIsVisible] = useState<boolean>(() => {
    if (typeof document === 'undefined') return true;
    return document.visibilityState === 'visible';
  });
  const previousStatuses = useRef<Record<string, string>>({});
  const hasLoadedOnceRef = useRef(false);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const optimisticUpdatesRef = useRef<Set<string>>(new Set()); // Track optimistic updates
  const manualChecksInProgressRef = useRef<Set<string>>(new Set()); // Track manual checks in progress
  const folderUpdatesRef = useRef<Set<string>>(new Set()); // Track folder-only updates (don't pulse rows)
  const isDraggingRef = useRef(false); // Guard: prevent onSnapshot from overwriting mid-drag state
  const pendingSnapshotRef = useRef<Website[] | null>(null); // Buffer Firestore data received during drag
  const pendingDeletesRef = useRef<Set<string>>(new Set()); // Track IDs being deleted so onSnapshot won't re-add them
  const pendingAddsRef = useRef<Set<string>>(new Set()); // Track temp IDs being added so onSnapshot won't discard them
  
  // Debounced folder updates - batches rapid folder changes into single write
  const pendingFolderUpdatesRef = useRef<Map<string, string | null>>(new Map());
  const folderDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Wait for Firebase auth to be ready (similar to useUserNotifications pattern)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setFirebaseUid(user?.uid || null);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibility = () => {
      setIsVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // Fetch checks once (non-realtime mode). False when it failed, and the checks stay as they were.
  const fetchChecksOnce = useCallback(async (): Promise<boolean> => {
    // Query by the account id the caller passed (the owner's uid while a
    // teammate is inside a team account), once Firebase auth is ready.
    const uid = firebaseUid ? userId : null;
    if (!uid) {
      setChecks([]);
      setLoading(false);
      return false;
    }

    try {
      const q = query(
        collection(db, 'checks'),
        where('userId', '==', uid),
        orderBy('orderIndex', 'asc')
      );

      const snapshot = await getDocs(q);
      const docs = snapshot.docs.map((d) => {
        const data = d.data() as Website;
        return { ...data, id: d.id };
      });

      hasLoadedOnceRef.current = true;
      setChecks(docs);
      setError(null);
      setLoading(false);
      return true;
    } catch (error) {
      console.error('[useChecks] Failed to fetch checks:', error);
      logRef.current('Failed to fetch checks: ' + (error as Error).message);
      setError((error as Error).message || 'Failed to fetch checks');
      setLoading(false);
      return false;
    }
  }, [firebaseUid, userId]);

  // Real-time subscription to checks using Firestore onSnapshot
  const subscribeToChecks = useCallback(() => {
    // Wait for Firebase auth before subscribing, then query by the account id
    // the caller passed (the owner's uid while inside a team account).
    const uid = firebaseUid ? userId : null;
    if (!uid) {
      setChecks([]);
      setLoading(false);
      return;
    }

    try {
      const q = query(
        collection(db, 'checks'),
        where('userId', '==', uid),
        orderBy('orderIndex', 'asc')
      );

      unsubscribeRef.current = onSnapshot(
        q,
        (snapshot) => {
          const docs = snapshot.docs.map((d) => {
            const data = d.data() as Website;
            return { ...data, id: d.id };
          });

          // Track status changes for notifications
          docs.forEach((check) => {
            const previousStatus = previousStatuses.current[check.id];
            const currentStatus = check.status || 'unknown';

            if (previousStatus && previousStatus !== currentStatus) {
              if (DEBUG_MODE) {
                logRef.current(`Status change: ${check.name} went from ${previousStatus} to ${currentStatus}`);
              }
              onStatusChangeRef.current?.(check.name, previousStatus, currentStatus);
            }
            previousStatuses.current[check.id] = currentStatus;
          });

          hasLoadedOnceRef.current = true;

          // Filter out checks that are being optimistically deleted so
          // onSnapshot doesn't re-add them before the server confirms.
          const merged: Website[] = pendingDeletesRef.current.size > 0
            ? docs.filter(d => !pendingDeletesRef.current.has(d.id))
            : docs;

          // During an active drag, buffer Firestore data instead of overwriting
          // the user's local reordered state. The buffered data will be applied
          // after commit/rollback.
          if (isDraggingRef.current) {
            pendingSnapshotRef.current = merged;
          } else if (pendingAddsRef.current.size > 0) {
            // Preserve optimistic adds (temp IDs) that aren't in the snapshot yet.
            setChecks(prev => {
              const optimisticAdds = prev.filter(c => pendingAddsRef.current.has(c.id));
              return [...merged, ...optimisticAdds];
            });
          } else {
            setChecks(merged);
          }
          setLoading(false);
        },
        (error) => {
          console.error('[useChecks] onSnapshot error:', error);
          logRef.current('Realtime subscription error: ' + (error as Error).message);
          setLoading(false);
        }
      );
    } catch (error) {
      console.error('[useChecks] Failed to subscribe to checks:', error);
      logRef.current('Failed to subscribe to checks: ' + (error as Error).message);
      setLoading(false);
    }
  }, [firebaseUid, userId]);

  useEffect(() => {
    if (!userId) {
      // If no Clerk userId, clear checks and stop loading
      setChecks([]);
      setLoading(false);
      hasLoadedOnceRef.current = false;
      return;
    }

    // Only log debug info in development mode
    if (DEBUG_MODE) {
      console.log('[useChecks] User ID:', userId);
      console.log('[useChecks] Firebase auth current user:', auth.currentUser?.uid);
      console.log('[useChecks] Firebase auth state:', auth.currentUser ? 'authenticated' : 'not authenticated');

      if (auth.currentUser && auth.currentUser.uid !== userId) {
        console.warn('[useChecks] User ID mismatch! Clerk:', userId, 'Firebase:', auth.currentUser.uid);
        logRef.current('Warning: User ID mismatch detected. This may cause permission issues.');
      }
    }

    // Only subscribe when Firebase auth is ready
    if (!firebaseUid) {
      if (!hasLoadedOnceRef.current) {
        setLoading(true);
      }
      return;
    }

    // Non-realtime mode: fetch once and don't subscribe
    if (!realtime) {
      if (!hasLoadedOnceRef.current) {
        setLoading(true);
        fetchChecksOnce();
      }
      return;
    }

    // Realtime mode: subscribe to changes
    if (!isVisible) {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
      // A hidden tab has no listener, which is not the same as "no checks":
      // loading only ends on a snapshot, an error or the signed-out case.
      if (!hasLoadedOnceRef.current) {
        setLoading(true);
      }
      return;
    }

    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    subscribeToChecks();

    // Cleanup subscription
    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  }, [userId, firebaseUid, isVisible, realtime, subscribeToChecks, fetchChecksOnce]);

  // Invalidate cache when checks are modified
  const invalidateCache = useCallback(() => {
    if (userId) {
      checksCache.delete(cacheKeys.checks(userId));
    }
  }, [userId]);



  // Checks are created only through the addCheck callable (URL validation,
  // tier caps and rate limits live there). The rules refuse client creates.

  const updateCheck = useCallback(async (request: UpdateWebsiteRequest) => {
    if (!userId) throw new Error('Authentication required');

    const {
      id,
      name,
      url,
      checkFrequency,
      responseTimeLimit,
      immediateRecheckEnabled,
      downConfirmationAttempts,
      type,
      httpMethod,
      expectedStatusCodes,
      requestHeaders,
      requestBody,
      responseValidation,
      redirectValidation,
      maxRedirects,
      cacheControlNoCache,
      ignoreSslErrors,
      timezone,
      checkRegionOverride,
      dnsRecordTypes,
      severity,
      public: isPublic,
      publicSlug,
    } = request;

    // Check if check exists and belongs to user
    const check = checks.find(w => w.id === id);
    if (!check) {
      throw new Error("Check not found");
    }
    
    const targetType = type ?? (check.type === 'rest_endpoint' ? 'rest_endpoint' : check.type === 'llm' ? 'llm' : check.type === 'tcp' ? 'tcp' : check.type === 'udp' ? 'udp' : check.type === 'ping' ? 'ping' : check.type === 'websocket' ? 'websocket' : check.type === 'redirect' ? 'redirect' : check.type === 'dns' ? 'dns' : check.type === 'heartbeat' ? 'heartbeat' : 'website');

    // Allow duplicate URLs so users can monitor variants (http/https, www, paths, subdomains).

    // Validate data before sending to Firestore
    const isSocketType = targetType === 'tcp' || targetType === 'udp';
    const isPingType = targetType === 'ping';
    const isWebSocketType = targetType === 'websocket';
    const isDnsType = targetType === 'dns';
    const isHeartbeatType = targetType === 'heartbeat';
    if (!isHeartbeatType) {
      const urlPattern = isDnsType ? /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/ : isPingType ? /^ping:\/\/.+/ : isSocketType ? /^(tcp|udp):\/\/.+:\d+/ : isWebSocketType ? /^wss?:\/\/.+/ : /^https?:\/\/.+/;
      if (!url.trim().match(urlPattern)) {
        throw new Error(isDnsType ? "Invalid domain format. Use a bare domain like example.com" : isPingType ? "Invalid target format. Must be ping://hostname" : isSocketType ? "Invalid target format. Must be tcp://host:port or udp://host:port" : isWebSocketType ? "Invalid WebSocket URL. Must start with ws:// or wss://" : "Invalid URL format. Must start with http:// or https://");
      }
    }
    
    const trimmedName = (name || url).trim();
    if (trimmedName.length < 2 || trimmedName.length > 200) {
      throw new Error("Name must be between 2 and 200 characters");
    }
    
    
    // Optimistically update local state
    const change = (c: Website): Website => ({
      ...c,
      name: trimmedName,
      // The form has no url for a heartbeat: its url is the ping token.
      url: targetType === 'heartbeat' ? c.url : url.trim(),
      checkFrequency: checkFrequency ?? c.checkFrequency ?? 60,
      responseTimeLimit: responseTimeLimit === null ? undefined : (responseTimeLimit !== undefined ? responseTimeLimit : c.responseTimeLimit),
      immediateRecheckEnabled: immediateRecheckEnabled !== undefined ? immediateRecheckEnabled : c.immediateRecheckEnabled,
      downConfirmationAttempts: downConfirmationAttempts !== undefined ? downConfirmationAttempts : c.downConfirmationAttempts,
      type: targetType,
      httpMethod: httpMethod !== undefined ? httpMethod : c.httpMethod,
      expectedStatusCodes: expectedStatusCodes !== undefined ? expectedStatusCodes : c.expectedStatusCodes,
      requestHeaders: requestHeaders !== undefined ? requestHeaders : c.requestHeaders,
      requestBody: requestBody !== undefined ? requestBody : c.requestBody,
      responseValidation: responseValidation !== undefined ? responseValidation : c.responseValidation,
      redirectValidation: redirectValidation !== undefined ? (redirectValidation ?? undefined) : c.redirectValidation,
      maxRedirects: maxRedirects !== undefined ? (maxRedirects ?? undefined) : c.maxRedirects,
      cacheControlNoCache: cacheControlNoCache !== undefined ? cacheControlNoCache : c.cacheControlNoCache,
      ignoreSslErrors: ignoreSslErrors !== undefined ? ignoreSslErrors : c.ignoreSslErrors,
      timezone: timezone !== undefined ? (timezone ?? undefined) : c.timezone,
      checkRegionOverride: checkRegionOverride !== undefined ? checkRegionOverride : c.checkRegionOverride,
      severity: severity !== undefined ? severity : c.severity,
      public: isPublic !== undefined ? isPublic : c.public,
      publicSlug: publicSlug !== undefined ? (publicSlug ?? undefined) : c.publicSlug,
      updatedAt: Date.now(),
      lastChecked: 0 // Force re-check on next scheduled run
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);
    
    try {
      const result = await apiClient.updateWebsite({
        id,
        url: url.trim(),
        name: trimmedName,
        checkFrequency: checkFrequency ?? check.checkFrequency ?? 60,
        responseTimeLimit,
        immediateRecheckEnabled: immediateRecheckEnabled !== undefined ? immediateRecheckEnabled : check.immediateRecheckEnabled,
        downConfirmationAttempts: downConfirmationAttempts !== undefined ? downConfirmationAttempts : check.downConfirmationAttempts,
        type: targetType,
        httpMethod,
        expectedStatusCodes,
        requestHeaders,
        requestBody,
        responseValidation,
        redirectValidation: redirectValidation ?? undefined,
        // Left out, not undefined: the callable SDK sends undefined as null, and null clears the field.
        ...(maxRedirects !== undefined ? { maxRedirects } : {}),
        cacheControlNoCache,
        ignoreSslErrors,
        timezone,
        checkRegionOverride,
        dnsRecordTypes,
        severity,
        public: isPublic,
        publicSlug,
      });
      if (!result.success) throw responseError(result, 'Failed to update check');

      // Remove from optimistic updates and invalidate cache
      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      
      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot update check. Check user authentication and Firestore rules.');
      } else {
        log('Error updating check: ' + error.message);
      }
      throw error; // Re-throw to be caught by the caller
    }
  }, [userId, checks, invalidateCache, log]);

  // Folder feature: set / clear folder (group) for a check
  const setCheckFolder = useCallback(async (id: string, folder: string | null) => {
    if (!userId) throw new Error('Authentication required');

    const check = checks.find(w => w.id === id);
    if (!check) {
      throw new Error("Check not found");
    }

    const normalizedFolder = normalizeFolder(folder);
    const folderError = getFolderPathError(normalizedFolder);
    if (folderError) throw new Error(folderError);

    const now = Date.now();

    // Optimistic local update
    const change = (c: Website): Website => ({
      ...c,
      folder: normalizedFolder,
      updatedAt: now,
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    folderUpdatesRef.current.add(id);

    try {
      const checkRef = doc(db, 'checks', id);
      await updateDoc(checkRef, {
        folder: normalizedFolder,
        updatedAt: now,
      });

      folderUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      folderUpdatesRef.current.delete(id);

      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot update check folder. Check user authentication and Firestore rules.');
      } else {
        log('Error updating check folder: ' + error.message);
      }
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  // Debounced folder update - batches rapid folder changes into single write
  // Used for drag-drop scenarios where multiple items may be moved quickly
  const flushPendingFolderUpdates = useCallback(async () => {
    const updates = new Map(pendingFolderUpdatesRef.current);
    pendingFolderUpdatesRef.current.clear();
    
    if (updates.size === 0) return;
    
    const now = Date.now();
    
    try {
      if (updates.size === 1) {
        // Single update - use updateDoc directly
        const [[id, folder]] = [...updates.entries()];
        await updateDoc(doc(db, 'checks', id), { folder, updatedAt: now });
      } else {
        // Multiple updates - batch them
        const batch = writeBatch(db);
        updates.forEach((folder, id) => {
          batch.update(doc(db, 'checks', id), { folder, updatedAt: now });
        });
        await batch.commit();
      }
      
      // Clear folder update tracking
      updates.forEach((_, id) => folderUpdatesRef.current.delete(id));
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic updates on failure
      setChecks(prevChecks => {
        const originalFolders = new Map<string, string | null>();
        prevChecks.forEach(c => {
          if (updates.has(c.id)) {
            originalFolders.set(c.id, c.folder ?? null);
          }
        });
        return prevChecks;
      });
      updates.forEach((_, id) => folderUpdatesRef.current.delete(id));
      log('Error updating folders: ' + error.message);
    }
  }, [invalidateCache, log]);

  const debouncedSetCheckFolder = useCallback((id: string, folder: string | null) => {
    if (!userId) throw new Error('Authentication required');

    const check = checks.find(w => w.id === id);
    if (!check) {
      throw new Error("Check not found");
    }

    const normalizedFolder = normalizeFolder(folder);
    const folderError = getFolderPathError(normalizedFolder);
    if (folderError) throw new Error(folderError);

    // Add to pending updates
    pendingFolderUpdatesRef.current.set(id, normalizedFolder);
    
    // Optimistic local update (immediate UI feedback)
    const now = Date.now();
    setChecks(prevChecks =>
      prevChecks.map(c =>
        c.id === id
          ? { ...c, folder: normalizedFolder, updatedAt: now }
          : c
      )
    );
    folderUpdatesRef.current.add(id);

    // Clear existing timer
    if (folderDebounceTimerRef.current) {
      clearTimeout(folderDebounceTimerRef.current);
    }

    // Set new timer to flush after debounce delay
    folderDebounceTimerRef.current = setTimeout(() => {
      flushPendingFolderUpdates();
    }, FOLDER_DEBOUNCE_DELAY);
    
    // Return a cleanup function that can be called to flush immediately
    return () => {
      if (folderDebounceTimerRef.current) {
        clearTimeout(folderDebounceTimerRef.current);
        folderDebounceTimerRef.current = null;
      }
      flushPendingFolderUpdates();
    };
  }, [userId, checks, flushPendingFolderUpdates]);

  // Folder feature: rename a folder (updates all checks whose folder is the folder or any descendant)
  const renameFolder = useCallback(async (fromFolder: string, toFolder: string) => {
    if (!userId) throw new Error('Authentication required');

    const from = normalizeFolder(fromFolder);
    const to = normalizeFolder(toFolder);
    if (!from) throw new Error('Source folder required');
    if (!to) throw new Error('Destination folder required');
    if (from === to) return;
    if (to.startsWith(from + '/')) {
      throw new Error('Destination folder cannot be inside the folder being renamed.');
    }
    const toError = getFolderPathError(to);
    if (toError) throw new Error(toError);

    const affected = checks.filter((c) => folderHasPrefix(c.folder, from));
    if (affected.length === 0) return;

    const now = Date.now();

    // Pre-validate the rewritten paths. Segment lengths survive a prefix
    // rename by construction, but depth can change (renaming "a" to "x/y"
    // pushes "a/b" to the 3-level "x/y/b").
    const nextFolderById = new Map<string, string | null>();
    for (const c of affected) {
      const current = normalizeFolder(c.folder);
      if (!current) continue;
      const next = replaceFolderPrefix(current, from, to);
      const nextError = getFolderPathError(next);
      if (nextError) {
        throw new Error(`Renaming would make some folders invalid: ${nextError}`);
      }
      nextFolderById.set(c.id, next);
    }


    // Optimistic update
    const change = (c: Website): Website => ({ ...c, folder: nextFolderById.get(c.id) ?? null, updatedAt: now });
    setChecks((prev) => prev.map((c) => (nextFolderById.has(c.id) ? change(c) : c)));
    for (const id of nextFolderById.keys()) folderUpdatesRef.current.add(id);

    try {
      // Firestore batches max 500 ops; chunk to stay safe
      const ids = [...nextFolderById.keys()];
      const chunkSize = 450;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const slice = ids.slice(i, i + chunkSize);
        const batch = writeBatch(db);
        for (const id of slice) {
          const folder = nextFolderById.get(id) ?? null;
          batch.update(doc(db, 'checks', id), { folder, updatedAt: now });
        }
        await batch.commit();
      }

      for (const id of nextFolderById.keys()) folderUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks((prev) => undoChange(prev, affected, new Set(nextFolderById.keys()), change));
      for (const id of nextFolderById.keys()) folderUpdatesRef.current.delete(id);
      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot rename folder. Check user authentication and Firestore rules.');
      } else {
        log('Error renaming folder: ' + error.message);
      }
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  // Folder feature: delete a folder (removes the segment and reparents descendants to the parent)
  const deleteFolder = useCallback(async (folderPath: string) => {
    if (!userId) throw new Error('Authentication required');

    const target = normalizeFolder(folderPath);
    if (!target) throw new Error('Folder required');

    const parent = (() => {
      const parts = target.split('/').filter(Boolean);
      if (parts.length <= 1) return null;
      return parts.slice(0, -1).join('/');
    })();

    const affected = checks.filter((c) => folderHasPrefix(c.folder, target));
    if (affected.length === 0) return;

    const now = Date.now();
    const nextFolderById = new Map<string, string | null>();

    for (const c of affected) {
      const current = normalizeFolder(c.folder);
      if (!current) continue;

      if (current === target) {
        nextFolderById.set(c.id, parent);
        continue;
      }

      // current starts with target + '/'
      const remainder = current.slice(target.length + 1);
      const next = parent ? `${parent}/${remainder}` : remainder;
      nextFolderById.set(c.id, next || null);
    }


    // Optimistic update
    const change = (c: Website): Website => ({ ...c, folder: nextFolderById.get(c.id) ?? null, updatedAt: now });
    setChecks((prev) => prev.map((c) => (nextFolderById.has(c.id) ? change(c) : c)));
    for (const id of nextFolderById.keys()) folderUpdatesRef.current.add(id);

    try {
      const ids = [...nextFolderById.keys()];
      const chunkSize = 450;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const slice = ids.slice(i, i + chunkSize);
        const batch = writeBatch(db);
        for (const id of slice) {
          const folder = nextFolderById.get(id) ?? null;
          batch.update(doc(db, 'checks', id), { folder, updatedAt: now });
        }
        await batch.commit();
      }

      for (const id of nextFolderById.keys()) folderUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks((prev) => undoChange(prev, affected, new Set(nextFolderById.keys()), change));
      for (const id of nextFolderById.keys()) folderUpdatesRef.current.delete(id);
      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot delete folder. Check user authentication and Firestore rules.');
      } else {
        log('Error deleting folder: ' + error.message);
      }
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  const deleteCheck = useCallback(async (id: string) => {
    if (!userId) throw new Error('Authentication required');

    // Check if check exists and belongs to user
    const check = checks.find(w => w.id === id);
    if (!check) {
      throw new Error("Check not found");
    }

    // Store original state for rollback
    const originalChecks = [...checks];

    // Optimistically remove from local state
    setChecks(prevChecks => prevChecks.filter(c => c.id !== id));
    optimisticUpdatesRef.current.add(id);
    pendingDeletesRef.current.add(id);

    try {
      // Use the deleteWebsite callable to properly update user_check_stats
      const result = await apiClient.deleteWebsite(id);
      if (!result.success) {
        throw responseError(result, 'Failed to delete check');
      }

      // Remove from optimistic updates and invalidate cache
      optimisticUpdatesRef.current.delete(id);
      pendingDeletesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prevChecks => putBackFailed(prevChecks, originalChecks, new Set([id])));
      optimisticUpdatesRef.current.delete(id);
      pendingDeletesRef.current.delete(id);

      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot delete check. Check user authentication and Firestore rules.');
      } else {
        log('Error deleting check: ' + error.message);
      }
      throw error; // Re-throw to be caught by the caller
    }
  }, [userId, checks, invalidateCache, log]);

  // Ref to track state before drag started (for rollback on error)
  const reorderSnapshotRef = useRef<Website[] | null>(null);

  // Local-only reorder: updates UI instantly without any Firestore write.
  // Call this on dragOver for smooth visual feedback.
  const reorderChecksLocal = useCallback((fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex) return;

    // Guard: prevent onSnapshot from overwriting mid-drag state
    isDraggingRef.current = true;
    pendingSnapshotRef.current = null;

    setChecks(prev => {
      const sorted = [...prev].sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
      const movedCheck = sorted[fromIndex];
      if (!movedCheck) return prev;

      // Capture snapshot before first move of this drag
      if (!reorderSnapshotRef.current) {
        reorderSnapshotRef.current = prev;
      }

      const newOrder = [...sorted];
      newOrder.splice(fromIndex, 1);
      newOrder.splice(toIndex, 0, movedCheck);

      // Assign sequential orderIndex for display only (not persisted yet)
      return newOrder.map((check, i) => ({ ...check, orderIndex: i * ORDER_INDEX_GAP }));
    });
  }, []);

  // Flush any Firestore snapshots that arrived while dragging was in progress.
  const flushPendingSnapshot = useCallback(() => {
    isDraggingRef.current = false;
    const pending = pendingSnapshotRef.current;
    pendingSnapshotRef.current = null;
    if (pending) {
      setChecks(pending);
    }
  }, []);

  // Persist the current local order to Firestore. Call once on drop/dragEnd.
  const commitReorder = useCallback(async () => {
    if (!userId) {
      flushPendingSnapshot();
      throw new Error('Authentication required');
    }

    const snapshot = reorderSnapshotRef.current;
    reorderSnapshotRef.current = null;
    if (!snapshot) {
      flushPendingSnapshot();
      return; // No drag happened
    }

    const currentChecks = [...checks].sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
    const originalSorted = [...snapshot].sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));

    // Find which checks actually changed position
    const updatesToWrite: Array<{ id: string; orderIndex: number }> = [];
    for (let i = 0; i < currentChecks.length; i++) {
      const curr = currentChecks[i];
      const orig = originalSorted.find(c => c.id === curr.id);
      const newOrderIndex = i * ORDER_INDEX_GAP;
      if (!orig || (orig.orderIndex || 0) !== newOrderIndex) {
        updatesToWrite.push({ id: curr.id, orderIndex: newOrderIndex });
        optimisticUpdatesRef.current.add(curr.id);
      }
    }

    if (updatesToWrite.length === 0) {
      flushPendingSnapshot();
      return; // Nothing changed
    }

    try {
      if (updatesToWrite.length === 1) {
        const { id, orderIndex } = updatesToWrite[0];
        await updateDoc(doc(db, 'checks', id), { orderIndex });
      } else {
        const batch = writeBatch(db);
        updatesToWrite.forEach(({ id, orderIndex }) => {
          batch.update(doc(db, 'checks', id), { orderIndex });
        });
        await batch.commit();
      }

      updatesToWrite.forEach(({ id }) => optimisticUpdatesRef.current.delete(id));
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert to pre-drag state on failure
      setChecks(snapshot);
      updatesToWrite.forEach(({ id }) => optimisticUpdatesRef.current.delete(id));

      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot reorder checks. Check user authentication and Firestore rules.');
      } else {
        log('Error reordering checks: ' + error.message);
      }
      throw error;
    } finally {
      flushPendingSnapshot();
    }
  }, [userId, checks, invalidateCache, log, flushPendingSnapshot]);

  // Revert local check order to the pre-drag snapshot and clear it.
  // Call this when a drag is cancelled (e.g. Escape) so: (a) the visual order
  // snaps back immediately without waiting for a Firestore update, and (b) the
  // snapshot ref is cleared so the next drag captures a fresh baseline.
  const rollbackReorder = useCallback(() => {
    const snapshot = reorderSnapshotRef.current;
    reorderSnapshotRef.current = null;
    // Prefer any Firestore data that arrived during drag, else revert to pre-drag snapshot
    const pending = pendingSnapshotRef.current;
    pendingSnapshotRef.current = null;
    isDraggingRef.current = false;
    if (pending) {
      setChecks(pending);
    } else if (snapshot) {
      setChecks(snapshot);
    }
  }, []);

  // Combined reorder + commit: reorders by check IDs and persists in one step.
  // Used by @dnd-kit onDragEnd — avoids stale closure issues with separate
  // reorderChecksLocal + commitReorder calls.
  const reorderAndCommit = useCallback(async (activeId: string, overId: string) => {
    if (!userId) throw new Error('Authentication required');
    if (activeId === overId) return;

    const sorted = [...checks].sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
    const fromIndex = sorted.findIndex(c => c.id === activeId);
    const toIndex = sorted.findIndex(c => c.id === overId);
    if (fromIndex === -1 || toIndex === -1) return;

    // Compute new order
    const newOrder = [...sorted];
    newOrder.splice(fromIndex, 1);
    newOrder.splice(toIndex, 0, sorted[fromIndex]);
    const reordered = newOrder.map((check, i) => ({ ...check, orderIndex: i * ORDER_INDEX_GAP }));

    // Guard Firestore listener and update UI immediately
    isDraggingRef.current = true;
    pendingSnapshotRef.current = null;
    setChecks(reordered);

    // Compute diffs
    const updatesToWrite: Array<{ id: string; orderIndex: number }> = [];
    for (let i = 0; i < reordered.length; i++) {
      const orig = sorted.find(c => c.id === reordered[i].id);
      const newOrderIndex = i * ORDER_INDEX_GAP;
      if (!orig || (orig.orderIndex || 0) !== newOrderIndex) {
        updatesToWrite.push({ id: reordered[i].id, orderIndex: newOrderIndex });
        optimisticUpdatesRef.current.add(reordered[i].id);
      }
    }

    if (updatesToWrite.length === 0) {
      flushPendingSnapshot();
      return;
    }

    try {
      if (updatesToWrite.length === 1) {
        const { id, orderIndex } = updatesToWrite[0];
        await updateDoc(doc(db, 'checks', id), { orderIndex });
      } else {
        const batch = writeBatch(db);
        updatesToWrite.forEach(({ id, orderIndex }) => {
          batch.update(doc(db, 'checks', id), { orderIndex });
        });
        await batch.commit();
      }

      updatesToWrite.forEach(({ id }) => optimisticUpdatesRef.current.delete(id));
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert to pre-reorder state
      setChecks(sorted.map((c, i) => ({ ...c, orderIndex: i * ORDER_INDEX_GAP })));
      updatesToWrite.forEach(({ id }) => optimisticUpdatesRef.current.delete(id));
      log('Error reordering checks: ' + error.message);
      throw error;
    } finally {
      flushPendingSnapshot();
    }
  }, [userId, checks, invalidateCache, log, flushPendingSnapshot]);

  const toggleCheckStatus = useCallback(async (id: string, disabled: boolean) => {
    if (!userId) throw new Error('Authentication required');
    
    // Check if check exists and belongs to user
    const check = checks.find(w => w.id === id);
    if (!check) {
      throw new Error("Check not found");
    }
    
    const now = Date.now();
    
    
    // Optimistically update local state
    const change = (c: Website): Website => ({
      ...c,
      disabled,
      disabledAt: disabled ? now : null,
      disabledReason: disabled ? "Manually disabled by user" : null,
      consecutiveFailures: disabled ? c.consecutiveFailures : 0,
      lastFailureTime: disabled ? c.lastFailureTime : null,
      updatedAt: now
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);
    
    try {
      // Always go through the callable so the VPS gets a `check_edits`
      // notification and disable-side effects (email, BigQuery history) run.
      const result = await apiClient.toggleWebsiteStatus({ id, disabled });
      if (!result.success) {
        throw responseError(result, disabled ? 'Failed to disable check' : 'Failed to enable check');
      }

      // Remove from optimistic updates and invalidate cache
      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);

      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot toggle check status. Check user authentication and Firestore rules.');
      } else {
        log('Error toggling check status: ' + error.message);
      }
      throw error; // Re-throw to be caught by the caller
    }
  }, [userId, checks, invalidateCache, log]);

  const bulkDeleteChecks = useCallback(async (ids: string[]) => {
    if (!userId) throw new Error('Authentication required');

    // Verify all checks exist and belong to user
    const checksToDelete = checks.filter(w => ids.includes(w.id));
    if (checksToDelete.length !== ids.length) {
      throw new Error("Some checks not found or don't belong to you");
    }

    // Store original state for rollback
    const originalChecks = [...checks];
    // Every row counts as failed until its own call succeeds.
    const failedIds = new Set(ids);

    // Optimistically remove from local state
    setChecks(prevChecks => prevChecks.filter(c => !ids.includes(c.id)));
    ids.forEach(id => optimisticUpdatesRef.current.add(id));
    ids.forEach(id => pendingDeletesRef.current.add(id));

    try {
      // One call for all of them (the server takes 1,000 at a time): separate
      // deletes of one account wait for each other on the server, and with a
      // few hundred rows some of them gave up.
      let reason: string | undefined;
      for (let i = 0; i < ids.length; i += BULK_DELETE_MAX) {
        const result = await apiClient.bulkDeleteChecks(ids.slice(i, i + BULK_DELETE_MAX));
        if (!result.success || !result.data) throw responseError(result, 'Failed to delete checks');
        for (const r of result.data.results) {
          if (r.success) failedIds.delete(r.id);
          else reason ??= r.error;
        }
      }
      if (failedIds.size > 0) {
        throw new Error(ids.length === 1 && reason
          ? reason
          : `${failedIds.size} of ${ids.length} not deleted${reason ? `: ${reason}` : ''}`);
      }

      // Remove from optimistic updates and invalidate cache
      ids.forEach(id => optimisticUpdatesRef.current.delete(id));
      ids.forEach(id => pendingDeletesRef.current.delete(id));
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prevChecks => putBackFailed(prevChecks, originalChecks, failedIds));
      ids.forEach(id => optimisticUpdatesRef.current.delete(id));
      ids.forEach(id => pendingDeletesRef.current.delete(id));

      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot delete checks. Check user authentication and Firestore rules.');
      } else {
        log('Error deleting checks: ' + error.message);
      }
      throw error;
    }
  }, [userId, checks, log, invalidateCache]);

  const bulkToggleCheckStatus = useCallback(async (ids: string[], disabled: boolean) => {
    if (!userId) throw new Error('Authentication required');
    
    // Verify all checks exist and belong to user
    const checksToUpdate = checks.filter(w => ids.includes(w.id));
    if (checksToUpdate.length !== ids.length) {
      throw new Error("Some checks not found or don't belong to you");
    }
    
    const now = Date.now();
    
    // Every row counts as failed until its own call succeeds.
    const failedIds = new Set(ids);
    
    // Optimistically update local state
    const change = (c: Website): Website => ({
      ...c,
      disabled,
      disabledAt: disabled ? now : null,
      disabledReason: disabled ? "Bulk disabled by user" : null,
      consecutiveFailures: disabled ? c.consecutiveFailures : 0,
      lastFailureTime: disabled ? c.lastFailureTime : null,
      updatedAt: now
    });
    setChecks(prev => prev.map(c => (ids.includes(c.id) ? change(c) : c)));
    ids.forEach(id => optimisticUpdatesRef.current.add(id));
    
    try {
      // Always go through the callable so the VPS gets a `check_edits`
      // notification and disable-side effects (email, BigQuery history) run.
      let reason: string | undefined;
      if (disabled) {
        const results = await Promise.allSettled(
          ids.map(id => apiClient.toggleWebsiteStatus({ id, disabled }))
        );
        results.forEach((r, i) => {
          if (r.status === 'fulfilled' && r.value.success) failedIds.delete(ids[i]);
        });
        reason = firstFailureReason(results);
      } else {
        // One call for all of them (the server takes 1,000 at a time): separate
        // enables of one account wait for each other on the server. As many as
        // fit the plan are enabled.
        for (let i = 0; i < ids.length; i += BULK_ENABLE_MAX) {
          const result = await apiClient.bulkEnableChecks(ids.slice(i, i + BULK_ENABLE_MAX));
          if (!result.success || !result.data) throw responseError(result, 'Failed to enable checks');
          for (const r of result.data.results) {
            if (r.success) failedIds.delete(r.id);
            else reason ??= r.error;
          }
        }
      }
      if (failedIds.size > 0) {
        throw new Error(ids.length === 1 && reason
          ? reason
          : `${failedIds.size} of ${ids.length} not ${disabled ? 'disabled' : 'enabled'}${reason ? `: ${reason}` : ''}`);
      }

      // Remove from optimistic updates and invalidate cache
      ids.forEach(id => optimisticUpdatesRef.current.delete(id));
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prev => undoChange(prev, checksToUpdate, failedIds, change));
      ids.forEach(id => optimisticUpdatesRef.current.delete(id));

      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot update checks. Check user authentication and Firestore rules.');
      } else {
        log('Error updating checks: ' + error.message);
      }
      throw error;
    }
  }, [userId, checks, log, invalidateCache]);

  // Bulk update settings for multiple checks
  const bulkUpdateSettings = useCallback(async (
    ids: string[],
    settings: {
      checkFrequency?: number;
      immediateRecheckEnabled?: boolean;
      downConfirmationAttempts?: number;
      httpMethod?: 'GET';
      expectedStatusCodes?: number[];
      checkRegionOverride?: 'us-central1' | 'europe-west1' | 'asia-southeast1' | 'vps-eu-1' | 'vps-us-1' | null;
      timezone?: string | null;
      domainAlertThresholds?: number[];
      severity?: 1 | 2 | 3 | 4 | 5 | null;
      public?: boolean;
    },
    onProgress?: (done: number, total: number) => void
  ) => {
    if (!userId) throw new Error('Authentication required');
    if (ids.length === 0) return;
    if (Object.keys(settings).length === 0) return;

    // Verify all checks exist and belong to user
    const checksToUpdate = checks.filter(w => ids.includes(w.id));
    if (checksToUpdate.length !== ids.length) {
      throw new Error("One or more checks not found");
    }

    // The settings each check needs. A check that is already in the chosen
    // region, or cannot change region, gets no region here.
    const { domainAlertThresholds, ...checkSettings } = settings;
    const changedById = new Map(
      checksToUpdate.map(c => [c.id, changedSettingsFor(c, checkSettings)] as const)
    );

    const now = Date.now();

    // Optimistically update local state
    const change = (c: Website): Website => ({
      ...c,
      ...(settings.checkFrequency !== undefined && { checkFrequency: settings.checkFrequency }),
      ...(settings.immediateRecheckEnabled !== undefined && { immediateRecheckEnabled: settings.immediateRecheckEnabled }),
      ...(settings.downConfirmationAttempts !== undefined && { downConfirmationAttempts: settings.downConfirmationAttempts }),
      ...(settings.httpMethod !== undefined && { httpMethod: settings.httpMethod }),
      ...(settings.expectedStatusCodes !== undefined && { expectedStatusCodes: settings.expectedStatusCodes }),
      ...(changedById.get(c.id)?.checkRegionOverride && {
        checkRegionOverride: settings.checkRegionOverride,
        checkRegion: settings.checkRegionOverride ?? undefined,
      }),
      ...(settings.timezone !== undefined && { timezone: settings.timezone ?? undefined }),
      ...(settings.domainAlertThresholds !== undefined && c.domainExpiry?.enabled && {
        domainExpiry: { ...c.domainExpiry, alertThresholds: settings.domainAlertThresholds }
      }),
      ...(settings.severity !== undefined && { severity: settings.severity }),
      ...(settings.public !== undefined && { public: settings.public }),
      // Reset nextCheckAt when frequency or region changes so the correct scheduler picks it up
      ...((settings.checkFrequency !== undefined || changedById.get(c.id)?.checkRegionOverride) && { nextCheckAt: now }),
      updatedAt: now
    });
    setChecks(prev => prev.map(c => (changedById.has(c.id) ? change(c) : c)));
    ids.forEach(id => optimisticUpdatesRef.current.add(id));

    // Settings go through the updateCheck callable, one call per check, so
    // the interval, region and admin-only public flag are validated server
    // side. The rules refuse direct client writes to these fields. Each call
    // carries only the id and the settings that differ from what the check has
    // now: no url, no name. updateCheck keeps the stored values for anything
    // left out and only re-probes when a probe setting really changes, so a
    // bulk severity or timezone change does not fire a probe per check.
    const applyToCheck = async (check: Website) => {
      const changed = changedById.get(check.id) ?? {};
      if (Object.keys(changed).length > 0) {
        const result = await apiClient.updateWebsite({ id: check.id, ...changed });
        if (!result.success) throw responseError(result, 'Failed to update check');
      }
      if (domainAlertThresholds !== undefined && check.domainExpiry?.enabled) {
        const result = await apiClient.updateDomainExpiry(check.id, domainAlertThresholds);
        if (!result.success) throw new Error(result.error || 'Failed to update domain alert thresholds');
      }
    };

    // A few at a time: updateCheck is capped at 10 instances. One failed check
    // does not stop the others, so each result is kept per check.
    const failures = new Map<string, unknown>();
    const queue = [...checksToUpdate];
    let done = 0;
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          await applyToCheck(next);
        } catch (error) {
          failures.set(next.id, error);
        }
        done += 1;
        onProgress?.(done, checksToUpdate.length);
      }
    });
    await Promise.all(workers);

    ids.forEach(id => optimisticUpdatesRef.current.delete(id));
    invalidateCache();

    if (failures.size === 0) {
      log(`Bulk updated settings for ${ids.length} check(s)`);
      return;
    }

    // Put back only the checks whose call failed. The rest did change on the
    // server, so their optimistic values (or a newer snapshot) stay.
    setChecks(prev => undoChange(prev, checksToUpdate, new Set(failures.keys()), change));

    const firstError = failures.values().next().value as { code?: string; message?: string } | undefined;
    const reason = firstError?.message || 'Failed to update check';
    const succeeded = ids.length - failures.size;
    log(`Bulk update: ${succeeded} updated, ${failures.size} failed. ${reason}`);
    // The bulk edit dialog does not show errors itself, so say it here.
    if (succeeded === 0) {
      toast.error(`Could not update ${ids.length === 1 ? 'the check' : 'the checks'}`, { description: reason });
    } else {
      toast.error(`${failures.size} of ${ids.length} checks were not updated`, {
        description: `${listNames(checksToUpdate.filter(c => failures.has(c.id)))}: ${reason}`,
      });
    }
    throw new Error(
      succeeded === 0
        ? reason
        : `Updated ${succeeded} of ${ids.length} checks. ${failures.size} failed: ${reason}`
    );
  }, [userId, checks, log, invalidateCache]);

  const bulkMoveToFolder = useCallback(async (ids: string[], folder: string | null): Promise<Array<{ id: string; folder: string | null }>> => {
    if (!userId) throw new Error('Authentication required');
    if (ids.length === 0) return [];

    // Normalize + validate the folder value
    const normalizedFolder = normalizeFolder(folder);
    const folderError = getFolderPathError(normalizedFolder);
    if (folderError) throw new Error(folderError);

    // Verify all checks exist
    const checksToUpdate = checks.filter(w => ids.includes(w.id));
    if (checksToUpdate.length !== ids.length) {
      throw new Error("One or more checks not found");
    }

    // Captured before the write so the caller can offer Undo — folders are
    // derived from these strings, so a bad mass move erases the folder tree.
    const previousFolders = checksToUpdate.map(c => ({ id: c.id, folder: c.folder ?? null }));

    const now = Date.now();

    // Optimistic local update
    const change = (c: Website): Website => ({ ...c, folder: normalizedFolder, updatedAt: now });
    setChecks(prev => prev.map(c => (ids.includes(c.id) ? change(c) : c)));
    ids.forEach(id => folderUpdatesRef.current.add(id));

    // Batch update Firestore
    const batch = writeBatch(db);
    ids.forEach(id => {
      const docRef = doc(db, 'checks', id);
      batch.update(docRef, {
        folder: normalizedFolder,
        updatedAt: now,
      });
    });

    try {
      await batch.commit();
      ids.forEach(id => folderUpdatesRef.current.delete(id));
      invalidateCache();
      log(`Bulk moved ${ids.length} check(s) to folder: ${normalizedFolder ?? '(none)'}`);
      return previousFolders;
    } catch (caught) {
      const error = caught as ThrownError;
      // Rollback
      setChecks(prev => undoChange(prev, checksToUpdate, new Set(ids), change));
      ids.forEach(id => folderUpdatesRef.current.delete(id));
      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot move checks to folder.');
      } else {
        log('Error moving checks to folder: ' + error.message);
      }
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  // Restores per-check folder values captured by bulkMoveToFolder — the Undo
  // side of a bulk move. Checks deleted since the move are skipped.
  const restoreCheckFolders = useCallback(async (entries: Array<{ id: string; folder: string | null }>) => {
    if (!userId) throw new Error('Authentication required');
    const existingIds = new Set(checks.map(c => c.id));
    const toRestore = entries.filter(e => existingIds.has(e.id));
    if (toRestore.length === 0) return;

    const now = Date.now();
    const folderById = new Map(toRestore.map(e => [e.id, e.folder]));

    const change = (c: Website): Website => ({ ...c, folder: folderById.get(c.id) ?? null, updatedAt: now });
    setChecks(prev => prev.map(c => (folderById.has(c.id) ? change(c) : c)));
    toRestore.forEach(e => folderUpdatesRef.current.add(e.id));

    const batch = writeBatch(db);
    toRestore.forEach(e => {
      batch.update(doc(db, 'checks', e.id), {
        folder: e.folder,
        updatedAt: now,
      });
    });

    try {
      await batch.commit();
      toRestore.forEach(e => folderUpdatesRef.current.delete(e.id));
      invalidateCache();
      log(`Restored folders for ${toRestore.length} check(s)`);
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks(prev => undoChange(prev, checks, new Set(folderById.keys()), change));
      toRestore.forEach(e => folderUpdatesRef.current.delete(e.id));
      log('Error restoring folders: ' + error.message);
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  // Manual check function with optimistic updates
  const manualCheck = useCallback(async (id: string) => {
    if (!userId) throw new Error('Authentication required');
    
    // Check if check exists and belongs to user
    const check = checks.find(w => w.id === id);
    if (!check) {
      throw new Error("Check not found");
    }
    
    const now = Date.now();
    
    
    // Optimistically update local state - show that check is in progress
    const change = (c: Website): Website => ({
      ...c,
      lastChecked: now,
      status: 'unknown' as const, // Reset to unknown while checking
      updatedAt: now
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);
    manualChecksInProgressRef.current.add(id);
    
    try {
      // Call the manual check API
      const result = await apiClient.manualCheck(id);
      
      if (result.success && result.data) {
        // Update with the actual result
        setChecks(prevChecks => 
          prevChecks.map(c => 
            c.id === id 
              ? {
                  ...c,
                  lastChecked: result.data!.lastChecked,
                  status: result.data!.status as Website['status'], // Type assertion for API response
                  updatedAt: now
                }
              : c
          )
        );
      } else {
        // If API call failed, revert to original state
        setChecks(prev => undoChange(prev, [check], new Set([id]), change));
        throw new Error(result.error || 'Manual check failed');
      }
      
      // Remove from optimistic updates and invalidate cache
      optimisticUpdatesRef.current.delete(id);
      manualChecksInProgressRef.current.delete(id);
      invalidateCache();
      return result.data;
    } catch (caught) {
      const error = caught as ThrownError;
      // Revert optimistic update on failure
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      manualChecksInProgressRef.current.delete(id);
      
      if (error.code === 'permission-denied') {
        log('Permission denied: Cannot perform manual check. Check user authentication and Firestore rules.');
      } else {
        log('Error performing manual check: ' + error.message);
      }
      throw error; // Re-throw to be caught by the caller
    }
  }, [userId, checks, invalidateCache, log]);

  const toggleMaintenanceMode = useCallback(async (
    id: string,
    enabled: boolean,
    duration?: number,
    reason?: string
  ) => {
    if (!userId) throw new Error('Authentication required');

    const check = checks.find(w => w.id === id);
    if (!check) throw new Error("Check not found");

    const now = Date.now();

    // Optimistic update
    const change = (c: Website): Website => (enabled
      ? {
          ...c,
          maintenanceMode: true,
          maintenanceStartedAt: now,
          maintenanceExpiresAt: now + (duration || 0),
          maintenanceDuration: duration || 0,
          maintenanceReason: reason || undefined,
          updatedAt: now,
        }
      : {
          ...c,
          maintenanceMode: false,
          maintenanceStartedAt: undefined,
          maintenanceExpiresAt: undefined,
          maintenanceDuration: undefined,
          maintenanceReason: undefined,
          updatedAt: now,
        });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);

    try {
      const result = await apiClient.toggleMaintenanceMode({
        checkId: id,
        enabled,
        ...(enabled && duration ? { duration } : {}),
        ...(enabled && reason ? { reason } : {}),
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to toggle maintenance mode');
      }

      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      // Rollback
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      log('Error toggling maintenance mode: ' + error.message);
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  const scheduleMaintenanceWindow = useCallback(async (
    id: string,
    startTime: number,
    duration: number,
    reason?: string
  ) => {
    if (!userId) throw new Error('Authentication required');
    const check = checks.find(w => w.id === id);
    if (!check) throw new Error("Check not found");

    const change = (c: Website): Website => ({
      ...c,
      maintenanceScheduledStart: startTime,
      maintenanceScheduledDuration: duration,
      maintenanceScheduledReason: reason || null,
      updatedAt: Date.now(),
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);

    try {
      const result = await apiClient.scheduleMaintenanceWindow({ checkId: id, startTime, duration, reason });
      if (!result.success) throw new Error(result.error || 'Failed to schedule maintenance');
      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      log('Error scheduling maintenance: ' + error.message);
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  const cancelScheduledMaintenance = useCallback(async (id: string) => {
    if (!userId) throw new Error('Authentication required');
    const check = checks.find(w => w.id === id);
    if (!check) throw new Error("Check not found");

    const change = (c: Website): Website => ({
      ...c,
      maintenanceScheduledStart: null,
      maintenanceScheduledDuration: null,
      maintenanceScheduledReason: null,
      updatedAt: Date.now(),
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);

    try {
      const result = await apiClient.cancelScheduledMaintenance({ checkId: id });
      if (!result.success) throw new Error(result.error || 'Failed to cancel scheduled maintenance');
      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      log('Error cancelling scheduled maintenance: ' + error.message);
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  const setRecurringMaintenance = useCallback(async (
    id: string,
    daysOfWeek: number[],
    startTimeMinutes: number,
    durationMinutes: number,
    timezone: string,
    reason?: string
  ) => {
    if (!userId) throw new Error('Authentication required');
    const check = checks.find(w => w.id === id);
    if (!check) throw new Error("Check not found");

    const change = (c: Website): Website => ({
      ...c,
      maintenanceRecurring: { daysOfWeek, startTimeMinutes, durationMinutes, timezone, reason: reason || null, createdAt: Date.now() },
      maintenanceRecurringActiveUntil: null,
      updatedAt: Date.now(),
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);

    try {
      const result = await apiClient.setRecurringMaintenance({ checkId: id, daysOfWeek, startTimeMinutes, durationMinutes, timezone, reason });
      if (!result.success) throw new Error(result.error || 'Failed to set recurring maintenance');
      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      log('Error setting recurring maintenance: ' + error.message);
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  const deleteRecurringMaintenance = useCallback(async (id: string) => {
    if (!userId) throw new Error('Authentication required');
    const check = checks.find(w => w.id === id);
    if (!check) throw new Error("Check not found");

    const change = (c: Website): Website => ({
      ...c,
      maintenanceRecurring: null,
      maintenanceRecurringActiveUntil: null,
      updatedAt: Date.now(),
    });
    setChecks(prev => prev.map(c => (c.id === id ? change(c) : c)));
    optimisticUpdatesRef.current.add(id);

    try {
      const result = await apiClient.deleteRecurringMaintenance({ checkId: id });
      if (!result.success) throw new Error(result.error || 'Failed to delete recurring maintenance');
      optimisticUpdatesRef.current.delete(id);
      invalidateCache();
    } catch (caught) {
      const error = caught as ThrownError;
      setChecks(prev => undoChange(prev, [check], new Set([id]), change));
      optimisticUpdatesRef.current.delete(id);
      log('Error deleting recurring maintenance: ' + error.message);
      throw error;
    }
  }, [userId, checks, invalidateCache, log]);

  // Reads the checks again with realtime: false, and says if that worked.
  // With a realtime subscription they are already up to date.
  const refresh = useCallback(async (): Promise<boolean> => {
    invalidateCache();
    return realtime ? true : fetchChecksOnce();
  }, [invalidateCache, realtime, fetchChecksOnce]);

  return {
    checks,
    loading,
    error, // Only set with realtime: false
    updateCheck,
    deleteCheck,
    bulkDeleteChecks,
    reorderChecksLocal,
    commitReorder,
    rollbackReorder,
    reorderAndCommit,
    toggleCheckStatus,
    toggleMaintenanceMode,
    scheduleMaintenanceWindow,
    cancelScheduledMaintenance,
    setRecurringMaintenance,
    deleteRecurringMaintenance,
    bulkToggleCheckStatus,
    bulkUpdateSettings, // Bulk update settings for multiple checks
    bulkMoveToFolder, // Bulk move checks to a folder (returns previous folders for undo)
    restoreCheckFolders, // Undo a bulk folder move
    manualCheck, // Expose manual check function
    setCheckFolder, // Expose folder mutation (Nano feature)
    debouncedSetCheckFolder, // Debounced version for drag-drop (batches writes)
    flushPendingFolderUpdates, // Flush pending folder updates immediately
    renameFolder, // Expose folder rename (Nano feature)
    deleteFolder, // Expose folder delete (Nano feature)
    refresh, // Expose refresh function for manual cache invalidation
    optimisticUpdates: Array.from(optimisticUpdatesRef.current), // Expose optimistic updates for UI feedback
    folderUpdates: Array.from(folderUpdatesRef.current), // Expose folder-only updates for UI control
    manualChecksInProgress: Array.from(manualChecksInProgressRef.current) // Expose manual checks in progress for UI feedback
  };
} 
