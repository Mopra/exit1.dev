import React, { useState } from 'react';
import {
  Edit,
  Clock,
  MoreVertical,
  Folder,
  Play,
  Power,
  PowerOff,
  Trash2,
  ExternalLink,
  Check,
  Plus,
  Loader2,
  Wrench,
  CheckCircle,
  Repeat,
  CalendarX2,
  SquarePen,
  Sparkles,
  Copy,
  MapPin,
  Radio
} from 'lucide-react';
import { IconButton, Button, StatusBadge, CHECK_INTERVALS, TableRow, TableCell, SSLTooltip, glassClasses, Tooltip, TooltipTrigger, TooltipContent, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, Badge } from '../ui';
import { formatLastChecked, formatResponseTime, highlightText } from '../../utils/formatters.tsx';
import { replayClass, useChangeCount } from '../../hooks/useChangeCount';
import { TweenNumber } from '../ui/TweenNumber';
import { CheckCountdown } from './CheckCountdown';
import { useLazyRow } from '../../hooks/useLazyRow';
import { getFolderBadgeClasses } from '../../lib/folder-utils';
import { getRegionLabel, getTypeIcon, getTypeLabel, getSSLCertificateStatus, formatRecurringSummary, formatMaintenanceDuration, isDomainOnlyCheck } from '../../lib/check-utils';
import { getDomainStatusBadge } from '../../hooks/useDomainIntelligence';
import { SeverityBadge } from './SeverityBadge';
import { SilentCheckLabel } from './SilentCheckLabel';
import { MethodNotAcceptedLabel } from './MethodNotAccepted';
import { methodNotAccepted } from '../../lib/method-not-accepted';
import { getDisplayUrl, type CheckTableRowProps } from './check-table-types';
import { SortableCheckRow, CheckRowDragHandle } from './CheckTableSortable';

/**
 * One check row, memoized. Every prop is either a primitive or a stable
 * reference (callbacks are stabilized in CheckTable, the `check` object
 * keeps identity across WS ticks unless its data actually changed — see
 * `applyOverlay` in useCheckStream). That means selecting a row, a WS
 * overlay tick, or typing in search re-renders only the rows whose data
 * changed, not all 300+.
 *
 * The per-row dropdown menu (~15 items + submenu) is built lazily — its
 * content only mounts while open — so the initial render of a large table
 * doesn't construct thousands of menu elements up front.
 */
