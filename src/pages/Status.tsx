import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '@clerk/clerk-react';
import { useAccount } from '@/AccountProvider';
import { addDoc, collection, deleteDoc, doc, onSnapshot, orderBy, query, updateDoc, where } from 'firebase/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BarChart3, Eye, HelpCircle, MoreVertical, Plus, Settings, Trash2, Edit, Search, Sparkles, Folder, ChevronRight, ChevronDown, Check, Zap, AlertTriangle, Globe, LayoutGrid } from 'lucide-react';
import { PageContainer, PageHeader } from '../components/layout';
import ChecksTableShell from '../components/check/ChecksTableShell';
import {
  Alert,
  AlertTitle,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
  ConfirmationModal,
  DowngradeBanner,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  EmptyState,
  Input,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  GlowCard,
  Switch,
  RadioGroup,
  RadioGroupItem,
  glassClasses,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from '../components/ui';
import { db, storage } from '../firebase';
import { IncidentManagerSheet } from '../components/status';
import { CustomDomainSection } from '../components/status/CustomDomainSection';
import { CUSTOM_DOMAINS_ENABLED } from '../lib/custom-domains';
import { apiClient } from '../api/client';
import { useChecks } from '../hooks/useChecks';
import { usePlan } from '../hooks/usePlan';
import { toast } from 'sonner';
import type { StatusPage, StatusPageDisplay, StatusPageFont, StatusPageLayout, StatusPageVisibility, Website, CustomLayoutConfig } from '../types';
import { buildFolderList, normalizeFolder } from '../lib/folder-utils';
import { getMaxStatusPagesForTier, nextTierWithFlag, nextTierWithMore } from '../lib/subscription';
import { billingPlansHref } from '@/lib/billing-links';

// Server-side render endpoints (functions/src/status-pages.ts → MAX_CHECKS)
// silently trim a status page to its first 50 resolved checks to bound the
// BigQuery scan. Keep this in sync with that constant so the UI can warn
// before any checks get dropped.
const MAX_STATUS_PAGE_CHECKS = 50;

type BrandAssetKind = 'logo' | 'favicon';

const BRAND_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

const BRAND_LIMITS = {
  logo: {
    maxInputBytes: 150 * 1024,
    maxWidth: 400,
    maxHeight: 200,
    accept: 'image/jpeg,image/png',
  },
  favicon: {
    maxInputBytes: 150 * 1024,
    maxWidth: 96,
    maxHeight: 96,
    accept: 'image/png,image/gif,image/x-icon,image/vnd.microsoft.icon',
  },
} as const;

const normalizeBrandColor = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(trimmed)) {
    return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  }
  return trimmed;
};

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const loadImageFromFile = (file: File) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const previewUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(previewUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(previewUrl);
      reject(new Error('Unable to read image.'));
    };
    img.src = previewUrl;
  });

const validateImageDimensions = async (file: File, kind: BrandAssetKind) => {
  const { maxWidth, maxHeight } = BRAND_LIMITS[kind];
  const img = await loadImageFromFile(file);
  if (img.width > maxWidth || img.height > maxHeight) {
    throw new Error(
      `${kind === 'logo' ? 'Logo' : 'Favicon'} must be <= ${maxWidth}x${maxHeight}px.`
    );
  }
};

const hasBrandingSet = (page: StatusPage) => {
  const b = page.branding;
  return !!(b && (b.logoUrl || b.faviconUrl || b.brandColor || b.accentColor || b.font)) || page.showPoweredBy === false;
};

