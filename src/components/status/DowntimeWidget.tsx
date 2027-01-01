import React from 'react';
import { Clock } from 'lucide-react';
import { GlowCard } from '../ui';
import { HEARTBEAT_DAYS } from '../../lib/public-status-view';
import { combinedDowntimeMs, formatDowntime } from '../../lib/uptime-format';
import type { CustomLayoutWidget } from '../../types';

interface BadgeData {
  checkId: string;
  name: string;
  url: string;
  status?: string;
}

interface HeartbeatDay {
  day: number;
  status: 'online' | 'offline' | 'unknown';
  totalChecks: number;
  issueCount: number;
  onlineChecks: number;
  offlineChecks: number;
  upMs?: number;
  downMs?: number;
}

interface DowntimeWidgetProps {
  widget: CustomLayoutWidget;
  checks: BadgeData[];
  heartbeats: HeartbeatDay[][];  // Array of heartbeat arrays, one per check
  editMode: boolean;
}

const WARNING_LIMIT_MS = 48 * 60 * 60 * 1000; // Up to 2 days

const getDowntimeColor = (ms: number | null): string => {
  if (ms === null) return 'text-muted-foreground';
  if (ms === 0) return 'text-success';
  if (ms <= WARNING_LIMIT_MS) return 'text-warning';
  return 'text-destructive';
};

const getDowntimeBg = (ms: number | null): string => {
  if (ms === null || ms === 0) return '';
  if (ms <= WARNING_LIMIT_MS) return 'bg-warning/5 border-warning/20';
  return 'bg-destructive/5 border-destructive/20';
};

export const DowntimeWidget: React.FC<DowntimeWidgetProps> = ({
  widget,
  checks,
  heartbeats,
  editMode,
}) => {
  const isMultiCheck = checks.length > 1;
  const mode = widget.downtimeMode ?? 'total';
  const isAverage = mode === 'average';
  const downtimeMs = combinedDowntimeMs(heartbeats, mode);

  // Show check name only for single check and when enabled (default true for single, false for multi)
  const shouldShowCheckName = !isMultiCheck && (widget.showCheckName ?? true);

  if (checks.length === 0) {
    return (
      <GlowCard className="p-5 h-full flex flex-col items-center justify-center gap-2 border-dashed">
        <Clock className="w-8 h-8 text-muted-foreground/50" />
        <div className="text-sm text-muted-foreground text-center">
          No check selected
        </div>
        {editMode && (
          <span className="text-xs text-primary">Click to choose checks</span>
        )}
      </GlowCard>
    );
  }

  return (
    <GlowCard className={`p-5 h-full flex flex-col min-w-0 ${getDowntimeBg(downtimeMs)}`}>
      <div className="flex-1 flex flex-col items-center justify-center gap-1">
        <div className={`text-4xl font-bold tabular-nums ${getDowntimeColor(downtimeMs)}`}>
          {formatDowntime(downtimeMs)}
        </div>
        <div className="text-xs text-muted-foreground uppercase tracking-wide font-medium">
          {isAverage ? 'Avg Downtime' : 'Downtime'}
        </div>
        <div className="text-[10px] text-muted-foreground/70">Last {HEARTBEAT_DAYS} days</div>
      </div>

      {shouldShowCheckName && checks[0] && (
        <div className="text-sm font-semibold text-foreground truncate text-center mt-auto">
          {checks[0].name}
        </div>
      )}
    </GlowCard>
  );
};
