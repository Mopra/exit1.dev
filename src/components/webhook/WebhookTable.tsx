import React, { useState, useCallback, useMemo, useEffect } from 'react';
import { CheckCircle, ExternalLink, HelpCircle, Edit, Trash2, Play, MoreVertical, Pause, Loader2, SortAsc, SortDesc, ArrowUpDown, AlertTriangle } from 'lucide-react';
import { Badge, EmptyState, IconButton, ConfirmationModal, Checkbox, Table, TableHeader, TableBody, TableHead, TableRow, TableCell, BulkActionsBar, Switch, Tooltip, TooltipContent, TooltipTrigger, GlowCard, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, glassClasses } from '../ui';
import { webhookEventsFor } from '../../lib/webhook-events';
import type { WebhookSettings, TestResult, WebhookEvent } from '../../api/types';
import { formatCreatedAt, highlightText } from '../../utils/formatters.tsx';
import ChecksTableShell from '../check/ChecksTableShell';
import { useMobile } from '../../hooks/useMobile';
import { usePlan } from '../../hooks/usePlan';
import type { IntegrationScope } from '../../lib/integration-scope';
import { labelsForScope } from '../../lib/integration-scope';
import { CopyGlyph } from "@/components/ui/CopyGlyph"

// --- Shared sub-components (used by both mobile and desktop views) ---