const Status: React.FC = () => {
  const { userId } = useAuth();
  const { accountId, canWrite } = useAccount();
  const log = useCallback((msg: string) => {
    void msg;
  }, []);
  const { tier, statusPageBuilder, customStatusDomain } = usePlan();
  const { checks: rawChecks, loading: checksLoading } = useChecks(accountId, log);
  // Domain-only checks have no uptime data — they make no sense on a status page.
  const checks = useMemo(() => rawChecks.filter((c) => c.type !== 'domain'), [rawChecks]);

  const [statusPages, setStatusPages] = useState<StatusPage[]>([]);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingPage, setEditingPage] = useState<StatusPage | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StatusPage | null>(null);
  const [incidentsPageId, setIncidentsPageId] = useState<string | null>(null);
  const [formName, setFormName] = useState('');
  const [formVisibility, setFormVisibility] = useState<StatusPageVisibility>('private');
  const [formLayout, setFormLayout] = useState<StatusPageLayout>('grid-2');
  const [formGroupByFolder, setFormGroupByFolder] = useState(false);
  const [formCheckIds, setFormCheckIds] = useState<Set<string>>(new Set());
  const [formFolderPaths, setFormFolderPaths] = useState<Set<string>>(new Set());
  const [formLogoUrl, setFormLogoUrl] = useState('');
  const [formFaviconUrl, setFormFaviconUrl] = useState('');
  const [formBrandColor, setFormBrandColor] = useState('');
  const [formAccentColor, setFormAccentColor] = useState('');
  const [formFont, setFormFont] = useState<StatusPageFont>('system');
  const [formCustomLayout, setFormCustomLayout] = useState<CustomLayoutConfig | null>(null);
  const [formShowPoweredBy, setFormShowPoweredBy] = useState(true);
  // Display toggles for the standard layout — all default ON.
  const [formShowOverallStatus, setFormShowOverallStatus] = useState(true);
  const [formShowUptimeStats, setFormShowUptimeStats] = useState(true);
  const [formShowHistory, setFormShowHistory] = useState(true);
  const [formShowResponseTime, setFormShowResponseTime] = useState(true);
  const [logoUploading, setLogoUploading] = useState(false);
  const [faviconUploading, setFaviconUploading] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [domainOpen, setDomainOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Per-tier status-page cap — mirrors TIER_LIMITS[tier].maxStatusPages.
  // Free: 1, Indie: 1, Nano: 5, Pro: 50.
  const maxStatusPages = getMaxStatusPagesForTier(tier);
  const atTierLimit = statusPages.length >= maxStatusPages;
  const atFreeLimit = !statusPageBuilder && atTierLimit;
  // Name the real next tier and its real cap. "Unlimited status pages" was never
  // true — Nano allows 5 — and Indie sees this same upsell at its 1-page cap.
  const nextStatusPageTier = nextTierWithMore(tier, 'maxStatusPages');
  // Cheapest tier that unlocks branding + the custom layout. Indie carries the
  // builder now, so this must not be hardcoded to "Nano".
  const builderTier = nextTierWithFlag(tier, 'statusPageBuilder');
  const builderTierName = builderTier?.name ?? 'Indie';
  const statusPageUpsell = nextStatusPageTier
    ? `Upgrade to ${nextStatusPageTier.name} for up to ${nextStatusPageTier.max} status pages${builderTier ? ' and custom branding' : ''}.`
    : 'You have the highest status-page allowance available.';
  const canCreateStatusPage = !atTierLimit;
  const hasDowngradedPages = statusPages.some((p) => p.disabledReason === 'plan_downgrade');
  // Custom domains (Pro). Every connected domain counts toward the account
  // cap, whatever its state, matching claimStatusPageDomain on the backend.
  const customDomainTier = nextTierWithFlag(tier, 'customStatusDomain');
  const customDomainsUsed = statusPages.filter((p) => !!p.customDomain).length;
  const activeCustomHost = (page: StatusPage) =>
    CUSTOM_DOMAINS_ENABLED && page.customDomain?.status === 'active' ? page.customDomain.hostname : null;
  const publicUrlFor = (page: StatusPage) => {
    const host = activeCustomHost(page);
    return host ? `https://${host}/` : `/status/${page.id}`;
  };
  const renderCustomDomainBadge = (page: StatusPage) => {
    const host = activeCustomHost(page);
    if (!host) return null;
    return (
      <Badge variant="outline" className="gap-1 font-mono text-[10px] px-1.5 py-0 text-muted-foreground max-w-[14rem]" title={host}>
        <Globe className="w-3 h-3 shrink-0" />
        <span className="truncate">{host}</span>
      </Badge>
    );
  };

  useEffect(() => {
    if (!accountId) {
      setStatusPages([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    const q = query(
      collection(db, 'status_pages'),
      where('userId', '==', accountId),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const data = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<StatusPage, 'id'>),
        }));
        setStatusPages(data);
        setLoading(false);
      },
      (error) => {
        console.error('[Status] Failed to load status pages:', error);
        toast.error('Failed to load status pages');
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, [accountId]);

  const sortedChecks = useMemo(() => {
    return [...checks].sort((a: Website, b: Website) => a.name.localeCompare(b.name));
  }, [checks]);

  const filteredChecks = useMemo(() => {
    if (!searchQuery.trim()) {
      return sortedChecks;
    }
    const query = searchQuery.toLowerCase().trim();
    return sortedChecks.filter((check) => 
      check.name.toLowerCase().includes(query) || 
      check.url.toLowerCase().includes(query)
    );
  }, [sortedChecks, searchQuery]);

  const hasFolders = useMemo(
    () => checks.some((check) => (check.folder ?? '').trim().length > 0),
    [checks]
  );

  // Build folder structure for the selection UI
  const folderList = useMemo(() => buildFolderList(checks), [checks]);

  // Get checks that don't belong to any folder (root level)
  const rootChecks = useMemo(
    () => checks.filter((check) => !normalizeFolder(check.folder)),
    [checks]
  );

  // Calculate resolved check IDs (individual checks + checks from selected folders)
  // This resolves folder selections to explicit check IDs at save time
  // Each folder selection only includes its direct checks, not subfolder checks
  const resolvedCheckIds = useMemo(() => {
    const selectedCheckIds = new Set(formCheckIds);
    // Add checks from selected folders (exact match only — subfolders are independent)
    for (const folderPath of formFolderPaths) {
      for (const check of checks) {
        if (normalizeFolder(check.folder) === folderPath) {
          selectedCheckIds.add(check.id);
        }
      }
    }
    return selectedCheckIds;
  }, [formCheckIds, formFolderPaths, checks]);

  const totalSelectedCount = resolvedCheckIds.size;
  const isOverCheckLimit = totalSelectedCount > MAX_STATUS_PAGE_CHECKS;
  const checksOverLimitBy = totalSelectedCount - MAX_STATUS_PAGE_CHECKS;

  const openCreate = useCallback(() => {
    setEditingPage(null);
    setFormName('');
    setFormVisibility('private');
    setFormLayout('grid-2');
    setFormGroupByFolder(hasFolders);
    setFormCheckIds(new Set());
    setFormFolderPaths(new Set());
    setFormLogoUrl('');
    setFormFaviconUrl('');
    setFormBrandColor('');
    setFormAccentColor('');
    setFormFont('system');
    setFormCustomLayout(null);
    setFormShowPoweredBy(true);
    setFormShowOverallStatus(true);
    setFormShowUptimeStats(true);
    setFormShowHistory(true);
    setFormShowResponseTime(true);
    setShowErrors(false);
    setAppearanceOpen(false);
    setDomainOpen(false);
    setSearchQuery('');
    setFormOpen(true);
  }, [hasFolders]);

  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const state = location.state as { intent?: string } | null;
    if (state?.intent === 'create-status-page') {
      openCreate();
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location, navigate, openCreate]);

  const openEdit = (page: StatusPage) => {
    setEditingPage(page);
    setFormName(page.name);
    setFormVisibility(page.visibility);
    setFormLayout(page.layout ?? 'grid-2');
    setFormGroupByFolder(page.groupByFolder ?? false);
    setFormCheckIds(new Set(page.checkIds || []));
    setFormFolderPaths(new Set(page.folderPaths || []));
    setFormLogoUrl(page.branding?.logoUrl ?? '');
    setFormFaviconUrl(page.branding?.faviconUrl ?? '');
    setFormBrandColor(page.branding?.brandColor ?? '');
    setFormAccentColor(page.branding?.accentColor ?? '');
    setFormFont((page.branding?.font ?? 'system') as StatusPageFont);
    setFormCustomLayout(page.customLayout ?? null);
    setFormShowPoweredBy(page.showPoweredBy !== false);
    setFormShowOverallStatus(page.display?.showOverallStatus !== false);
    setFormShowUptimeStats(page.display?.showUptimeStats !== false);
    setFormShowHistory(page.display?.showHistory !== false);
    setFormShowResponseTime(page.display?.showResponseTime !== false);
    setShowErrors(false);
    setAppearanceOpen(hasBrandingSet(page));
    setSearchQuery('');
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditingPage(null);
    setShowErrors(false);
    setAppearanceOpen(false);
    setDomainOpen(false);
  };

  const toggleCheck = (checkId: string) => {
    setFormCheckIds((prev) => {
      const next = new Set(prev);
      if (next.has(checkId)) {
        next.delete(checkId);
      } else {
        next.add(checkId);
      }
      return next;
    });
  };

  const toggleFolder = (folderPath: string) => {
    setFormFolderPaths((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) {
        next.delete(folderPath);
        // Also deselect any subfolders
        for (const f of folderList) {
          if (f.parentPath === folderPath) next.delete(f.path);
        }
      } else {
        next.add(folderPath);
        // Also select any subfolders
        for (const f of folderList) {
          if (f.parentPath === folderPath) next.add(f.path);
        }
      }
      return next;
    });
  };

  // Check if a check is included via folder selection
  const isCheckIncludedViaFolder = useCallback((checkId: string) => {
    const check = checks.find((c) => c.id === checkId);
    if (!check || !check.folder) return false;
    const checkFolder = normalizeFolder(check.folder);
    if (!checkFolder) return false;
    return formFolderPaths.has(checkFolder);
  }, [checks, formFolderPaths]);

  // Get counts for each folder (including nested checks)
  const getFolderCheckCount = useCallback((folderPath: string) => {
    return checks.filter((check) => normalizeFolder(check.folder) === folderPath).length;
  }, [checks]);

  const handleSave = async () => {
    if (!accountId) {
      toast.error('You must be signed in to save status pages.');
      return;
    }
    if (logoUploading || faviconUploading) {
      toast.error('Wait for uploads to finish before saving.');
      return;
    }

    const trimmedName = formName.trim();
    // Checks are required to create a page. Existing pages whose checks were
    // since deleted must still be able to save other settings.
    if (trimmedName.length < 2 || (!editingPage && totalSelectedCount === 0)) {
      setShowErrors(true);
      return;
    }

    if (isOverCheckLimit) {
      toast.error(`A status page can show at most ${MAX_STATUS_PAGE_CHECKS} checks. Remove ${checksOverLimitBy} to save.`);
      return;
    }

    setSaving(true);
    const now = Date.now();
    const logoUrl = formLogoUrl.trim();
    const faviconUrl = formFaviconUrl.trim();
    const brandColor = normalizeBrandColor(formBrandColor);
    const accentColor = normalizeBrandColor(formAccentColor);
    const branding = {
      logoUrl: logoUrl.length > 0 ? logoUrl : null,
      faviconUrl: faviconUrl.length > 0 ? faviconUrl : null,
      brandColor: brandColor || null,
      accentColor: accentColor || null,
      font: formFont !== 'system' ? formFont : null,
    };
    const hasBranding = Object.values(branding).some((value) => Boolean(value));

    // Tier gate: tiers without `statusPageBuilder` (today: Free) cannot persist
    // branding or a custom layout — strip these fields client-side to match the
    // intent of TIER_LIMITS[tier].statusPageBuilder. The effective layout for an
    // unentitled tier collapses to the simplest preset ('grid-2'), which is the
    // same fallback `stripStatusPageBranding` applies on downgrade.
    //
    // TODO(phase-D): mirror this enforcement server-side. Today saves go
    // through raw Firestore writes (addDoc/updateDoc) — the firestore.rules
    // permit any authenticated owner to write branding + customLayout
    // regardless of plan, so a determined free user could bypass this UI gate
    // via the client SDK. Fix by either (a) moving the save through a
    // `saveStatusPage` callable that checks tier, or (b) tightening
    // firestore.rules against a plan claim.
    const effectiveBranding = statusPageBuilder ? branding : null;
    const effectiveLayout: StatusPageLayout = statusPageBuilder ? formLayout : (formLayout === 'custom' ? 'grid-2' : formLayout);
    const effectiveCustomLayout = statusPageBuilder && effectiveLayout === 'custom' ? formCustomLayout : null;

    // Store individual check selections + folder paths separately
    // The backend dynamically resolves folder paths to include current folder contents
    const display: StatusPageDisplay = {
      showOverallStatus: formShowOverallStatus,
      showUptimeStats: formShowUptimeStats,
      showHistory: formShowHistory,
      showResponseTime: formShowResponseTime,
    };

    const payload = {
      name: trimmedName,
      visibility: formVisibility,
      checkIds: Array.from(formCheckIds),
      folderPaths: Array.from(formFolderPaths),
      layout: effectiveLayout,
      groupByFolder: formGroupByFolder,
      branding: statusPageBuilder && hasBranding ? effectiveBranding : null,
      customLayout: effectiveCustomLayout,
      display,
      showPoweredBy: formShowPoweredBy,
      updatedAt: now,
    };

    try {
      if (editingPage) {
        await updateDoc(doc(db, 'status_pages', editingPage.id), payload);
        if (effectiveLayout === 'custom' && editingPage.layout !== 'custom') {
          // Just switched to a custom layout: go design it.
          setFormOpen(false);
          setEditingPage(null);
          toast.success('Status page updated. Add your widgets.');
          navigate(`/status/${editingPage.id}?edit=1`);
          return;
        }
        toast.success('Status page updated.');
      } else {
        const created = await addDoc(collection(db, 'status_pages'), {
          ...payload,
          userId: accountId,
          createdAt: now,
        });
        setFormOpen(false);
        setEditingPage(null);
        if (effectiveLayout === 'custom') {
          // A custom page starts empty: go straight to its layout editor.
          toast.success('Status page created. Add your first widgets.');
          navigate(`/status/${created.id}?edit=1`);
        } else {
          toast.success('Status page created.', {
            action: { label: 'View page', onClick: () => window.open(`/status/${created.id}`, '_blank', 'noopener') },
          });
        }
        return;
      }
      setFormOpen(false);
      setEditingPage(null);
    } catch (error) {
      console.error('[Status] Failed to save status page:', error);
      toast.error('Failed to save status page');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      // A page with a custom domain must release it first: the rules refuse
      // to delete a page that still carries customDomain.
      if (deleteTarget.customDomain) {
        const released = await apiClient.releaseStatusPageDomain(deleteTarget.id);
        if (!released.success) {
          toast.error(released.error ?? 'Failed to remove the custom domain');
          return;
        }
      }
      await deleteDoc(doc(db, 'status_pages', deleteTarget.id));
      toast.success('Status page deleted.');
    } catch (error) {
      console.error('[Status] Failed to delete status page:', error);
      toast.error('Failed to delete status page');
    } finally {
      setDeleteTarget(null);
    }
  };

  const hasRows = !loading && statusPages.length > 0;

  // Checks a page shows: explicit picks plus the current contents of its folders.
  const pageCheckCount = (page: StatusPage) => {
    const ids = new Set(page.checkIds ?? []);
    const folders = new Set(page.folderPaths ?? []);
    if (folders.size > 0) {
      for (const check of checks) {
        const folder = normalizeFolder(check.folder);
        if (folder && folders.has(folder)) ids.add(check.id);
      }
    }
    return ids.size;
  };
  const renderCheckCount = (page: StatusPage) => {
    const count = pageCheckCount(page);
    return `${count} ${count === 1 ? 'check' : 'checks'}`;
  };

  // Incidents: the sheet manages one page at a time.
  const incidentsPage = incidentsPageId ? statusPages.find((p) => p.id === incidentsPageId) ?? null : null;
  const incidentsPageChecks = useMemo(() => {
    if (!incidentsPage) return [];
    const ids = new Set(incidentsPage.checkIds ?? []);
    const folders = new Set(incidentsPage.folderPaths ?? []);
    return checks
      .filter((check) => {
        if (ids.has(check.id)) return true;
        const folder = normalizeFolder(check.folder);
        return folder !== null && folders.has(folder);
      })
      .map((check) => ({ id: check.id, name: check.name }));
  }, [incidentsPage, checks]);
  const renderOpenIncidentBadge = (page: StatusPage) => {
    const openCount = (page.incidents ?? []).filter((incident) => incident.status !== 'resolved').length;
    if (openCount === 0) return null;
    return (
      <button
        type="button"
        onClick={() => setIncidentsPageId(page.id)}
        className="shrink-0 cursor-pointer"
        aria-label="Manage open incidents"
      >
        <Badge variant="destructive" className="text-[10px] px-1.5 py-0">
          {openCount === 1 ? 'Open incident' : `${openCount} open incidents`}
        </Badge>
      </button>
    );
  };
  const mobileEmptyState = loading ? (
    <EmptyState
      variant="loading"
      title="Loading status pages"
      description="Fetching your status pages."
    />
  ) : (
    <EmptyState
      variant="empty"
      icon={HelpCircle}
      title="No status pages yet"
      description="Create a status page to share live uptime for selected checks."
      action={{ label: 'Create Status Page', onClick: openCreate }}
    />
  );
  const mobileList = !hasRows ? (
    mobileEmptyState
  ) : (
    <div className="space-y-2">
      {statusPages.map((page) => (
        <GlowCard key={page.id} className="p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <div className="font-medium text-sm text-foreground truncate">{page.name}</div>
                {renderOpenIncidentBadge(page)}
                {renderCustomDomainBadge(page)}
                <Badge variant={page.visibility === 'public' ? 'default' : 'secondary'}>
                  {page.visibility === 'public' ? 'Public' : 'Private'}
                </Badge>
              </div>
              <div className="text-xs text-muted-foreground mt-1">
                {renderCheckCount(page)}
              </div>
            </div>
            <div className="flex items-center gap-0.5 shrink-0">
              <Button asChild variant="ghost" size="icon" aria-label="View status page">
                <a href={publicUrlFor(page)} target="_blank" rel="noopener noreferrer">
                  <Eye className="w-4 h-4" />
                </a>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    icon={<MoreVertical className="w-4 h-4" />}
                    size="sm"
                    variant="ghost"
                    aria-label="More actions"
                    aria-haspopup="menu"
                    className="text-muted-foreground hover:text-primary hover:bg-primary/10 pointer-events-auto p-1 transition-colors cursor-pointer"
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className={`${glassClasses} z-[55]`}>
                  <DropdownMenuItem
                    onClick={() => setIncidentsPageId(page.id)}
                    className="cursor-pointer font-mono"
                  >
                    <AlertTriangle className="w-3 h-3" />
                    <span className="ml-2">Incidents</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => openEdit(page)}
                    className="cursor-pointer font-mono"
                  >
                    <Settings className="w-3 h-3" />
                    <span className="ml-2">Settings</span>
                  </DropdownMenuItem>
                  {page.layout === 'custom' && canWrite && (
                    <DropdownMenuItem
                      onClick={() => navigate(`/status/${page.id}?edit=1`)}
                      className="cursor-pointer font-mono"
                    >
                      <LayoutGrid className="w-3 h-3" />
                      <span className="ml-2">Edit layout</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => setDeleteTarget(page)}
                    className="cursor-pointer font-mono text-destructive focus:text-destructive"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span className="ml-2">Delete</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </GlowCard>
      ))}
      {atFreeLimit && (
        <GlowCard className="p-4 bg-primary/5">
          <div className="flex items-start gap-3">
            <div className="flex items-center justify-center w-8 h-8 rounded-full bg-primary/10 shrink-0">
              <Sparkles className="w-4 h-4 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-foreground">Want more status pages?</p>
              <p className="text-xs text-muted-foreground mt-0.5 mb-3">
                {statusPageUpsell}
              </p>
              <Button asChild size="sm" className="cursor-pointer gap-1.5">
                <Link to={billingPlansHref(nextStatusPageTier?.tier ?? 'nano')}>
                  <Sparkles className="w-3.5 h-3.5" />
                  Upgrade to {nextStatusPageTier?.name ?? 'Nano'}
                </Link>
              </Button>
            </div>
          </div>
        </GlowCard>
      )}
    </div>
  );
  // <input type="color"> requires a literal #RRGGBB; CSS vars aren't valid
  // here. These hex strings are user-facing defaults for the status-page
  // brand picker, not app theme — they live outside the style.css token
  // system on purpose.
  const normalizedBrandColor = normalizeBrandColor(formBrandColor);
  const brandColorPreview =
    normalizedBrandColor && normalizedBrandColor.startsWith('#') ? normalizedBrandColor : '#000000';
  const normalizedAccentColor = normalizeBrandColor(formAccentColor);
  const accentColorPreview =
    normalizedAccentColor && normalizedAccentColor.startsWith('#') ? normalizedAccentColor : '#000000';
  const isUploading = logoUploading || faviconUploading;
  const brandingDisabled = !statusPageBuilder;
  const handleBrandUpload = async (kind: BrandAssetKind, file: File) => {
    if (!userId) {
      toast.error('You must be signed in to upload assets.');
      return;
    }

    const limits = BRAND_LIMITS[kind];
    if (!limits.accept.split(',').includes(file.type)) {
      toast.error(`Unsupported file type for ${kind}.`);
      return;
    }
    if (file.size > limits.maxInputBytes) {
      toast.error(`File too large. Max ${formatBytes(limits.maxInputBytes)} for ${kind}.`);
      return;
    }

    if (kind === 'logo') setLogoUploading(true); else setFaviconUploading(true);
    try {
      await validateImageDimensions(file, kind);
      // From the validated content type, not the file name: storage.rules
      // only takes a short alphanumeric extension, and a name may have none.
      const extension = BRAND_EXTENSIONS[file.type] ?? 'png';
      const path = [
        'status-branding',
        userId,
        editingPage?.id ?? 'draft',
        `${kind}-${Date.now()}.${extension}`,
      ].join('/');
      const storageRef = ref(storage, path);
      await uploadBytes(storageRef, file, {
        contentType: file.type,
        cacheControl: 'public,max-age=31536000',
      });
      const downloadUrl = await getDownloadURL(storageRef);
      if (kind === 'logo') {
        setFormLogoUrl(downloadUrl);
      } else {
        setFormFaviconUrl(downloadUrl);
      }
      toast.success(`${kind === 'logo' ? 'Logo' : 'Favicon'} uploaded.`);
    } catch (error) {
      console.error('[Status] Upload failed:', error);
      const message = error instanceof Error ? error.message : `Failed to upload ${kind}.`;
      toast.error(message);
    } finally {
      if (kind === 'logo') setLogoUploading(false); else setFaviconUploading(false);
    }
  };

  const handleBrandDrop = (kind: BrandAssetKind) => (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void handleBrandUpload(kind, file);
    }
  };

  return (
    <PageContainer>
      <PageHeader
        title="Status Pages"
        description="Create shareable status pages with live check updates"
        icon={BarChart3}
        actions={(
          <div className="flex items-center gap-2">
            <Button
              onClick={openCreate}
              className="gap-2 cursor-pointer"
              disabled={!canWrite || !canCreateStatusPage}
              title={!canWrite ? "Viewers can't make changes" : !canCreateStatusPage ? statusPageUpsell : undefined}
            >
              <Plus className="w-4 h-4" />
              <span className="hidden sm:inline">New Status Page</span>
            </Button>
          </div>
        )}
      />

      <div className="flex-1 p-2 sm:p-4 md:p-6 min-h-0 space-y-4">
        {hasDowngradedPages && (
          <DowngradeBanner message={`Some status pages were disabled after downgrading — your plan includes ${maxStatusPages}. Upgrade to re-enable the rest.`} />
        )}
        <ChecksTableShell
          minWidthClassName="min-w-0"
          hasRows={hasRows}
          mobile={mobileList}
          emptyState={loading ? (
            <EmptyState
              variant="loading"
              title="Loading status pages"
              description="Fetching your status pages."
            />
          ) : (
            <EmptyState
              variant="empty"
              icon={HelpCircle}
              title="No status pages yet"
              description="Create a status page to share live uptime for selected checks."
              action={{ label: 'Create Status Page', onClick: openCreate }}
            />
          )}
          table={(
            <Table>
              <TableHeader className="bg-muted border-b">
                <TableRow>
                  <TableHead className="px-4 py-4 text-left">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      Name
                    </div>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left w-24">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      Checks
                    </div>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left w-28">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      Visibility
                    </div>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-center w-16">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      View
                    </div>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-center w-16">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      Actions
                    </div>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="divide-y divide-border">
                {statusPages.map((page) => (
                  <TableRow key={page.id} className="group">
                    <TableCell className="px-4 py-4 max-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="font-medium text-sm text-foreground truncate">
                          {page.name}
                        </div>
                        {renderOpenIncidentBadge(page)}
                        {renderCustomDomainBadge(page)}
                      </div>
                    </TableCell>
                    <TableCell className="px-4 py-4">
                      <div className="text-sm text-muted-foreground">
                        {renderCheckCount(page)}
                      </div>
                    </TableCell>
                    <TableCell className="px-4 py-4">
                      <Badge variant={page.visibility === 'public' ? 'default' : 'secondary'}>
                        {page.visibility === 'public' ? 'Public' : 'Private'}
                      </Badge>
                    </TableCell>
                    <TableCell className="px-4 py-4 text-center">
                      <Button asChild variant="ghost" size="icon" aria-label="View status page">
                        <a href={publicUrlFor(page)} target="_blank" rel="noopener noreferrer">
                          <Eye className="w-4 h-4" />
                        </a>
                      </Button>
                    </TableCell>
                    <TableCell className="px-4 py-4">
                      <div className="flex items-center justify-center">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <IconButton
                              icon={<MoreVertical className="w-4 h-4" />}
                              size="sm"
                              variant="ghost"
                              aria-label="More actions"
                              aria-haspopup="menu"
                              className="text-muted-foreground hover:text-primary hover:bg-primary/10 pointer-events-auto p-1 transition-colors cursor-pointer"
                            />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className={`${glassClasses} z-[55]`}>
                            <DropdownMenuItem
                              onClick={() => setIncidentsPageId(page.id)}
                              className="cursor-pointer font-mono"
                            >
                              <AlertTriangle className="w-3 h-3" />
                              <span className="ml-2">Incidents</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => openEdit(page)}
                              className="cursor-pointer font-mono"
                            >
                              <Settings className="w-3 h-3" />
                              <span className="ml-2">Settings</span>
                            </DropdownMenuItem>
                            {page.layout === 'custom' && canWrite && (
                              <DropdownMenuItem
                                onClick={() => navigate(`/status/${page.id}?edit=1`)}
                                className="cursor-pointer font-mono"
                              >
                                <LayoutGrid className="w-3 h-3" />
                                <span className="ml-2">Edit layout</span>
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onClick={() => setDeleteTarget(page)}
                              className="cursor-pointer font-mono text-destructive focus:text-destructive"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span className="ml-2">Delete</span>
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {/* Upgrade row for free users at limit */}
                {atFreeLimit && (
                  <TableRow className="bg-primary/5 hover:bg-primary/10 transition-colors">
                    <TableCell colSpan={5} className="px-4 py-5">
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3">
                          <div className="flex items-center justify-center w-8 h-8 rounded-full bg-primary/10">
                            <Sparkles className="w-4 h-4 text-primary" />
                          </div>
                          <div>
                            <p className="text-sm font-medium text-foreground">
                              Want more status pages?
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {statusPageUpsell}
                            </p>
                          </div>
                        </div>
                        <Button asChild size="sm" className="shrink-0 cursor-pointer gap-1.5">
                          <Link to={billingPlansHref(nextStatusPageTier?.tier ?? 'nano')}>
                            <Sparkles className="w-3.5 h-3.5" />
                            Upgrade to {nextStatusPageTier?.name ?? 'Nano'}
                          </Link>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
        />
      </div>

      <Sheet open={formOpen} onOpenChange={(open) => (open ? setFormOpen(true) : closeForm())}>
        <SheetContent side="right" className="w-full max-w-full sm:max-w-lg md:max-w-xl p-0 gap-0 overflow-hidden">
          <SheetTitle className="sr-only">{editingPage ? 'Edit Status Page' : 'New Status Page'}</SheetTitle>
          <ScrollArea className="flex-1 min-h-0 [&_[data-slot=scroll-viewport]]:!overflow-x-hidden [&_[data-slot=scroll-viewport]>div]:!block [&_[data-slot=scroll-viewport]>div]:!w-full">
            <div className="p-7 sm:p-8 min-w-0">
              {/* Header */}
              <div className="flex items-center gap-3 mb-8">
                <div className="flex items-center justify-center w-8 h-8 rounded-xl bg-primary/10">
                  {editingPage ? (
                    <Edit className="w-4 h-4 text-primary" />
                  ) : (
                    <Plus className="w-4 h-4 text-primary" />
                  )}
                </div>
                <div>
                  <h2 className="text-lg font-semibold tracking-tight">
                    {editingPage ? 'Edit Status Page' : 'New Status Page'}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {editingPage ? 'Update your status page configuration' : 'Share uptime with your users'}
                  </p>
                </div>
              </div>

              <div className="space-y-6">
                {/* ── Essential Fields ── */}
                <div className="space-y-4">
                  <div>
                    <Label htmlFor="status-page-name" className="text-xs font-medium text-muted-foreground">Name</Label>
                    <Input
                      id="status-page-name"
                      value={formName}
                      onChange={(event) => setFormName(event.target.value)}
                      placeholder="Production Status"
                      className="h-10 text-sm mt-1.5"
                      aria-invalid={showErrors && formName.trim().length < 2}
                      autoFocus
                    />
                    {showErrors && formName.trim().length < 2 && (
                      <p className="text-xs text-destructive mt-1.5">Give the page a name (at least 2 characters).</p>
                    )}
                  </div>

                  <div>
                    <Label className="text-xs font-medium text-muted-foreground">Who can see it</Label>
                    <RadioGroup
                      value={formVisibility}
                      onValueChange={(value) => setFormVisibility(value as StatusPageVisibility)}
                      className="grid grid-cols-2 gap-2 mt-1.5"
                    >
                      {[
                        { id: 'public', label: 'Public', desc: 'Anyone with the link' },
                        { id: 'private', label: 'Private', desc: 'Only you and your team' },
                      ].map((opt) => (
                        <label
                          key={opt.id}
                          htmlFor={`status-visibility-${opt.id}`}
                          className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
                            formVisibility === opt.id ? 'bg-primary/5 border-primary/30' : 'border-border/40 hover:bg-muted/30'
                          }`}
                        >
                          <RadioGroupItem id={`status-visibility-${opt.id}`} value={opt.id} className="mt-0.5" />
                          <div>
                            <div className="text-xs font-medium">{opt.label}</div>
                            <div className="text-[10px] text-muted-foreground">{opt.desc}</div>
                          </div>
                        </label>
                      ))}
                    </RadioGroup>
                    {CUSTOM_DOMAINS_ENABLED && formVisibility === 'private' && editingPage?.customDomain && (
                      <p className="text-xs text-warning mt-1.5">
                        {editingPage.customDomain.hostname} will show "not available" until the page is public again.
                      </p>
                    )}
                  </div>
                </div>

                {/* ── Checks ── */}
                <section className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                      <Folder className="w-3.5 h-3.5" />
                      Checks on this page
                      {totalSelectedCount > 0 && (
                        <Badge
                          variant={isOverCheckLimit ? 'destructive' : 'secondary'}
                          className="text-[10px] px-1.5 py-0 ml-1"
                        >
                          {totalSelectedCount}{isOverCheckLimit ? `/${MAX_STATUS_PAGE_CHECKS}` : ''}
                        </Badge>
                      )}
                    </div>
                  </div>
                  {showErrors && !editingPage && totalSelectedCount === 0 && (
                    <p className="text-xs text-destructive">Pick at least one check or folder to show on the page.</p>
                  )}
                  <div className={`rounded-xl bg-muted/20 border p-4 space-y-3 ${showErrors && !editingPage && totalSelectedCount === 0 ? 'border-destructive/50' : 'border-border/30'}`}>
                      {isOverCheckLimit && (
                        <Alert variant="destructive">
                          <AlertTriangle />
                          <AlertTitle>Too many checks selected</AlertTitle>
                          <AlertDescription>
                            A status page can display at most {MAX_STATUS_PAGE_CHECKS} checks. You've
                            selected {totalSelectedCount}{' '}
                            {totalSelectedCount === 1 ? 'check' : 'checks'} (individually or via folders).
                            Remove {checksOverLimitBy} to save — otherwise the extra{' '}
                            {checksOverLimitBy === 1 ? 'check' : 'checks'} would be dropped from the page.
                          </AlertDescription>
                        </Alert>
                      )}
                      <div className="relative">
                        <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                        <Input
                          type="text"
                          placeholder="Search checks..."
                          aria-label="Search checks"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          className="pl-10 h-8 text-xs"
                        />
                      </div>
                      {(formCheckIds.size > 0 || formFolderPaths.size > 0) && (
                        <div className="flex items-center justify-between px-1">
                          <span className="text-[11px] text-muted-foreground">
                            {totalSelectedCount} {totalSelectedCount === 1 ? 'check' : 'checks'} selected
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setFormCheckIds(new Set());
                              setFormFolderPaths(new Set());
                            }}
                            className="text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                          >
                            Uncheck all
                          </button>
                        </div>
                      )}
                      <ScrollArea className="h-64 rounded-lg border border-border/30">
                        <div className="p-2 space-y-1">
                          {checksLoading ? (
                            <div className="text-xs text-muted-foreground p-2">Loading checks...</div>
                          ) : checks.length === 0 ? (
                            <div className="text-xs text-muted-foreground p-2">No checks available yet.</div>
                          ) : searchQuery.trim() ? (
                            filteredChecks.length === 0 ? (
                              <div className="text-xs text-muted-foreground p-2">No checks match your search.</div>
                            ) : (
                              filteredChecks.map((check) => {
                                const includedViaFolder = isCheckIncludedViaFolder(check.id);
                                return (
                                  <label
                                    key={check.id}
                                    className={`flex items-start gap-2 rounded-md px-2 py-1.5 cursor-pointer transition-colors ${
                                      includedViaFolder ? 'bg-primary/5' : 'hover:bg-muted/40'
                                    }`}
                                  >
                                    <Checkbox
                                      checked={formCheckIds.has(check.id) || includedViaFolder}
                                      onCheckedChange={() => toggleCheck(check.id)}
                                      disabled={includedViaFolder}
                                      className="mt-0.5"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5">
                                        <span className="text-xs font-medium truncate">{check.name}</span>
                                        {includedViaFolder && (
                                          <Badge variant="secondary" className="text-[10px] px-1 py-0">via folder</Badge>
                                        )}
                                      </div>
                                      <div className="text-[10px] text-muted-foreground font-mono truncate">{check.url}</div>
                                    </div>
                                  </label>
                                );
                              })
                            )
                          ) : (
                            <>
                              {folderList.length > 0 && (
                                <div className="space-y-0.5">
                                  <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider px-2 pb-1">Folders</div>
                                  {folderList
                                    .filter((folder) => folder.depth === 1)
                                    .map((folder) => {
                                      const checkCount = getFolderCheckCount(folder.path);
                                      const isSelected = formFolderPaths.has(folder.path);
                                      const subfolders = folderList.filter((f) => f.parentPath === folder.path);
                                      return (
                                        <div key={folder.path}>
                                          <label className={`flex items-center gap-2 rounded-md px-2 py-1.5 cursor-pointer transition-colors ${isSelected ? 'bg-primary/5' : 'hover:bg-muted/40'}`}>
                                            <Checkbox checked={isSelected} onCheckedChange={() => toggleFolder(folder.path)} />
                                            <Folder className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                                            <span className="text-xs font-medium flex-1">{folder.name}</span>
                                            <span className="text-[10px] text-muted-foreground">{checkCount}</span>
                                          </label>
                                          {subfolders.length > 0 && (
                                            <div className="ml-5 space-y-0.5">
                                              {subfolders.map((subfolder) => {
                                                const subCheckCount = getFolderCheckCount(subfolder.path);
                                                const isSubSelected = formFolderPaths.has(subfolder.path);
                                                return (
                                                  <label key={subfolder.path} className={`flex items-center gap-2 rounded-md px-2 py-1.5 cursor-pointer transition-colors ${isSubSelected ? 'bg-primary/5' : 'hover:bg-muted/40'}`}>
                                                    <Checkbox checked={isSubSelected} onCheckedChange={() => toggleFolder(subfolder.path)} />
                                                    <ChevronRight className="w-2.5 h-2.5 text-muted-foreground/50 shrink-0" />
                                                    <Folder className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                                                    <span className="text-xs font-medium flex-1">{subfolder.name}</span>
                                                    <span className="text-[10px] text-muted-foreground">{subCheckCount}</span>
                                                  </label>
                                                );
                                              })}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                </div>
                              )}
                              {folderList.length > 0 && (rootChecks.length > 0 || checks.some((c) => c.folder && !formFolderPaths.has(normalizeFolder(c.folder) ?? ''))) && (
                                <div className="border-t border-border/30 my-2" />
                              )}
                              <div className="space-y-0.5">
                                {(folderList.length > 0 || rootChecks.length > 0) && (
                                  <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider px-2 pb-1">
                                    {folderList.length > 0 ? 'Individual Checks' : 'Checks'}
                                  </div>
                                )}
                                {sortedChecks.map((check) => {
                                  const includedViaFolder = isCheckIncludedViaFolder(check.id);
                                  return (
                                    <label
                                      key={check.id}
                                      className={`flex items-start gap-2 rounded-md px-2 py-1.5 cursor-pointer transition-colors ${
                                        includedViaFolder ? 'bg-primary/5 opacity-60' : 'hover:bg-muted/40'
                                      }`}
                                    >
                                      <Checkbox
                                        checked={formCheckIds.has(check.id) || includedViaFolder}
                                        onCheckedChange={() => toggleCheck(check.id)}
                                        disabled={includedViaFolder}
                                        className="mt-0.5"
                                      />
                                      <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-1.5">
                                          <span className="text-xs font-medium truncate">{check.name}</span>
                                          {includedViaFolder && (
                                            <Badge variant="secondary" className="text-[10px] px-1 py-0">via folder</Badge>
                                          )}
                                        </div>
                                        <div className="text-[10px] text-muted-foreground font-mono truncate">{check.url}</div>
                                      </div>
                                    </label>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </div>
                      </ScrollArea>
                  </div>
                </section>

                {/* ── Layout ── */}
                <section className="space-y-4">
                    <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-3">
                      <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Layout</div>
                      <RadioGroup
                        value={formLayout}
                        onValueChange={(value) => setFormLayout(value as StatusPageLayout)}
                        className="gap-1.5"
                      >
                        {[
                          { id: 'grid-2', label: '2-column grid', desc: 'Full width (default)' },
                          { id: 'grid-3', label: '3-column grid', desc: 'Full width, denser' },
                          { id: 'single-5xl', label: 'Single column', desc: 'Centered, max 5xl' },
                        ].map((opt) => (
                          <label
                            key={opt.id}
                            htmlFor={`status-layout-${opt.id}`}
                            className={`flex items-center gap-3 rounded-lg px-3 py-2 cursor-pointer transition-colors ${
                              formLayout === opt.id ? 'bg-primary/5 border border-primary/30' : 'hover:bg-muted/30 border border-transparent'
                            }`}
                          >
                            <RadioGroupItem id={`status-layout-${opt.id}`} value={opt.id} />
                            <div>
                              <div className="text-xs font-medium">{opt.label}</div>
                              <div className="text-[10px] text-muted-foreground">{opt.desc}</div>
                            </div>
                          </label>
                        ))}
                        <div
                          className={`flex items-center gap-3 rounded-lg border px-3 py-2 transition-colors ${
                            statusPageBuilder
                              ? `cursor-pointer ${formLayout === 'custom' ? 'bg-primary/5 border-primary/30' : 'border-tier-indie/40 hover:border-tier-indie/60'}`
                              : 'border-tier-indie/30'
                          }`}
                        >
                          <label
                            htmlFor={statusPageBuilder ? "status-layout-custom" : undefined}
                            className={`flex items-center gap-3 flex-1 ${statusPageBuilder ? 'cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}
                            onClick={statusPageBuilder ? undefined : (e) => e.preventDefault()}
                          >
                            <RadioGroupItem id="status-layout-custom" value="custom" disabled={!statusPageBuilder} />
                            <div className="flex-1">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-medium">Custom</span>
                                <Badge variant="secondary" className="text-[10px] px-1.5 py-0 uppercase tracking-wide bg-tier-indie/15 text-tier-indie">
                                  {builderTierName}
                                </Badge>
                              </div>
                              <div className="text-[10px] text-muted-foreground">
                                Place widgets yourself. The editor opens on the page after you save.
                              </div>
                            </div>
                          </label>
                          {!statusPageBuilder && (
                            <Button asChild size="sm" className="cursor-pointer shrink-0 h-7 text-xs">
                              <Link to={billingPlansHref(builderTier?.tier ?? 'indie')}>Upgrade</Link>
                            </Button>
                          )}
                        </div>
                      </RadioGroup>
                      {editingPage && editingPage.layout !== 'custom' && formLayout === 'custom' && (
                        <p className="text-[10px] text-muted-foreground">
                          The layout editor opens after you save.
                        </p>
                      )}
                    </div>

                    {/* Grid options and display toggles only apply to the preset layouts. */}
                    {formLayout !== 'custom' && (
                    <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-4">
                      <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Display</div>
                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0">
                          <div className="text-xs font-medium">Group by folder</div>
                          <div className="text-[10px] text-muted-foreground">Group checks under folder names on the public page</div>
                        </div>
                        <Switch
                          checked={formGroupByFolder}
                          onCheckedChange={setFormGroupByFolder}
                        />
                      </div>
                      {[
                        {
                          label: 'Overall status banner',
                          desc: '"All systems operational" summary at the top',
                          checked: formShowOverallStatus,
                          onChange: setFormShowOverallStatus,
                        },
                        {
                          label: 'Uptime stats',
                          desc: 'Aggregate uptime % and "days since last incident"',
                          checked: formShowUptimeStats,
                          onChange: setFormShowUptimeStats,
                        },
                        {
                          label: 'Uptime history',
                          desc: '90-day history bars on each check',
                          checked: formShowHistory,
                          onChange: setFormShowHistory,
                        },
                        {
                          label: 'Response time',
                          desc: 'Last-checked time and response time on each check',
                          checked: formShowResponseTime,
                          onChange: setFormShowResponseTime,
                        },
                      ].map((opt) => (
                        <div key={opt.label} className="flex items-center justify-between gap-4">
                          <div className="min-w-0">
                            <div className="text-xs font-medium">{opt.label}</div>
                            <div className="text-[10px] text-muted-foreground">{opt.desc}</div>
                          </div>
                          <Switch checked={opt.checked} onCheckedChange={opt.onChange} />
                        </div>
                      ))}
                    </div>
                    )}
                </section>

                {/* ── Branding (collapsible, optional) ── */}
                <Collapsible open={appearanceOpen} onOpenChange={setAppearanceOpen}>
                  <CollapsibleTrigger className="flex items-center gap-2 w-full py-3 group cursor-pointer">
                    <div className="h-px flex-1 bg-border/60" />
                    <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors px-2">
                      <Settings className="w-3.5 h-3.5" />
                      Branding
                      <span className="font-normal text-muted-foreground/70">(optional)</span>
                      <ChevronDown className={`w-3.5 h-3.5 transition-transform ${appearanceOpen ? 'rotate-180' : ''}`} />
                    </span>
                    <div className="h-px flex-1 bg-border/60" />
                  </CollapsibleTrigger>

                  <CollapsibleContent className="space-y-4 pt-2">
                    <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Branding</div>
                          {!statusPageBuilder && (
                            <Badge variant="secondary" className="text-[10px] px-1.5 py-0 uppercase tracking-wide">{builderTierName}</Badge>
                          )}
                        </div>
                        {!statusPageBuilder && (
                          <Button asChild size="sm" className="cursor-pointer h-7 text-xs">
                            <Link to={billingPlansHref(builderTier?.tier ?? 'indie')}>Upgrade</Link>
                          </Button>
                        )}
                      </div>
                      <div className={brandingDisabled ? 'opacity-50 pointer-events-none space-y-4' : 'space-y-4'} aria-disabled={brandingDisabled}>
                        <div>
                          <Label className="text-xs font-medium">Logo</Label>
                          <div
                            className="mt-1.5 flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border/40 px-4 py-4 text-center transition-colors hover:bg-muted/20 cursor-pointer"
                            onClick={() => {
                              const input = document.getElementById('status-logo-upload') as HTMLInputElement | null;
                              input?.click();
                            }}
                            onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
                            onDrop={handleBrandDrop('logo')}
                          >
                            <div className="text-xs font-medium text-foreground">
                              {logoUploading ? 'Uploading...' : 'Drop logo or click to select'}
                            </div>
                            <div className="text-[10px] text-muted-foreground">
                              JPG/PNG, max 400x200px, {formatBytes(BRAND_LIMITS.logo.maxInputBytes)}
                            </div>
                            <input
                              id="status-logo-upload"
                              type="file"
                              accept={BRAND_LIMITS.logo.accept}
                              className="hidden"
                              disabled={logoUploading}
                              onChange={(event) => {
                                const file = event.currentTarget.files?.[0];
                                event.currentTarget.value = '';
                                if (file) void handleBrandUpload('logo', file);
                              }}
                            />
                          </div>
                          {formLogoUrl.trim().length > 0 && (
                            <div className="flex items-center gap-3 rounded-lg border border-border/30 px-3 py-2 bg-muted/20 mt-2">
                              <img
                                src={formLogoUrl.trim()}
                                alt="Brand logo preview"
                                className="h-8 w-auto max-w-[140px] object-contain"
                                loading="lazy"
                                onError={(event) => { event.currentTarget.style.display = 'none'; }}
                              />
                              <span className="text-[10px] text-muted-foreground">Logo preview</span>
                            </div>
                          )}
                        </div>
                        <div>
                          <Label className="text-xs font-medium">Favicon</Label>
                          <div
                            className="mt-1.5 flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border/40 px-4 py-4 text-center transition-colors hover:bg-muted/20 cursor-pointer"
                            onClick={() => {
                              const input = document.getElementById('status-favicon-upload') as HTMLInputElement | null;
                              input?.click();
                            }}
                            onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
                            onDrop={handleBrandDrop('favicon')}
                          >
                            <div className="text-xs font-medium text-foreground">
                              {faviconUploading ? 'Uploading...' : 'Drop favicon or click to select'}
                            </div>
                            <div className="text-[10px] text-muted-foreground">
                              PNG/GIF/ICO, max 96x96px, {formatBytes(BRAND_LIMITS.favicon.maxInputBytes)}
                            </div>
                            <input
                              id="status-favicon-upload"
                              type="file"
                              accept={BRAND_LIMITS.favicon.accept}
                              className="hidden"
                              disabled={faviconUploading}
                              onChange={(event) => {
                                const file = event.currentTarget.files?.[0];
                                event.currentTarget.value = '';
                                if (file) void handleBrandUpload('favicon', file);
                              }}
                            />
                          </div>
                        </div>
                        <div>
                          <Label htmlFor="status-brand-color" className="text-xs font-medium">Brand color</Label>
                          <div className="flex items-center gap-2 mt-1.5">
                            <Input
                              id="status-brand-color"
                              value={formBrandColor}
                              onChange={(event) => setFormBrandColor(event.target.value)}
                              placeholder="#3B82F6"
                              className="h-8 text-xs font-mono"
                            />
                            <Input
                              type="color"
                              value={brandColorPreview}
                              onChange={(event) => setFormBrandColor(event.target.value)}
                              className="h-8 w-10 p-0.5"
                              aria-label="Pick brand color"
                            />
                          </div>
                          <p className="text-[10px] text-muted-foreground mt-1.5">
                            Primary hex color used for the page title and refresh button accent.
                          </p>
                        </div>
                        <div>
                          <Label htmlFor="status-accent-color" className="text-xs font-medium">Accent color</Label>
                          <div className="flex items-center gap-2 mt-1.5">
                            <Input
                              id="status-accent-color"
                              value={formAccentColor}
                              onChange={(event) => setFormAccentColor(event.target.value)}
                              placeholder="#10B981"
                              className="h-8 text-xs font-mono"
                            />
                            <Input
                              type="color"
                              value={accentColorPreview}
                              onChange={(event) => setFormAccentColor(event.target.value)}
                              className="h-8 w-10 p-0.5"
                              aria-label="Pick accent color"
                            />
                          </div>
                          <p className="text-[10px] text-muted-foreground mt-1.5">
                            Secondary color exposed as <code className="font-mono">--status-accent</code> on the public page.
                          </p>
                        </div>
                        <div>
                          <Label htmlFor="status-font" className="text-xs font-medium">Font</Label>
                          <Select
                            value={formFont}
                            onValueChange={(value) => setFormFont(value as StatusPageFont)}
                          >
                            <SelectTrigger id="status-font" className="h-8 text-xs mt-1.5">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="system">System sans-serif</SelectItem>
                              <SelectItem value="serif">Serif</SelectItem>
                              <SelectItem value="mono">Monospace</SelectItem>
                            </SelectContent>
                          </Select>
                          <p className="text-[10px] text-muted-foreground mt-1.5">
                            Font family applied to the public status page root.
                          </p>
                        </div>
                      </div>
                    </div>

                    {/* Powered by attribution */}
                    {statusPageBuilder && (
                      <div className="rounded-xl bg-muted/20 border border-border/30 p-4 space-y-4">
                        <div className="flex items-center justify-between">
                          <div>
                            <div className="text-xs font-medium">Show "Powered by exit1.dev"</div>
                            <div className="text-[10px] text-muted-foreground">Display exit1 attribution on your public status page</div>
                          </div>
                          <Switch
                            checked={formShowPoweredBy}
                            onCheckedChange={setFormShowPoweredBy}
                          />
                        </div>
                      </div>
                    )}
                  </CollapsibleContent>
                </Collapsible>

                {/* ── Custom domain (collapsible, existing pages only) ── */}
                {CUSTOM_DOMAINS_ENABLED && editingPage && (
                  <Collapsible open={domainOpen} onOpenChange={setDomainOpen}>
                    <CollapsibleTrigger className="flex items-center gap-2 w-full py-3 group cursor-pointer">
                      <div className="h-px flex-1 bg-border/60" />
                      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground group-hover:text-foreground transition-colors px-2">
                        <Globe className="w-3.5 h-3.5" />
                        Custom domain
                        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${domainOpen ? 'rotate-180' : ''}`} />
                      </span>
                      <div className="h-px flex-1 bg-border/60" />
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-2">
                      <CustomDomainSection
                        page={statusPages.find((p) => p.id === editingPage.id) ?? editingPage}
                        entitled={customStatusDomain}
                        upgradeTier={customDomainTier?.tier ?? null}
                        upgradeTierName={customDomainTier?.name ?? null}
                        domainsUsed={customDomainsUsed}
                        canWrite={canWrite}
                      />
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
            </div>
          </ScrollArea>
          <div className="shrink-0 border-t border-border/60 bg-background/95 px-7 sm:px-8 py-4 flex items-center gap-3">
            <p className="flex-1 min-w-0 text-[11px] text-muted-foreground truncate">
              {isOverCheckLimit
                ? `Remove ${checksOverLimitBy} ${checksOverLimitBy === 1 ? 'check' : 'checks'} (max ${MAX_STATUS_PAGE_CHECKS})`
                : totalSelectedCount > 0
                  ? `${totalSelectedCount} ${totalSelectedCount === 1 ? 'check' : 'checks'} selected`
                  : 'No checks selected yet'}
            </p>
            <Button variant="ghost" onClick={closeForm} disabled={saving} className="cursor-pointer">
              Cancel
            </Button>
            <Button
              onClick={handleSave}
              disabled={saving || isUploading || isOverCheckLimit || !canWrite}
              className="cursor-pointer"
            >
              {isUploading ? (
                <>
                  <Zap className="w-4 h-4 mr-2 animate-pulse" />
                  Uploading...
                </>
              ) : saving ? (
                <>
                  <Zap className="w-4 h-4 mr-2 animate-pulse" />
                  Saving...
                </>
              ) : (
                <>
                  {editingPage ? <Check className="w-4 h-4 mr-2" /> : <Plus className="w-4 h-4 mr-2" />}
                  {editingPage
                    ? 'Save changes'
                    : statusPageBuilder && formLayout === 'custom'
                      ? 'Create and design layout'
                      : 'Create status page'}
                </>
              )}
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <IncidentManagerSheet
        open={!!incidentsPage}
        onOpenChange={(open) => { if (!open) setIncidentsPageId(null); }}
        statusPage={incidentsPage}
        checks={incidentsPageChecks}
        canWrite={canWrite}
      />

      <ConfirmationModal
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        title={`Delete "${deleteTarget?.name}"?`}
        message={deleteTarget?.customDomain
          ? `This action cannot be undone. The status page will be permanently removed, and ${deleteTarget.customDomain.hostname} will stop serving it.`
          : 'This action cannot be undone. The status page will be permanently removed.'}
        confirmText="Delete Status Page"
        variant="destructive"
      />
    </PageContainer>
  );
};

export default Status;