export const CheckTableRow = React.memo(function CheckTableRow({
  check,
  draggable,
  colCount,
  initiallyVisible,
  isMobile,
  columnVisibility,
  isSelected,
  isOptimistic,
  isFolderUpdating,
  isManuallyChecking,
  isNano,
  isStale,
  silent,
  onTurnOnEmail,
  onUseGet,
  searchQuery,
  folderColor,
  folderOptions,
  onSelect,
  onCheckNow,
  onToggleStatus,
  onToggleMaintenance,
  onCancelScheduledMaintenance,
  onEditRecurringMaintenance,
  onDeleteRecurringMaintenance,
  onRefreshMetadata,
  onEdit,
  onDuplicate,
  onDeleteClick,
  onSetFolder,
  onViewDetails,
  onOpenNewFolder,
  motion,
  revealIndex = 0,
}: CheckTableRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const domainOnly = isDomainOnlyCheck(check);
  const methodProblem = methodNotAccepted(check);
  // A fresh probe result sweeps a band of the status colour across the row.
  const probes = useChangeCount(check.lastChecked);
  const sweep = check.lastChecked ? replayClass('live-sweep', probes) : '';
  const rowStyle = motion === 'reveal' ? { animationDelay: `${Math.min(revealIndex, 12) * 30}ms` } : undefined;
  const rowClassName = `hover:bg-muted/50 transition-colors group cursor-pointer ${motion ? `row-${motion}` : ''} ${sweep} ${sweep && check.status === 'offline' ? 'live-sweep-down' : ''} ${isOptimistic && !isFolderUpdating ? 'animate-pulse bg-accent' : ''}`;

  // Rows far from the viewport keep their <tr> (dnd-kit registration and
  // table layout stay intact) but render one fixed-height placeholder cell
  // instead of the full cell tree — tooltips, dropdown, and the 1Hz
  // countdown only exist for the ~20 rows near the viewport.
  const { rowRef, isNear, placeholderHeight } = useLazyRow(initiallyVisible);

  const cells = !isNear ? (
    <TableCell colSpan={colCount} className="p-0" style={{ height: placeholderHeight }} />
  ) : (
    <>
      {!isMobile && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          <div className="flex items-center justify-center">
            <button
              onClick={(e) => {
                e.stopPropagation();
                onSelect(check.id, e);
              }}
              className={`w-4 h-4 border-2 rounded transition-colors duration-150 ${isSelected ? `border bg-background` : 'border'} hover:border cursor-pointer flex items-center justify-center`}
              title={isSelected ? 'Deselect' : 'Select'}
            >
              {isSelected && (
                <Check className="w-2.5 h-2.5 text-white" />
              )}
            </button>
          </div>
        </TableCell>
      )}
      {columnVisibility.order && (
        <CheckRowDragHandle checkId={check.id} canDrag={draggable} disabled={check.disabled} />
      )}
      {columnVisibility.status && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          <div className="flex items-center gap-2">
            {domainOnly ? (
              (() => {
                const di = check.domainExpiry;
                const badge = getDomainStatusBadge(
                  di?.status ?? 'unknown',
                  di?.daysUntilExpiry,
                  { lastCheckedAt: di?.lastCheckedAt, lastError: di?.lastError },
                );
                return <Badge variant={badge.variant}>{badge.label}</Badge>;
              })()
            ) : (
              <>
                {(() => {
                  const sslStatus = getSSLCertificateStatus(check);
                  return (
                    <SSLTooltip sslCertificate={check.sslCertificate} url={check.url}>
                      <div className="cursor-help">
                        <sslStatus.icon className={`w-4 h-4 ${sslStatus.color}`} />
                      </div>
                    </SSLTooltip>
                  );
                })()}
                <StatusBadge
                  status={check.maintenanceMode ? 'maintenance' : check.disabled ? 'disabled' : check.status}
                  tooltip={{
                    httpStatus: check.type === 'ping' || check.type === 'websocket' ? undefined : check.lastStatusCode,
                    latencyMsP50: check.responseTime,
                    lastCheckTs: check.lastChecked,
                    failureReason: check.maintenanceMode ? (check.maintenanceReason || 'In maintenance') : check.lastError,
                    ssl: check.sslCertificate ? { valid: check.sslCertificate.valid, daysUntilExpiry: check.sslCertificate.daysUntilExpiry } : undefined,
                  }}
                />
              </>
            )}
          </div>
        </TableCell>
      )}
      {columnVisibility.nameUrl && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          {(() => {
            const regionLabel = getRegionLabel(check.checkRegion);
            const displayUrl = getDisplayUrl(check);
            return (
              <div className="flex flex-col min-w-0">
                <div className="font-medium font-sans text-foreground text-sm truncate">
                  {highlightText(check.name, searchQuery)}
                </div>
                <div className="text-sm font-mono text-muted-foreground truncate">
                  {highlightText(displayUrl, searchQuery)}
                </div>
                {methodProblem && (
                  <MethodNotAcceptedLabel
                    problem={methodProblem}
                    onUseGet={onUseGet && (() => onUseGet(check.id))}
                    className="pt-1"
                  />
                )}
                {silent && (
                  <SilentCheckLabel
                    state={silent}
                    onTurnOn={onTurnOnEmail && (() => onTurnOnEmail(check.id))}
                    className="pt-1"
                  />
                )}
                {check.type === 'redirect' && check.redirectLocation && (
                  <div className="text-xs font-mono text-muted-foreground/70 truncate">
                    → {check.redirectLocation}
                  </div>
                )}
                {(check.severity || ((check.folder ?? '').trim()) || regionLabel || (!check.maintenanceMode && check.maintenanceScheduledStart) || (!check.maintenanceMode && check.maintenanceRecurring)) && (
                  <div className="pt-1 flex flex-wrap items-center gap-2">
                    <SeverityBadge severity={check.severity} />
                    {(check.folder ?? '').trim() && (
                      <Badge variant="secondary" className={`font-mono text-[11px] w-fit ${getFolderBadgeClasses(folderColor)}`}>
                        {(check.folder ?? '').trim()}
                      </Badge>
                    )}
                    {regionLabel && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Badge variant="outline" className="font-mono text-[11px] w-fit cursor-default">{regionLabel.short}</Badge>
                        </TooltipTrigger>
                        <TooltipContent className={glassClasses}>
                          <span className="text-xs font-mono">Region: {regionLabel.long}</span>
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {!check.maintenanceMode && check.maintenanceScheduledStart && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Badge variant="outline" className="font-mono text-[11px] w-fit cursor-default border-warning/40 text-warning">
                            <Clock className="w-3 h-3 mr-1" />Scheduled
                          </Badge>
                        </TooltipTrigger>
                        <TooltipContent className={glassClasses}>
                          <span className="text-xs font-mono">
                            {new Date(check.maintenanceScheduledStart).toLocaleString()} for {formatMaintenanceDuration(check.maintenanceScheduledDuration ?? 0)}
                          </span>
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {!check.maintenanceMode && check.maintenanceRecurring && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Badge variant="outline" className="font-mono text-[11px] w-fit cursor-default border-warning/40 text-warning">
                            <Repeat className="w-3 h-3 mr-1" />Recurring
                          </Badge>
                        </TooltipTrigger>
                        <TooltipContent className={glassClasses}>
                          <span className="text-xs font-mono">{formatRecurringSummary(check.maintenanceRecurring)}</span>
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </TableCell>
      )}
      {columnVisibility.type && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          <div className="flex items-center gap-2">
            {getTypeIcon(check.type, 'w-5 h-5 text-primary')}
            <span className="text-sm font-mono text-muted-foreground">{getTypeLabel(check.type)}</span>
          </div>
        </TableCell>
      )}
      {columnVisibility.responseTime && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          <div className="text-sm font-mono text-muted-foreground">
            {domainOnly ? '—' : <TweenNumber value={check.responseTime} format={formatResponseTime} />}
          </div>
        </TableCell>
      )}
      {columnVisibility.lastChecked && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''} relative`} style={{ width: '280px' }}>
          {domainOnly ? (
            <div className="flex items-center gap-2">
              <Clock className="w-3 h-3 text-muted-foreground" />
              <span className="text-sm font-mono text-muted-foreground">
                {check.domainExpiry?.lastCheckedAt
                  ? formatLastChecked(check.domainExpiry.lastCheckedAt)
                  : 'Never'}
              </span>
            </div>
          ) : !check.lastChecked && !check.disabled ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Clock className="w-3 h-3 text-muted-foreground" />
                <span className="text-sm font-mono text-muted-foreground">Never</span>
              </div>
              <div className={`${glassClasses} rounded-md p-2 flex items-center justify-between gap-2`}>
                <div className="flex items-center gap-2">
                  <span className="relative flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-primary"></span>
                  </span>
                  <span className="text-xs font-medium text-primary">In Queue</span>
                </div>
                <Button onClick={(e) => { e.stopPropagation(); onCheckNow(check.id); }} size="sm" variant="ghost" className="text-xs h-7 px-2 cursor-pointer" aria-label="Check now">Check Now</Button>
              </div>
            </div>
          ) : (
            <CheckCountdown
              lastChecked={check.lastChecked}
              // Paused checks have no next run, so no countdown or "Checking…".
              nextCheckAt={check.disabled ? undefined : check.nextCheckAt}
              stale={isStale}
            />
          )}
        </TableCell>
      )}
      {columnVisibility.checkInterval && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          <div className="flex items-center gap-2">
            <Clock className="w-3 h-3 text-muted-foreground" />
            <span className="text-sm font-mono text-muted-foreground">
              {domainOnly
                ? 'Adaptive'
                : (() => { const seconds = Math.round((check.checkFrequency ?? 10) * 60); const interval = CHECK_INTERVALS.find(i => i.value === seconds); return interval ? interval.label : seconds < 60 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`; })()}
            </span>
          </div>
        </TableCell>
      )}
      {columnVisibility.quickActions && (
        <TableCell className={`px-4 py-4 transition-opacity duration-300 ${check.disabled ? 'opacity-50' : ''}`}>
          <div className="flex items-center justify-center gap-1.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <IconButton
                  icon={<Radio className="w-4 h-4" />}
                  variant="outline"
                  aria-label="View details"
                  onClick={(e) => { e.stopPropagation(); onViewDetails(check.id); }}
                  className="h-8 w-8 p-0 rounded-md text-muted-foreground hover:text-primary hover:bg-primary/10 hover:border-primary/30 transition-colors cursor-pointer"
                />
              </TooltipTrigger>
              <TooltipContent className={glassClasses}><span className="text-xs font-mono">View details</span></TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <IconButton
                  icon={isManuallyChecking ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                  variant="outline"
                  aria-label="Check now"
                  disabled={check.disabled || isManuallyChecking || domainOnly}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!check.disabled && !isManuallyChecking && !domainOnly) {
                      onCheckNow(check.id);
                    }
                  }}
                  className="h-8 w-8 p-0 rounded-md text-muted-foreground hover:text-primary hover:bg-primary/10 hover:border-primary/30 transition-colors cursor-pointer disabled:cursor-not-allowed"
                />
              </TooltipTrigger>
              <TooltipContent className={glassClasses}>
                <span className="text-xs font-mono">
                  {domainOnly
                    ? 'Not available for domain checks'
                    : check.disabled
                      ? 'Enable check to run manually'
                      : isManuallyChecking
                        ? 'Check in progress…'
                        : 'Check now'}
                </span>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <IconButton
                  icon={check.disabled ? <Power className="w-4 h-4" /> : <PowerOff className="w-4 h-4" />}
                  variant="outline"
                  aria-label={check.disabled ? 'Enable' : 'Disable'}
                  onClick={(e) => { e.stopPropagation(); onToggleStatus(check.id, !check.disabled); }}
                  className="h-8 w-8 p-0 rounded-md text-muted-foreground hover:text-primary hover:bg-primary/10 hover:border-primary/30 transition-colors cursor-pointer"
                />
              </TooltipTrigger>
              <TooltipContent className={glassClasses}><span className="text-xs font-mono">{check.disabled ? 'Enable' : 'Disable'}</span></TooltipContent>
            </Tooltip>
          </div>
        </TableCell>
      )}
      <TableCell className="px-4 py-4">
        <div className="flex items-center justify-center">
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <IconButton icon={<MoreVertical className="w-4 h-4" />} size="sm" variant="ghost" aria-label="More actions" aria-haspopup="menu" className="text-muted-foreground hover:text-primary hover:bg-primary/10 pointer-events-auto p-1 transition-colors cursor-pointer" />
            </DropdownMenuTrigger>
            {menuOpen && (
              <DropdownMenuContent align="end" className={`${glassClasses} z-[55]`}>
                <DropdownMenuItem onClick={() => onViewDetails(check.id)} className="cursor-pointer font-mono">
                  <Radio className="w-3 h-3" />
                  <span className="ml-2">View details</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {!domainOnly && (
                  <DropdownMenuItem onClick={() => { if (!check.disabled && !isManuallyChecking) onCheckNow(check.id); }} disabled={check.disabled || isManuallyChecking} className="cursor-pointer font-mono" title={check.disabled ? 'Cannot check disabled websites' : isManuallyChecking ? 'Check in progress...' : 'Check now'}>
                    {isManuallyChecking ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                    <span className="ml-2">{isManuallyChecking ? 'Checking...' : 'Check now'}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => onToggleStatus(check.id, !check.disabled)} className="cursor-pointer font-mono">
                  {check.disabled ? <Power className="w-3 h-3" /> : <PowerOff className="w-3 h-3" />}
                  <span className="ml-2">{check.disabled ? 'Enable' : 'Disable'}</span>
                </DropdownMenuItem>
                {!domainOnly && onToggleMaintenance && (
                  <DropdownMenuItem onClick={() => onToggleMaintenance(check)} className="cursor-pointer font-mono" disabled={check.disabled}>
                    {check.maintenanceMode ? <CheckCircle className="w-3 h-3 text-primary" /> : <Wrench className="w-3 h-3 text-warning" />}
                    <span className="ml-2">{check.maintenanceMode ? 'Exit Maintenance' : 'Enter Maintenance'}</span>
                    {!isNano && !check.maintenanceMode && <Sparkles className="w-3 h-3 text-tier-pro/90 ml-auto" />}
                  </DropdownMenuItem>
                )}
                {!domainOnly && onCancelScheduledMaintenance && check.maintenanceScheduledStart && (
                  <DropdownMenuItem onClick={() => onCancelScheduledMaintenance(check)} className="cursor-pointer font-mono">
                    <CalendarX2 className="w-3 h-3 text-warning" /><span className="ml-2">Cancel Scheduled</span>
                  </DropdownMenuItem>
                )}
                {!domainOnly && onEditRecurringMaintenance && check.maintenanceRecurring && (
                  <DropdownMenuItem onClick={() => onEditRecurringMaintenance(check)} className="cursor-pointer font-mono">
                    <SquarePen className="w-3 h-3 text-warning" /><span className="ml-2">Edit Recurring</span>
                  </DropdownMenuItem>
                )}
                {!domainOnly && onDeleteRecurringMaintenance && check.maintenanceRecurring && (
                  <DropdownMenuItem onClick={() => onDeleteRecurringMaintenance(check)} className="cursor-pointer font-mono text-destructive">
                    <Trash2 className="w-3 h-3" /><span className="ml-2">Delete Recurring</span>
                  </DropdownMenuItem>
                )}
                {!domainOnly && (
                  <DropdownMenuItem onClick={() => window.open(check.url, '_blank', 'noopener,noreferrer')} className="cursor-pointer font-mono">
                    <ExternalLink className="w-3 h-3" /><span className="ml-2">Open URL</span>
                  </DropdownMenuItem>
                )}
                {!domainOnly && onRefreshMetadata && (
                  <DropdownMenuItem onClick={() => onRefreshMetadata(check)} className="cursor-pointer font-mono">
                    <MapPin className="w-3 h-3" /><span className="ml-2">Refresh geo data</span>
                  </DropdownMenuItem>
                )}
                {onSetFolder && (<>
                  <DropdownMenuSeparator />
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="cursor-pointer font-mono"><Folder className="w-3 h-3" /><span className="ml-2">Move to folder</span></DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className={glassClasses}>
                      <DropdownMenuItem onClick={() => onSetFolder(check.id, null)} className="cursor-pointer font-mono"><span>Unsorted</span></DropdownMenuItem>
                      {folderOptions.map((f) => (
                        <DropdownMenuItem key={f} onClick={() => onSetFolder(check.id, f)} className="cursor-pointer font-mono"><span className="truncate max-w-[220px]">{f}</span></DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={() => onOpenNewFolder(check)} className="cursor-pointer font-mono"><Plus className="w-3 h-3" /><span className="ml-2">New folder…</span></DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                </>)}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => onEdit(check)} className="cursor-pointer font-mono"><Edit className="w-3 h-3" /><span className="ml-2">Edit</span></DropdownMenuItem>
                {!domainOnly && onDuplicate && (
                  <DropdownMenuItem onClick={() => onDuplicate(check)} className="cursor-pointer font-mono"><Copy className="w-3 h-3" /><span className="ml-2">Duplicate</span></DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => onDeleteClick(check)} className="cursor-pointer font-mono text-destructive focus:text-destructive"><Trash2 className="w-3 h-3" /><span className="ml-2">Delete</span></DropdownMenuItem>
              </DropdownMenuContent>
            )}
          </DropdownMenu>
        </div>
      </TableCell>
    </>
  );

  if (draggable) {
    return (
      <SortableCheckRow id={check.id} disabled={false} className={rowClassName} rowRef={rowRef} style={rowStyle}>
        {cells}
      </SortableCheckRow>
    );
  }
  return <TableRow ref={rowRef} className={rowClassName} style={rowStyle}>{cells}</TableRow>;
});