const WebhookHealthBadge: React.FC<{
  status?: 'success' | 'failed' | 'permanent_failure';
  lastError?: string;
  lastErrorAt?: number;
  lastDeliveryAt?: number;
}> = ({ status, lastError, lastErrorAt, lastDeliveryAt }) => {
  if (status === 'permanent_failure') {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="destructive" className="text-xs px-2 py-0.5 gap-1">
            <AlertTriangle className="w-3 h-3" />
            Failed
          </Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <p className="font-semibold mb-1">Permanent Failure</p>
          <p className="text-xs mb-1">Alerts are stopped. Fix the endpoint, then save this again or switch it off and on. A test does not start it.</p>
          <p className="text-xs">{lastError || 'The URL is invalid or deleted'}</p>
          {lastErrorAt && (
            <p className="text-xs mt-1 text-muted-foreground">
              {new Date(lastErrorAt).toLocaleString()}
            </p>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }
  if (status === 'failed') {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="warning" className="text-xs px-2 py-0.5 gap-1">
            <AlertTriangle className="w-3 h-3" />
            Warning
          </Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <p className="font-semibold mb-1">Temporary Failure</p>
          <p className="text-xs">{lastError || 'Retrying delivery...'}</p>
          {lastErrorAt && (
            <p className="text-xs mt-1 text-muted-foreground">
              {new Date(lastErrorAt).toLocaleString()}
            </p>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }
  if (status === 'success') {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="success" className="text-xs px-2 py-0.5 gap-1">
            <CheckCircle className="w-3 h-3" />
            Healthy
          </Badge>
        </TooltipTrigger>
        <TooltipContent>
          <p>Last delivery successful</p>
          {lastDeliveryAt && (
            <p className="text-xs text-muted-foreground">
              {new Date(lastDeliveryAt).toLocaleString()}
            </p>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Badge variant="outline" className="text-xs px-2 py-0.5 gap-1">
      <HelpCircle className="w-3 h-3" />
      Unknown
    </Badge>
  );
};

const WebhookActionsMenu: React.FC<{
  webhook: WebhookSettings;
  onTest: (id: string) => void;
  onToggleStatus?: (id: string, enabled: boolean) => void;
  onEdit: (webhook: WebhookSettings) => void;
  onDelete: (webhook: WebhookSettings) => void;
  testingWebhook: string | null;
  copiedUrl: string | null;
  onCopyUrl: (url: string, id: string) => void;
  testLabel: string;
  buttonClassName?: string;
}> = ({ webhook, onTest, onToggleStatus, onEdit, onDelete, testingWebhook, copiedUrl, onCopyUrl, testLabel, buttonClassName }) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <IconButton
        icon={<MoreVertical className="w-4 h-4" />}
        size="sm"
        variant="ghost"
        aria-label="More actions"
        aria-haspopup="menu"
        className={`text-muted-foreground hover:text-primary hover:bg-primary/10 pointer-events-auto transition-colors cursor-pointer ${buttonClassName || 'p-1'}`}
      />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className={`${glassClasses} z-[55]`}>
      <DropdownMenuItem
        onClick={() => onTest(webhook.id)}
        disabled={testingWebhook === webhook.id}
        className="cursor-pointer font-mono"
        title={testingWebhook === webhook.id ? 'Test in progress...' : testLabel}
      >
        {testingWebhook === webhook.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
        <span className="ml-2">{testingWebhook === webhook.id ? 'Testing...' : testLabel}</span>
      </DropdownMenuItem>
      {onToggleStatus && (
        <DropdownMenuItem
          onClick={() => onToggleStatus(webhook.id, !webhook.enabled)}
          className="cursor-pointer font-mono"
        >
          {webhook.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
          <span className="ml-2">{webhook.enabled ? 'Disable' : 'Enable'}</span>
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        onClick={() => window.open(webhook.url, '_blank', 'noopener,noreferrer')}
        className="cursor-pointer font-mono"
      >
        <ExternalLink className="w-3 h-3" />
        <span className="ml-2">Open URL</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => onCopyUrl(webhook.url, webhook.id)}
        className="cursor-pointer font-mono"
      >
        <CopyGlyph copied={copiedUrl === webhook.id} className="w-3 h-3" />
        <span className="ml-2">{copiedUrl === webhook.id ? 'Copied!' : 'Copy URL'}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={() => onEdit(webhook)}
        className="cursor-pointer font-mono"
      >
        <Edit className="w-3 h-3" />
        <span className="ml-2">Edit</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => onDelete(webhook)}
        className="cursor-pointer font-mono text-destructive focus:text-destructive"
      >
        <Trash2 className="w-3 h-3" />
        <span className="ml-2">Delete</span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
);

const WebhookEventBadges: React.FC<{
  webhook: WebhookSettings;
  paid: boolean;
  onToggleEvent?: (id: string, event: WebhookEvent) => void;
}> = ({ webhook, paid, onToggleEvent }) => (
  <div className="flex flex-wrap gap-1">
    {webhookEventsFor(paid, webhook.events).map((e) => {
      const isOn = webhook.events.includes(e.value);
      const Icon = e.icon;
      return (
        <Badge
          key={e.value}
          variant={isOn && webhook.enabled ? e.badgeVariant : "outline"}
          className={`text-xs px-2 py-0.5 cursor-pointer transition-all hover:opacity-80 ${!webhook.enabled || !isOn ? 'opacity-50' : ''} ${isOn && webhook.enabled ? '' : 'hover:opacity-100'}`}
          onClick={(ev) => {
            ev.stopPropagation();
            onToggleEvent?.(webhook.id, e.value);
          }}
          title={!webhook.enabled ? "Enable first" : `Click to ${isOn ? 'disable' : 'enable'} ${e.label}`}
        >
          <Icon className="w-3 h-3 mr-1" />
          {e.label}
        </Badge>
      );
    })}
  </div>
);

interface WebhookTableProps {
  webhooks: WebhookSettings[];
  onEdit: (webhook: WebhookSettings) => void;
  onDelete: (id: string) => void;
  onBulkDelete?: (ids: string[]) => void;
  onTest: (id: string) => void;
  onToggleStatus?: (id: string, enabled: boolean) => void;
  onBulkToggleStatus?: (ids: string[], enabled: boolean) => void;
  onToggleEvent?: (id: string, event: WebhookEvent) => void;
  testingWebhook: string | null;
  testResult: TestResult | null;
  searchQuery?: string;
  onAddFirstWebhook?: () => void;
  optimisticUpdates?: string[];
  sortBy?: string; // Persistent sort preference from Firestore
  onSortChange?: (sortOption: string) => void; // Callback to update sort preference
  scope?: IntegrationScope;
}

type SortOption = 'createdAt' | 'name-asc' | 'name-desc' | 'url-asc' | 'url-desc' | 'status' | 'events';

const WebhookTable: React.FC<WebhookTableProps> = ({
  webhooks,
  onEdit,
  onDelete,
  onBulkDelete,
  onTest,
  onToggleStatus,
  onBulkToggleStatus,
  onToggleEvent,
  testingWebhook,
  testResult,
  searchQuery = '',
  onAddFirstWebhook,
  optimisticUpdates = [],
  sortBy: sortByProp,
  onSortChange,
  scope = 'webhook',
}) => {
  const isMobile = useMobile(640);
  const { paid } = usePlan();
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const labels = labelsForScope(scope);
  // Use persistent sort preference from Firestore, fallback to 'createdAt'
  const sortBy = (sortByProp as SortOption) || 'createdAt';
  const [selectedWebhooks, setSelectedWebhooks] = useState<Set<string>>(new Set());
  const [selectAll, setSelectAll] = useState(false);
  const [deletingWebhook, setDeletingWebhook] = useState<WebhookSettings | null>(null);
  const [bulkDeleteModal, setBulkDeleteModal] = useState(false);

  // Clear stale selections when webhooks list changes
  useEffect(() => {
    setSelectedWebhooks(prev => {
      const validIds = new Set(webhooks.map(w => w.id));
      const filtered = new Set([...prev].filter(id => validIds.has(id)));
      if (filtered.size !== prev.size) {
        setSelectAll(filtered.size > 0 && filtered.size === webhooks.length);
        return filtered;
      }
      return prev;
    });
  }, [webhooks]);

  // Helper function to check if a webhook is being optimistically updated
  const isOptimisticallyUpdating = useCallback((webhookId: string) => {
    return optimisticUpdates.includes(webhookId);
  }, [optimisticUpdates]);
  
  // Event types sourced from lib/webhook-events (shared)

  const getCheckTargetLabel = useCallback((webhook: WebhookSettings) => {
    const filter = webhook.checkFilter;
    if (!filter || filter.mode !== 'include') return 'All checks';
    const checkCount = filter.checkIds?.length ?? 0;
    const folderCount = filter.folderPaths?.length ?? 0;
    if (checkCount === 0 && folderCount === 0) return 'All checks';
    const parts: string[] = [];
    if (folderCount > 0) parts.push(`${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`);
    if (checkCount > 0) parts.push(`${checkCount} ${checkCount === 1 ? 'check' : 'checks'}`);
    return parts.join(', ');
  }, []);

  // Sort webhooks based on current sort option
  const sortedWebhooks = useMemo(() => {
    const sorted = [...webhooks];
    switch (sortBy) {
      case 'name-asc':
        return sorted.sort((a, b) => a.name.localeCompare(b.name));
      case 'name-desc':
        return sorted.sort((a, b) => b.name.localeCompare(a.name));
      case 'url-asc':
        return sorted.sort((a, b) => a.url.localeCompare(b.url));
      case 'url-desc':
        return sorted.sort((a, b) => b.url.localeCompare(a.url));
      case 'status':
        return sorted.sort((a, b) => {
          if (a.enabled === b.enabled) return 0;
          return a.enabled ? -1 : 1;
        });
      case 'events':
        return sorted.sort((a, b) => b.events.length - a.events.length);
      case 'createdAt':
      default:
        return sorted.sort((a, b) => b.createdAt - a.createdAt);
    }
  }, [webhooks, sortBy]);

  const handleSortChange = (newSort: SortOption) => {
    if (onSortChange) {
      onSortChange(newSort);
    }
  };

  const copyToClipboard = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedUrl(id);
      setTimeout(() => setCopiedUrl(null), 2000);
    } catch {
      // Fallback for older browsers
      const textArea = document.createElement('textarea');
      textArea.value = text;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      setCopiedUrl(id);
      setTimeout(() => setCopiedUrl(null), 2000);
    }
  };

  // Selection handlers
  const handleSelectWebhook = (id: string) => {
    const newSelected = new Set(selectedWebhooks);
    if (newSelected.has(id)) {
      newSelected.delete(id);
    } else {
      newSelected.add(id);
    }
    setSelectedWebhooks(newSelected);
    setSelectAll(newSelected.size === sortedWebhooks.length);
  };

  const handleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedWebhooks(new Set(sortedWebhooks.map(w => w.id)));
      setSelectAll(true);
    } else {
      setSelectedWebhooks(new Set());
      setSelectAll(false);
    }
  };

  // Bulk action handlers
  const handleBulkDelete = () => {
    if (onBulkDelete) {
      setBulkDeleteModal(true);
    }
  };

  const handleBulkDeleteConfirm = () => {
    if (onBulkDelete) {
      onBulkDelete(Array.from(selectedWebhooks));
      setSelectedWebhooks(new Set());
      setSelectAll(false);
      setBulkDeleteModal(false);
    }
  };

  const handleBulkDeleteCancel = () => {
    setBulkDeleteModal(false);
  };

  const handleDeleteClick = (webhook: WebhookSettings) => {
    setDeletingWebhook(webhook);
  };

  const handleDeleteConfirm = () => {
    if (deletingWebhook) {
      onDelete(deletingWebhook.id);
      setDeletingWebhook(null);
    }
  };

  const handleDeleteCancel = () => {
    setDeletingWebhook(null);
  };

  return (
    <>
      <ChecksTableShell
        mobile={(
          <>
            <div className="space-y-3">
              {sortedWebhooks.map((webhook) => (
                <GlowCard key={webhook.id} className={`relative p-0 ${!webhook.enabled ? 'opacity-50' : ''} ${isOptimisticallyUpdating(webhook.id) ? 'animate-pulse' : ''}`}>
                  <div className={`p-4 space-y-3`}>
                    {/* Header Row */}
                    <div className="flex items-start justify-between gap-3">
                      {/* Selection Checkbox - hidden on mobile */}
                      {!isMobile && (
                      <Checkbox
                        checked={selectedWebhooks.has(webhook.id)}
                        onCheckedChange={() => handleSelectWebhook(webhook.id)}
                        onClick={(e) => e.stopPropagation()}
                        className="mt-1 cursor-pointer"
                        title={selectedWebhooks.has(webhook.id) ? 'Deselect' : 'Select'}
                      />
                      )}

                      {/* Status */}
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <Switch
                          checked={webhook.enabled}
                          onCheckedChange={(v) => onToggleStatus?.(webhook.id, v)}
                          className="cursor-pointer scale-75 origin-right"
                        />
                      </div>

                {/* Actions Menu */}
                <div className="pointer-events-auto flex-shrink-0">
                  <WebhookActionsMenu
                    webhook={webhook}
                    onTest={onTest}
                    onToggleStatus={onToggleStatus}
                    onEdit={onEdit}
                    onDelete={handleDeleteClick}
                    testingWebhook={testingWebhook}
                    copiedUrl={copiedUrl}
                    onCopyUrl={copyToClipboard}
                    testLabel={labels.testMenu}
                    buttonClassName="p-2"
                  />
                </div>
                    </div>

                    {/* Name and URL */}
                    <div className="space-y-1">
                      <div className={`font-medium font-sans text-foreground group-hover:text-primary transition-colors duration-150 flex items-center gap-2`}>
                        {highlightText(webhook.name, searchQuery)}
                      </div>
                      <div className={`text-sm font-mono text-muted-foreground break-all`}>
                        {highlightText(webhook.url, searchQuery)}
                      </div>
                    </div>

                    {/* Details Grid */}
                    <div className="grid grid-cols-1 gap-3 text-sm">
                      {/* Events */}
                      <WebhookEventBadges webhook={webhook} paid={paid} onToggleEvent={onToggleEvent} />

                      {/* Health Status */}
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-muted-foreground">Health:</span>
                        <WebhookHealthBadge
                          status={webhook.lastDeliveryStatus}
                          lastError={webhook.lastError}
                          lastErrorAt={webhook.lastErrorAt}
                          lastDeliveryAt={webhook.lastDeliveryAt}
                        />
                      </div>

                      <div className="text-xs text-muted-foreground">
                        Checks: {getCheckTargetLabel(webhook)}
                      </div>

                      {/* Created Date */}
                      <div className={`text-xs font-mono text-muted-foreground`}>
                        Created {formatCreatedAt(webhook.createdAt)}
                      </div>
                    </div>
                  </div>
                </GlowCard>
              ))}
            </div>
            
            {webhooks.length === 0 && (
              <div className="">
                {searchQuery ? (
                  <EmptyState
                    variant="search"
                    title={`No ${labels.titlePlural} found`}
                    description={`No ${labels.titlePlural} match your search for "${searchQuery}". Try adjusting your search terms.`}
                  />
                ) : (
                  <EmptyState
                    variant="empty"
                    icon={HelpCircle}
                    title={labels.emptyTitle}
                    description={labels.emptyDescription}
                    action={onAddFirstWebhook ? {
                      label: labels.emptyAction,
                      onClick: onAddFirstWebhook
                    } : undefined}
                  />
                )}
              </div>
            )}
          </>
        )}
        table={(
          <Table>
              <TableHeader className="bg-muted border-b">
                <TableRow>
                  {!isMobile && <TableHead className="px-3 py-4 text-left w-12">
                    <Checkbox
                      checked={selectAll}
                      onCheckedChange={handleSelectAll}
                      className="cursor-pointer"
                    />
                  </TableHead>}
                  <TableHead className="px-4 py-4 text-left w-12">
                    <button
                      onClick={() => handleSortChange(sortBy === 'status' ? 'createdAt' : 'status')}
                      className={`flex items-center gap-2 text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground hover:text-foreground transition-colors duration-150 cursor-pointer`}
                    >
                      Status
                    </button>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left w-28">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      Health
                    </div>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left w-64">
                    <button
                      onClick={() => handleSortChange(sortBy === 'name-asc' ? 'name-desc' : 'name-asc')}
                      className={`flex items-center gap-2 text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground hover:text-foreground transition-colors duration-150 cursor-pointer`}
                    >
                      Name & URL
                      {sortBy === 'name-asc' ? <SortDesc className="w-3 h-3" /> : sortBy === 'name-desc' ? <SortAsc className="w-3 h-3" /> : <ArrowUpDown className="w-3 h-3" />}
                    </button>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left">
                    <button
                      onClick={() => handleSortChange(sortBy === 'events' ? 'createdAt' : 'events')}
                      className={`flex items-center gap-2 text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground hover:text-foreground transition-colors duration-150 cursor-pointer`}
                    >
                      Alert Types
                      {sortBy === 'events' ? <SortDesc className="w-3 h-3" /> : <ArrowUpDown className="w-3 h-3" />}
                    </button>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left w-36">
                    <button
                      onClick={() => handleSortChange(sortBy === 'createdAt' ? 'name-asc' : 'createdAt')}
                      className={`flex items-center gap-2 text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground hover:text-foreground transition-colors duration-150 cursor-pointer`}
                    >
                      Created
                      {sortBy === 'createdAt' ? <SortDesc className="w-3 h-3" /> : <ArrowUpDown className="w-3 h-3" />}
                    </button>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-left w-40">
                    <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                      Checks
                    </div>
                  </TableHead>
                  <TableHead className="px-4 py-4 text-center w-24">
                    <div className={`text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground`}>
                      Actions
                    </div>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="divide-y divide-border">
                {sortedWebhooks.map((webhook) => (
                  <TableRow key={webhook.id} className={`hover:bg-muted/50 transition-all duration-200 ${isOptimisticallyUpdating(webhook.id) ? 'animate-pulse bg-accent' : ''} group cursor-pointer`}>
                    {!isMobile && <TableCell className={`px-4 py-4`}>
                      <Checkbox
                        checked={selectedWebhooks.has(webhook.id)}
                        onCheckedChange={() => handleSelectWebhook(webhook.id)}
                        onClick={(e) => e.stopPropagation()}
                        className="cursor-pointer"
                      />
                    </TableCell>}
                    <TableCell className={`px-4 py-4`}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div onClick={(e) => e.stopPropagation()}>
                            <Switch
                              checked={webhook.enabled}
                              onCheckedChange={(v) => onToggleStatus?.(webhook.id, v)}
                              className="cursor-pointer"
                            />
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>{webhook.enabled ? 'Enabled' : 'Disabled'}</p>
                        </TooltipContent>
                      </Tooltip>
                    </TableCell>
                    <TableCell className={`px-4 py-4`}>
                      <WebhookHealthBadge
                        status={webhook.lastDeliveryStatus}
                        lastError={webhook.lastError}
                        lastErrorAt={webhook.lastErrorAt}
                        lastDeliveryAt={webhook.lastDeliveryAt}
                      />
                    </TableCell>
                    <TableCell className={`px-4 py-4 ${!webhook.enabled ? 'opacity-50' : ''}`}>
                      <div className="flex flex-col">
                        <div className={`font-medium font-sans text-foreground group-hover:text-primary transition-colors duration-150 flex items-center gap-2 text-sm`}>
                          {highlightText(webhook.name, searchQuery)}
                        </div>
                        <div className={`text-sm font-mono text-muted-foreground truncate max-w-xs`}>
                          {highlightText(webhook.url, searchQuery)}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          Checks: {getCheckTargetLabel(webhook)}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className={`px-4 py-4`}>
                      <WebhookEventBadges webhook={webhook} paid={paid} onToggleEvent={onToggleEvent} />
                    </TableCell>
                    <TableCell className={`px-4 py-4 ${!webhook.enabled ? 'opacity-50' : ''}`}>
                      <div className={`text-sm font-mono text-muted-foreground`}>
                        {formatCreatedAt(webhook.createdAt)}
                      </div>
                    </TableCell>
                    <TableCell className={`px-4 py-4 ${!webhook.enabled ? 'opacity-50' : ''}`}>
                      <div className="text-xs text-muted-foreground">
                        {getCheckTargetLabel(webhook)}
                      </div>
                    </TableCell>
                    <TableCell className={`px-4 py-4 ${!webhook.enabled ? 'opacity-50' : ''}`}>
                      <div className="flex items-center justify-center">
                        <WebhookActionsMenu
                          webhook={webhook}
                          onTest={onTest}
                          onToggleStatus={onToggleStatus}
                          onEdit={onEdit}
                          onDelete={handleDeleteClick}
                          testingWebhook={testingWebhook}
                          copiedUrl={copiedUrl}
                          onCopyUrl={copyToClipboard}
                          testLabel={labels.testMenu}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
          </Table>
        )}
        hasRows={sortedWebhooks.length > 0}
        emptyState={searchQuery ? (
          <EmptyState
            variant="search"
            title={`No ${labels.titlePlural} found`}
            description={`No ${labels.titlePlural} match your search for "${searchQuery}". Try adjusting your search terms.`}
          />
        ) : (
          <EmptyState
            variant="empty"
            icon={HelpCircle}
            title={labels.emptyTitle}
            description={labels.emptyDescription}
            action={onAddFirstWebhook ? {
              label: labels.emptyAction,
              onClick: onAddFirstWebhook
            } : undefined}
          />
        )}
      />

      {/* Test Result Display */}
      {testResult && testingWebhook === null && (
        <div className={`p-4 sm:p-6 rounded-lg border ${testResult.success 
          ? 'bg-primary/10 border-primary/20' 
          : 'bg-destructive/10 border-destructive/20'
        }`}>
          <div className="flex items-center gap-3">
                         {testResult.success ? <CheckCircle className={`w-4 h-4 sm:w-5 sm:h-5 text-primary`} /> : <AlertTriangle className={`w-4 h-4 sm:w-5 sm:h-5 text-destructive`} />}
            <div className="flex-1">
              <p className={`font-medium text-sm sm:text-base ${testResult.success ? 'text-primary' : 'text-destructive'}`}>
                {testResult.success ? `Test ${labels.titleSingular} sent successfully!` : 'Test failed'}
              </p>
              {testResult.message && (
                <p className={`text-xs sm:text-sm mt-1 text-muted-foreground`}>
                  {testResult.message}
                </p>
              )}
              {testResult.statusCode && (
                <p className={`text-xs sm:text-sm mt-1 text-muted-foreground`}>
                  Status: {testResult.statusCode}
                  {testResult.responseTime && ` • Response time: ${testResult.responseTime}ms`}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      <ConfirmationModal
        isOpen={!!deletingWebhook}
        onClose={handleDeleteCancel}
        onConfirm={handleDeleteConfirm}
        title={labels.deleteSingleTitle(deletingWebhook?.name ?? '')}
        message={`This action cannot be undone. The ${labels.titleSingular} will be permanently removed.`}
        confirmText={`Delete ${labels.formIconLabel}`}
        variant="destructive"
      />

      {/* Bulk Delete Confirmation Modal */}
      <ConfirmationModal
        isOpen={bulkDeleteModal}
        onClose={handleBulkDeleteCancel}
        onConfirm={handleBulkDeleteConfirm}
        title={labels.deleteBulkTitle(selectedWebhooks.size)}
        message={`This action cannot be undone. All selected ${labels.titlePlural} will be permanently removed.`}
        confirmText="Delete"
        variant="destructive"
        itemCount={selectedWebhooks.size}
        itemName={labels.bulkItemLabel}
      />

      {!isMobile && <BulkActionsBar
        selectedCount={selectedWebhooks.size}
        totalCount={sortedWebhooks.length}
        onClearSelection={() => {
          setSelectedWebhooks(new Set());
          setSelectAll(false);
        }}
        itemLabel={labels.bulkItemLabel}
        actions={[
          ...(onBulkToggleStatus ? [
            {
              label: 'Enable',
              icon: <Play className="w-3 h-3" />,
              onClick: () => onBulkToggleStatus(Array.from(selectedWebhooks), true),
              variant: 'ghost' as const,
            },
            {
              label: 'Disable',
              icon: <Pause className="w-3 h-3" />,
              onClick: () => onBulkToggleStatus(Array.from(selectedWebhooks), false),
              variant: 'ghost' as const,
            },
          ] : []),
          {
            label: 'Delete',
            onClick: handleBulkDelete,
            isDelete: true,
          },
        ]}
      />}
    </>
  );
};

export default WebhookTable; 