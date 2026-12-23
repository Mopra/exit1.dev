import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import {
    MoreVertical,
    Folder,
    Play,
    Power,
    PowerOff,
    Trash2,
    ExternalLink,
    Plus,
    Loader2,
    Edit,
    Clock,
    GripVertical,
    Check,
    Wrench,
    CheckCircle,
    Repeat,
    CalendarX2,
    SquarePen,
    Sparkles,
    Copy,
    Radio
} from 'lucide-react';
import {
    IconButton,
    StatusBadge,
    SSLTooltip,
    Tooltip,
    TooltipTrigger,
    TooltipContent,
    Badge,
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubTrigger,
    DropdownMenuSubContent,
    glassClasses,
    Button,
    CHECK_INTERVALS,
    GlowCard
} from '../ui';
import type { Website } from '../../types';
import { cn } from "../../lib/utils";
import { getRegionLabel, getTypeIcon, getTypeLabel, getSSLCertificateStatus, formatRecurringSummary, formatMaintenanceDuration, isDomainOnlyCheck } from '../../lib/check-utils';
import { getDomainStatusBadge } from '../../hooks/useDomainIntelligence';
import { getFolderBadgeClasses } from '../../lib/folder-utils';
import { formatLastChecked, formatResponseTime, highlightText } from '../../utils/formatters.tsx';
import { replayClass, useChangeCount } from '../../hooks/useChangeCount';
import { TweenNumber } from '../ui/TweenNumber';
import { CheckCountdown } from './CheckCountdown';
import { SeverityBadge } from './SeverityBadge';
import { SilentCheckLabel, type SilentState } from './SilentCheckLabel';
import { MethodNotAcceptedLabel } from './MethodNotAccepted';
import { methodNotAccepted } from '../../lib/method-not-accepted';
import { CopyGlyph, useCopiedKey } from '../ui/CopyGlyph';

const NeverCheckedOverlay: React.FC<{ onCheckNow: () => void }> = ({ onCheckNow }) => {
    return (
        <div className={`mt-1 ${glassClasses} rounded-md p-2 flex items-center justify-between`}>
            <div className="flex items-center gap-2">
                <span className="relative flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-primary"></span>
                </span>
                <Clock className="w-3 h-3 text-primary" />
                <span className="text-xs font-medium">In Queue</span>
            </div>
            <Button
                onClick={(e) => {
                    e.stopPropagation();
                    onCheckNow();
                }}
                size="sm"
                variant="ghost"
                className="text-xs h-7 px-2 cursor-pointer"
                aria-label="Check now"
            >
                Check Now
            </Button>
        </div>
    );
};

export interface CheckCardProps {
    check: Website;
    isSelected?: boolean;
    onSelect?: (id: string, event?: React.MouseEvent) => void;
    onCheckNow: (id: string) => void;
    onToggleStatus: (id: string, disabled: boolean) => void;
    onEdit: (check: Website) => void;
    onDuplicate?: (check: Website) => void;
    onDelete: (check: Website) => void;
    onToggleMaintenance?: (check: Website) => void;
    onCancelScheduledMaintenance?: (check: Website) => void;
    onEditRecurringMaintenance?: (check: Website) => void;
    onDeleteRecurringMaintenance?: (check: Website) => void;
    onSetFolder?: (id: string, folder: string | null) => void | Promise<void>;
    openNewFolderDialog?: (check: Website) => void;
    isNano?: boolean;
    isOptimisticallyUpdating?: boolean;
    isFolderUpdating?: boolean;
    isManuallyChecking?: boolean;
    /**
     * Tier 2b (firestore-write-reduction.md): live fields render from
     * Firestore (WS fallback) — timing data may be up to an hour stale,
     * so the countdown renders a stale marker instead.
     */
    isStale?: boolean;
    /** Set when no one is told if this check goes down. */
    silent?: SilentState;
    onTurnOnEmail?: (id: string) => void;
    /** Changes this check's request method to GET. Left out for viewers. */
    onUseGet?: (id: string) => void;
    searchQuery?: string;
    folderOptions?: string[];
    hideCheckbox?: boolean;
    folderColor?: string;
    className?: string;
    showDragHandle?: boolean;
    draggable?: boolean;
    onDragStart?: (e: React.DragEvent) => void;
    onDragEnd?: (e: React.DragEvent) => void;
}

export const CheckCard: React.FC<CheckCardProps> = React.memo(function CheckCard({
    check,
    isSelected = false,
    onSelect,
    onCheckNow,
    onToggleStatus,
    onEdit,
    onDuplicate,
    onDelete,
    onToggleMaintenance,
    onCancelScheduledMaintenance,
    onEditRecurringMaintenance,
    onDeleteRecurringMaintenance,
    onSetFolder,
    openNewFolderDialog,
    isNano = false,
    isOptimisticallyUpdating = false,
    isFolderUpdating = false,
    isManuallyChecking = false,
    isStale = false,
    silent,
    onTurnOnEmail,
    onUseGet,
    searchQuery = '',
    folderOptions = [],
    hideCheckbox = false,
    className,
    folderColor, // Optional custom color for folder badge
    showDragHandle = false,
    draggable = false,
    onDragStart,
    onDragEnd
}) {
    const navigate = useNavigate();
    // Tick timer for sub-minute checks so "Xs ago" updates in real-time
    const isSubMinute = !check.disabled && check.checkFrequency !== undefined && check.checkFrequency < 1;
    const [, setTick] = useState(0);
    useEffect(() => {
        if (!isSubMinute) return;
        const id = setInterval(() => setTick(t => t + 1), 5000);
        return () => clearInterval(id);
    }, [isSubMinute]);

    const sslStatus = getSSLCertificateStatus(check);
    const regionLabel = getRegionLabel(check.checkRegion);
    const isOffline = check.status === 'offline';
    const isDomainOnly = isDomainOnlyCheck(check);
    const methodProblem = methodNotAccepted(check);
    // A fresh probe result sweeps a band of the status colour across the card.
    const probes = useChangeCount(check.lastChecked);
    const sweep = check.lastChecked ? replayClass('live-sweep', probes) : '';
    const [copied, markCopied] = useCopiedKey();
    const displayUrl = isDomainOnly
      ? (check.domainExpiry?.domain ?? check.url.replace(/^domain:\/\//, ''))
      : check.url;

    return (
        <GlowCard
            className={cn(
                "relative p-4 space-y-3 cursor-pointer transition-all duration-200 group flex flex-col justify-between h-full",
                check.disabled && !check.maintenanceMode && "opacity-50",
                check.maintenanceMode && "ring-1 ring-warning/30 border-l-2 border-l-warning",
                isOffline && !check.maintenanceMode && "ring-1 ring-destructive/20",
                isOptimisticallyUpdating && !isFolderUpdating && "animate-pulse bg-primary/5",
                sweep,
                sweep && isOffline && "live-sweep-down",
                draggable && "cursor-grab active:cursor-grabbing",
                className
            )}
            onClick={() => onEdit(check)}
            draggable={draggable}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
        >
            {/* Drag Handle - visible on hover when enabled */}
            {showDragHandle && (
                <div 
                    className="absolute left-0 top-0 bottom-0 w-6 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-grab active:cursor-grabbing bg-gradient-to-r from-muted/50 to-transparent rounded-l-xl"
                    onMouseDown={(e) => e.stopPropagation()}
                >
                    <GripVertical className="size-4 text-muted-foreground" />
                </div>
            )}

            {/* Header Row */}
            <div className="flex items-start justify-between gap-3 min-h-[28px]">
                {/* Selection Checkbox Space */}
                <div className="flex items-center gap-3">
                    {!hideCheckbox && (
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                onSelect?.(check.id, e);
                            }}
                            className={`w-4 h-4 border-2 border-muted-foreground rounded transition-colors duration-150 mt-1 ${isSelected ? 'bg-muted-foreground' : ''} hover:border-foreground cursor-pointer flex items-center justify-center`}
                            title={isSelected ? 'Deselect' : 'Select'}
                        >
                            {isSelected && (
                                <Check className="w-2.5 h-2.5 text-background" />
                            )}
                        </button>
                    )}
                </div>

                {/* Status and SSL */}
                <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
                    {!isDomainOnly && check.type !== 'dns' && (
                        <SSLTooltip sslCertificate={check.sslCertificate} url={check.url}>
                            <div className="cursor-help">
                                <sslStatus.icon
                                    className={`w-4 h-4 ${sslStatus.color}`}
                                />
                            </div>
                        </SSLTooltip>
                    )}
                    {isDomainOnly ? (() => {
                        const di = check.domainExpiry;
                        const badge = getDomainStatusBadge(
                            di?.status ?? 'unknown',
                            di?.daysUntilExpiry,
                            { lastCheckedAt: di?.lastCheckedAt, lastError: di?.lastError },
                        );
                        return <Badge variant={badge.variant}>{badge.label}</Badge>;
                    })() : (
                        <StatusBadge
                            status={check.maintenanceMode ? 'maintenance' : check.disabled ? 'disabled' : check.status}
                            tooltip={{
                                httpStatus: check.type === 'ping' || check.type === 'websocket' ? undefined : check.lastStatusCode,
                                latencyMsP50: check.responseTime,
                                lastCheckTs: check.lastChecked,
                                failureReason: check.maintenanceMode ? (check.maintenanceReason || 'In maintenance') : check.lastError,
                                ssl: check.sslCertificate
                                    ? {
                                        valid: check.sslCertificate.valid,
                                        daysUntilExpiry: check.sslCertificate.daysUntilExpiry,
                                    }
                                    : undefined,
                            }}
                        />
                    )}

                    {/* Actions */}
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <IconButton
                                icon={<MoreVertical className="w-4 h-4" />}
                                size="sm"
                                variant="ghost"
                                aria-label="More actions"
                                className="text-muted-foreground hover:text-primary hover:bg-primary/10 pointer-events-auto p-1 transition-colors cursor-pointer"
                                onClick={(e) => e.stopPropagation()}
                            />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className={`${glassClasses} z-[55]`}>
                            <DropdownMenuItem
                                onClick={(e) => {
                                    e.stopPropagation();
                                    navigate(`/checks/${check.id}`);
                                }}
                                className="cursor-pointer font-mono"
                            >
                                <Radio className="w-3 h-3" />
                                <span className="ml-2">View details</span>
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            {!isDomainOnly && (
                            <DropdownMenuItem
                                onClick={(e) => {
                                    e.stopPropagation();
                                    if (!check.disabled && !isManuallyChecking) {
                                        onCheckNow(check.id);
                                    }
                                }}
                                disabled={check.disabled || isManuallyChecking}
                                className="cursor-pointer font-mono"
                            >
                                {isManuallyChecking ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                                <span className="ml-2">{isManuallyChecking ? 'Checking...' : 'Check now'}</span>
                            </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onToggleStatus(check.id, !check.disabled);
                                }}
                                className="cursor-pointer font-mono"
                            >
                                {check.disabled ? <Power className="w-3 h-3" /> : <PowerOff className="w-3 h-3" />}
                                <span className="ml-2">{check.disabled ? 'Enable' : 'Disable'}</span>
                            </DropdownMenuItem>
                            {!isDomainOnly && onToggleMaintenance && (
                                <DropdownMenuItem
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onToggleMaintenance(check);
                                    }}
                                    className="cursor-pointer font-mono"
                                    disabled={check.disabled}
                                >
                                    {check.maintenanceMode
                                        ? <CheckCircle className="w-3 h-3 text-primary" />
                                        : <Wrench className="w-3 h-3 text-warning" />
                                    }
                                    <span className="ml-2">{check.maintenanceMode ? 'Exit Maintenance' : 'Enter Maintenance'}</span>
                                    {!isNano && !check.maintenanceMode && (
                                        <Sparkles className="w-3 h-3 text-tier-pro/90 ml-auto" />
                                    )}
                                </DropdownMenuItem>
                            )}
                            {onCancelScheduledMaintenance && check.maintenanceScheduledStart && (
                                <DropdownMenuItem
                                    onClick={(e) => { e.stopPropagation(); onCancelScheduledMaintenance(check); }}
                                    className="cursor-pointer font-mono"
                                >
                                    <CalendarX2 className="w-3 h-3 text-warning" />
                                    <span className="ml-2">Cancel Scheduled</span>
                                </DropdownMenuItem>
                            )}
                            {onEditRecurringMaintenance && check.maintenanceRecurring && (
                                <DropdownMenuItem
                                    onClick={(e) => { e.stopPropagation(); onEditRecurringMaintenance(check); }}
                                    className="cursor-pointer font-mono"
                                >
                                    <SquarePen className="w-3 h-3 text-warning" />
                                    <span className="ml-2">Edit Recurring</span>
                                </DropdownMenuItem>
                            )}
                            {onDeleteRecurringMaintenance && check.maintenanceRecurring && (
                                <DropdownMenuItem
                                    onClick={(e) => { e.stopPropagation(); onDeleteRecurringMaintenance(check); }}
                                    className="cursor-pointer font-mono text-destructive"
                                >
                                    <Trash2 className="w-3 h-3" />
                                    <span className="ml-2">Delete Recurring</span>
                                </DropdownMenuItem>
                            )}
                            {!isDomainOnly && (
                            <DropdownMenuItem
                                onClick={(e) => {
                                    e.stopPropagation();
                                    window.open(check.url, '_blank', 'noopener,noreferrer');
                                }}
                                className="cursor-pointer font-mono"
                            >
                                <ExternalLink className="w-3 h-3" />
                                <span className="ml-2">Open URL</span>
                            </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />

                            {onSetFolder && (
                                <DropdownMenuSub>
                                    <DropdownMenuSubTrigger
                                        className="cursor-pointer font-mono"
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        <Folder className="w-3 h-3" />
                                        <span className="ml-2">Move to folder</span>
                                    </DropdownMenuSubTrigger>
                                    <DropdownMenuSubContent className={`${glassClasses}`}>
                                        <DropdownMenuItem
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onSetFolder(check.id, null);
                                            }}
                                            className="cursor-pointer font-mono"
                                        >
                                            <span>Unsorted</span>
                                        </DropdownMenuItem>
                                        {folderOptions.map((f) => (
                                            <DropdownMenuItem
                                                key={f}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    onSetFolder(check.id, f);
                                                }}
                                                className="cursor-pointer font-mono"
                                            >
                                                <span className="truncate max-w-[220px]">{f}</span>
                                            </DropdownMenuItem>
                                        ))}
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openNewFolderDialog?.(check);
                                            }}
                                            className="cursor-pointer font-mono"
                                        >
                                            <Plus className="w-3 h-3" />
                                            <span className="ml-2">New folder…</span>
                                        </DropdownMenuItem>
                                    </DropdownMenuSubContent>
                                </DropdownMenuSub>
                            )}

                            <DropdownMenuItem
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onEdit(check);
                                }}
                                className="cursor-pointer font-mono"
                            >
                                <Edit className="w-3 h-3" />
                                <span className="ml-2">Edit</span>
                            </DropdownMenuItem>
                            {!isDomainOnly && onDuplicate && (
                                <DropdownMenuItem
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onDuplicate(check);
                                    }}
                                    className="cursor-pointer font-mono"
                                >
                                    <Copy className="w-3 h-3" />
                                    <span className="ml-2">Duplicate</span>
                                </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onDelete(check);
                                }}
                                className="cursor-pointer font-mono text-destructive focus:text-destructive"
                            >
                                <Trash2 className="w-3 h-3" />
                                <span className="ml-2">Delete</span>
                            </DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            </div>

            {/* Name and URL */}
            <div className="space-y-1">
                <div className="font-medium font-sans text-foreground flex items-center gap-2">
                    {highlightText(check.name, searchQuery)}
                </div>
                <div className="text-sm font-mono text-muted-foreground break-all">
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
                            <Badge variant="secondary" className={cn(
                                "font-mono text-[11px]",
                                getFolderBadgeClasses(folderColor)
                            )}>
                                {(check.folder ?? '').trim()}
                            </Badge>
                        )}
                        {regionLabel && (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Badge variant="outline" className="font-mono text-[11px] cursor-default">
                                        {regionLabel.short}
                                    </Badge>
                                </TooltipTrigger>
                                <TooltipContent className={`${glassClasses}`}>
                                    <span className="text-xs font-mono">Region: {regionLabel.long}</span>
                                </TooltipContent>
                            </Tooltip>
                        )}
                        {!check.maintenanceMode && check.maintenanceScheduledStart && (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Badge variant="outline" className="font-mono text-[11px] cursor-default border-warning/40 text-warning">
                                        <Clock className="w-3 h-3 mr-1" />
                                        Scheduled
                                    </Badge>
                                </TooltipTrigger>
                                <TooltipContent className={`${glassClasses}`}>
                                    <span className="text-xs font-mono">
                                        {new Date(check.maintenanceScheduledStart).toLocaleString()} for {formatMaintenanceDuration(check.maintenanceScheduledDuration ?? 0)}
                                    </span>
                                </TooltipContent>
                            </Tooltip>
                        )}
                        {!check.maintenanceMode && check.maintenanceRecurring && (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Badge variant="outline" className="font-mono text-[11px] cursor-default border-warning/40 text-warning">
                                        <Repeat className="w-3 h-3 mr-1" />
                                        Recurring
                                    </Badge>
                                </TooltipTrigger>
                                <TooltipContent className={`${glassClasses}`}>
                                    <span className="text-xs font-mono">{formatRecurringSummary(check.maintenanceRecurring)}</span>
                                </TooltipContent>
                            </Tooltip>
                        )}
                    </div>
                )}
            </div>

            {/* Details Grid */}
            <div className="grid grid-cols-2 gap-3 text-sm">
                {/* Type */}
                <div className="flex items-center gap-2">
                    {getTypeIcon(check.type)}
                    <span className="font-mono text-muted-foreground">
                        {getTypeLabel(check.type)}
                    </span>
                </div>

                {/* Response Time */}
                <div className="font-mono text-muted-foreground text-right flex justify-end">
                    {isDomainOnly ? '—' : <TweenNumber value={check.responseTime} format={formatResponseTime} />}
                </div>

                {/* Last Checked. Domain-only checks keep the static formatter
                    because the cadence is adaptive (no nextCheckAt to count
                    down against). Everything else gets the live ticker. */}
                <div className="col-span-2">
                    {isDomainOnly ? (
                        <div className="flex items-center gap-2">
                            <Clock className="w-3 h-3 text-muted-foreground" />
                            <span className="font-mono text-muted-foreground">
                                {check.domainExpiry?.lastCheckedAt
                                    ? formatLastChecked(check.domainExpiry.lastCheckedAt)
                                    : 'Never'}
                            </span>
                        </div>
                    ) : (
                        <CheckCountdown
                            lastChecked={check.lastChecked}
                            // Paused checks have no next run, so no countdown or "Checking…".
                            nextCheckAt={check.disabled ? undefined : check.nextCheckAt}
                            fullWidthBar
                            stale={isStale}
                        />
                    )}
                </div>

                {/* Check Interval */}
                <div className="flex items-center gap-2 col-span-2">
                    <Clock className="w-3 h-3 text-muted-foreground" />
                    <span className="font-mono text-muted-foreground">
                        {isDomainOnly ? 'Adaptive' : (() => {
                            const seconds = Math.round((check.checkFrequency ?? 10) * 60);
                            const interval = CHECK_INTERVALS.find(i => i.value === seconds);
                            return interval ? interval.label : seconds < 60 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;
                        })()}
                    </span>
                </div>
            </div>

            {/* Heartbeat Ping URL */}
            {check.type === 'heartbeat' && check.heartbeatToken && (
                <div className="space-y-1.5 mt-1">
                    <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Ping URL</div>
                    <div className="flex items-center gap-1.5">
                        <code className="text-[10px] bg-muted/50 px-1.5 py-0.5 rounded font-mono flex-1 truncate">
                            {`https://vps.exit1.dev/heartbeat/${check.heartbeatToken}`}
                        </code>
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <IconButton
                                    icon={<CopyGlyph copied={copied === 'ping'} className="w-4 h-4" />}
                                    size="sm"
                                    variant="ghost"
                                    aria-label="Copy ping URL"
                                    onClick={(e: React.MouseEvent) => {
                                        e.stopPropagation();
                                        navigator.clipboard
                                            .writeText(`https://vps.exit1.dev/heartbeat/${check.heartbeatToken}`)
                                            .then(() => markCopied('ping'), () => {});
                                    }}
                                />
                            </TooltipTrigger>
                            <TooltipContent>Copy ping URL</TooltipContent>
                        </Tooltip>
                    </div>
                    {check.lastPingAt ? (
                        <div className="text-[10px] text-muted-foreground">
                            Last ping: {formatLastChecked(check.lastPingAt)}
                        </div>
                    ) : null}
                    {check.lastPingMetadata && (
                        <div className="text-[10px] text-muted-foreground flex gap-2">
                            {check.lastPingMetadata.status && <span>Status: {check.lastPingMetadata.status}</span>}
                            {check.lastPingMetadata.duration != null && <span>{check.lastPingMetadata.duration}ms</span>}
                            {check.lastPingMetadata.message && <span>{check.lastPingMetadata.message}</span>}
                        </div>
                    )}
                </div>
            )}

            {/* DNS Records */}
            {check.type === 'dns' && check.dnsMonitoring?.lastResult && Object.keys(check.dnsMonitoring.lastResult).length > 0 && (
                <div className="space-y-2 mt-1">
                    <div className="space-y-1.5">
                        {check.dnsMonitoring.recordTypes.map((rt: string) => {
                            const result = check.dnsMonitoring?.lastResult?.[rt];
                            const baseline = check.dnsMonitoring?.baseline?.[rt];
                            const hasChanged = baseline && result &&
                                JSON.stringify(baseline.values) !== JSON.stringify(result.values);
                            return (
                                <div key={rt} className="flex items-start gap-2 text-xs">
                                    <span className={cn(
                                        "font-mono font-medium min-w-[3.5rem] shrink-0",
                                        hasChanged ? "text-destructive" : "text-muted-foreground"
                                    )}>
                                        {rt}
                                    </span>
                                    <div className="font-mono text-muted-foreground truncate">
                                        {result?.values.length
                                            ? result.values.join(', ')
                                            : <span className="text-muted-foreground/50">—</span>
                                        }
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                    {check.dnsMonitoring.changes && check.dnsMonitoring.changes.length > 0 && (
                        <div className="flex items-center gap-1.5 text-xs">
                            <Badge variant="outline" className="font-mono text-[10px] border-destructive/40 text-destructive">
                                {check.dnsMonitoring.changes.length} change{check.dnsMonitoring.changes.length !== 1 ? 's' : ''} detected
                            </Badge>
                        </div>
                    )}
                </div>
            )}

            {/* Never Checked - Mobile inline banner */}
            {!check.lastChecked && !check.disabled && !isDomainOnly && (
                <NeverCheckedOverlay onCheckNow={() => onCheckNow(check.id)} />
            )}
        </GlowCard>
    );
});

export default CheckCard;
