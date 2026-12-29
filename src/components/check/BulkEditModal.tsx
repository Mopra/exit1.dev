import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '../ui/dialog';
import { Button } from '../ui/Button';
import { Label } from '../ui/Label';
import { Checkbox } from '../ui/checkbox';
import { Switch } from '../ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/Select';
import CheckIntervalSelector, { formatIntervalLabel } from '../ui/CheckIntervalSelector';
import { cheapestDnsTier } from '@/lib/subscription';
import { Input } from '../ui/Input';
import { Badge } from '../ui/Badge';
import { Slider } from '../ui/slider';
import { X, Shield } from 'lucide-react';
import { useAdmin } from '@/hooks/useAdmin';
import { usePlan } from '@/hooks/usePlan';
import { SEVERITY_LABELS } from '@/lib/severity';
import { MOVABLE_REGIONS, describeRegionPlan, planRegionMove, type MovableRegion } from '@/lib/bulk-region';
import type { Website } from '@/types';

export interface BulkEditSettings {
  checkFrequency?: number;
  immediateRecheckEnabled?: boolean;
  downConfirmationAttempts?: number;
  expectedStatusCodes?: number[];
  checkRegionOverride?: 'us-central1' | 'europe-west1' | 'asia-southeast1' | 'vps-eu-1' | 'vps-us-1' | null;
  timezone?: string | null;
  domainAlertThresholds?: number[];
  // P1–P5 alert importance — integrations map it to notification priority and
  // cap every alert the check sends. null = clear back to default priority.
  severity?: 1 | 2 | 3 | 4 | 5 | null;
  // Admin-only: surface these checks as public uptime landing pages (exit1.dev/status).
  public?: boolean;
  /** Turn email alerts on. Saved in the email settings, not on the check. */
  emailAlerts?: true;
}

interface BulkEditModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedCount: number;
  /** The checks behind selectedCount, to say up front which ones can change region. */
  selectedChecks: Website[];
  onApply: (
    settings: BulkEditSettings,
    onProgress: (done: number, total: number) => void,
  ) => Promise<void>;
  minIntervalSeconds?: number;
  isNano?: boolean;
  /** Where email alerts would go. Undefined hides the option. */
  emailTo?: string;
}

export function BulkEditModal({
  open,
  onOpenChange,
  selectedCount,
  selectedChecks,
  onApply,
  minIntervalSeconds = 120,
  emailTo,
}: BulkEditModalProps) {
  const { isAdmin } = useAdmin();
  // Same rule as the single check form. The server enforces it again.
  const { regionChoice: canPickRegion, limits } = usePlan();
  // DNS has its own, slower floor. One DNS check in the selection sets it for all.
  const dnsFloor = selectedChecks.some((c) => c.type === 'dns') ? limits.minDnsIntervalSeconds ?? 0 : 0;
  const intervalFloor = Math.max(minIntervalSeconds, dnsFloor);
  const dnsLimitsInterval = intervalFloor > minIntervalSeconds;
  // Track which fields should be updated
  const [turnOnEmail, setTurnOnEmail] = useState(false);
  const [updateInterval, setUpdateInterval] = useState(false);
  const [updateRecheck, setUpdateRecheck] = useState(false);
  const [updateRetries, setUpdateRetries] = useState(false);
  const [updateStatusCodes, setUpdateStatusCodes] = useState(false);
  const [updateRegion, setUpdateRegion] = useState(false);
  const [updateTimezone, setUpdateTimezone] = useState(false);
  const [updateDomainThresholds, setUpdateDomainThresholds] = useState(false);
  const [updateSeverity, setUpdateSeverity] = useState(false);
  const [updatePublic, setUpdatePublic] = useState(false);
  const [publicEnabled, setPublicEnabled] = useState(true);

  // Field values
  const [pickedInterval, setInterval] = useState(300); // 5 minutes default
  const interval = Math.max(pickedInterval, intervalFloor);
  const [recheckEnabled, setRecheckEnabled] = useState(true);
  const [retries, setRetries] = useState<number | ''>(4);
  const [statusCodesInput, setStatusCodesInput] = useState('200, 201, 204, 301, 302');
  const [region, setRegion] = useState<MovableRegion | ''>('');
  const [timezone, setTimezone] = useState<string>('_utc');
  const [domainThresholds, setDomainThresholds] = useState<number[]>([30, 14, 7, 1]);
  const [newThresholdInput, setNewThresholdInput] = useState('');
  const [severity, setSeverity] = useState<1 | 2 | 3 | 4 | 5>(3);
  const [severityUseDefault, setSeverityUseDefault] = useState(false);

  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const regionPlan = canPickRegion && updateRegion && region ? planRegionMove(selectedChecks, region) : null;
  // Held while applying: the checks update as they move, so the live plan would
  // count down to "no checks to move" under the user's eyes.
  const [runningPlan, setRunningPlan] = useState<typeof regionPlan>(null);
  const shownPlan = runningPlan ?? regionPlan;

  const handleApply = async () => {
    const settings: BulkEditSettings = {};

    if (updateInterval) {
      settings.checkFrequency = interval / 60; // Convert seconds to minutes (fractional for sub-minute intervals)
    }
    if (updateRecheck) {
      settings.immediateRecheckEnabled = recheckEnabled;
    }
    if (updateRetries) {
      if (typeof retries === 'number') settings.downConfirmationAttempts = retries;
    }
    if (updateStatusCodes) {
      const codes = statusCodesInput
        .split(/[,\s]+/)
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => !isNaN(n) && n >= 100 && n <= 599);
      if (codes.length > 0) {
        settings.expectedStatusCodes = codes;
      }
    }
    if (regionPlan && region && regionPlan.move.length > 0) {
      settings.checkRegionOverride = region;
    }
    if (updateTimezone) {
      settings.timezone = timezone === '_utc' ? null : timezone;
    }
    if (updateDomainThresholds && domainThresholds.length > 0) {
      settings.domainAlertThresholds = domainThresholds;
    }
    if (updateSeverity) {
      settings.severity = severityUseDefault ? null : severity;
    }
    if (updatePublic && isAdmin) {
      settings.public = publicEnabled;
    }

    if (turnOnEmail) {
      settings.emailAlerts = true;
    }

    // Only apply if at least one setting is selected
    if (Object.keys(settings).length === 0) {
      return;
    }

    setLoading(true);
    setRunningPlan(regionPlan);
    try {
      await onApply(settings, (done, total) => setProgress({ done, total }));
      onOpenChange(false);
      // Reset form
      setTurnOnEmail(false);
      setUpdateInterval(false);
      setUpdateRecheck(false);
      setUpdateRetries(false);
      setUpdateStatusCodes(false);
      setUpdateRegion(false);
      setRegion('');
      setUpdateTimezone(false);
      setUpdateDomainThresholds(false);
      setUpdateSeverity(false);
      setUpdatePublic(false);
    } catch (error) {
      // The caller shows the message. Stay open with the selection intact:
      // applying again only touches the checks that are left.
      console.warn('Bulk edit failed:', error);
    } finally {
      setLoading(false);
      setProgress(null);
      setRunningPlan(null);
    }
  };

  const hasOtherChanges = turnOnEmail || updateInterval || updateRecheck || updateRetries || updateStatusCodes || updateTimezone || updateDomainThresholds || updateSeverity || (updatePublic && isAdmin);
  // A ticked region needs a choice, and on its own it needs a check to move.
  const hasChanges = updateRegion && canPickRegion
    ? regionPlan !== null && (hasOtherChanges || regionPlan.move.length > 0)
    : hasOtherChanges;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Bulk Edit</DialogTitle>
          <DialogDescription>
            Update {selectedCount} check{selectedCount !== 1 ? 's' : ''}. Only checked options will be applied.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {emailTo !== undefined && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="turn-on-email"
                  checked={turnOnEmail}
                  onCheckedChange={(checked) => setTurnOnEmail(checked === true)}
                />
                <Label htmlFor="turn-on-email" className="cursor-pointer">
                  Turn on email alerts
                </Label>
              </div>
              {turnOnEmail && emailTo && (
                <p className="ml-6 text-xs text-muted-foreground break-all">Down alerts go to {emailTo}.</p>
              )}
            </div>
          )}

          {/* Check Interval */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-interval"
                checked={updateInterval}
                onCheckedChange={(checked) => setUpdateInterval(checked === true)}
              />
              <Label htmlFor="update-interval" className="cursor-pointer">
                Check Interval
              </Label>
            </div>
            {updateInterval && (
              <div className="ml-6">
                <CheckIntervalSelector
                  value={interval}
                  onChange={setInterval}
                  label=""
                  minSeconds={intervalFloor}
                  tierForInterval={dnsLimitsInterval ? cheapestDnsTier : undefined}
                  helperText={dnsLimitsInterval ? `The selection has DNS checks. The fastest DNS interval on your plan is ${formatIntervalLabel(intervalFloor)}.` : undefined}
                />
              </div>
            )}
          </div>

          {/* Re-check on failure */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-recheck"
                checked={updateRecheck}
                onCheckedChange={(checked) => setUpdateRecheck(checked === true)}
              />
              <Label htmlFor="update-recheck" className="cursor-pointer">
                Re-check on Failure
              </Label>
            </div>
            {updateRecheck && (
              <div className="ml-6 flex items-center justify-between py-2">
                <span className="text-sm text-muted-foreground">
                  Auto re-check after 30s
                </span>
                <Switch
                  checked={recheckEnabled}
                  onCheckedChange={setRecheckEnabled}
                />
              </div>
            )}
          </div>

          {/* Retries before offline */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-retries"
                checked={updateRetries}
                onCheckedChange={(checked) => setUpdateRetries(checked === true)}
              />
              <Label htmlFor="update-retries" className="cursor-pointer">
                Retries Before Offline
              </Label>
            </div>
            {updateRetries && (
              <div className="ml-6 flex items-center gap-2">
                <Input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={typeof retries === 'number' ? retries : ''}
                  onChange={(e) => {
                    const raw = e.target.value.replace(/[^0-9]/g, '');
                    if (raw === '') {
                      setRetries('');
                    } else {
                      const val = parseInt(raw, 10);
                      if (val >= 1 && val <= 99) {
                        setRetries(val);
                      }
                    }
                  }}
                  className="w-20"
                />
                <span className="text-sm text-muted-foreground">failures</span>
              </div>
            )}
          </div>

          {/* Expected Status Codes */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-status-codes"
                checked={updateStatusCodes}
                onCheckedChange={(checked) => setUpdateStatusCodes(checked === true)}
              />
              <Label htmlFor="update-status-codes" className="cursor-pointer">
                Expected Status Codes
              </Label>
            </div>
            {updateStatusCodes && (
              <div className="ml-6">
                <Input
                  value={statusCodesInput}
                  onChange={(e) => setStatusCodesInput(e.target.value)}
                  placeholder="200, 201, 204, 301, 302"
                  className="font-mono text-sm"
                />
              </div>
            )}
          </div>

          {/* Region */}
          {canPickRegion ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="update-region"
                  checked={updateRegion}
                  onCheckedChange={(checked) => setUpdateRegion(checked === true)}
                />
                <Label htmlFor="update-region" className="cursor-pointer">
                  Region
                </Label>
              </div>
              {updateRegion && (
                <div className="ml-6 space-y-2">
                  <Select value={region} onValueChange={(value) => setRegion(value as MovableRegion)}>
                    <SelectTrigger className="w-full" aria-label="Region">
                      <SelectValue placeholder="Choose a region" />
                    </SelectTrigger>
                    <SelectContent>
                      {MOVABLE_REGIONS.map((r) => (
                        <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {shownPlan && region && (
                    <div className="space-y-1 text-xs text-muted-foreground break-words" aria-live="polite">
                      {describeRegionPlan(shownPlan, region).map((line) => (
                        <p key={line}>{line}</p>
                      ))}
                      {shownPlan.move.length > 0 && (
                        <p>History is kept. The live chart starts over in the new region.</p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-4 text-sm">
              <span className="font-medium">Region</span>
              <span className="text-muted-foreground">Europe eu-1, Frankfurt, DE</span>
            </div>
          )}

          {/* Notification Timezone */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-timezone"
                checked={updateTimezone}
                onCheckedChange={(checked) => setUpdateTimezone(checked === true)}
              />
              <Label htmlFor="update-timezone" className="cursor-pointer">
                Notification Timezone
              </Label>
            </div>
            {updateTimezone && (
              <div className="ml-6">
                <Select
                  value={timezone}
                  onValueChange={setTimezone}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="_utc">UTC (default)</SelectItem>
                    <SelectItem value="America/New_York">Eastern Time (US)</SelectItem>
                    <SelectItem value="America/Chicago">Central Time (US)</SelectItem>
                    <SelectItem value="America/Denver">Mountain Time (US)</SelectItem>
                    <SelectItem value="America/Los_Angeles">Pacific Time (US)</SelectItem>
                    <SelectItem value="Europe/London">London (GMT/BST)</SelectItem>
                    <SelectItem value="Europe/Paris">Paris (CET)</SelectItem>
                    <SelectItem value="Europe/Berlin">Berlin (CET)</SelectItem>
                    <SelectItem value="Asia/Kolkata">India (IST)</SelectItem>
                    <SelectItem value="Asia/Singapore">Singapore (SGT)</SelectItem>
                    <SelectItem value="Asia/Tokyo">Tokyo (JST)</SelectItem>
                    <SelectItem value="Australia/Sydney">Sydney (AEST)</SelectItem>
                    <SelectItem value="Pacific/Auckland">Auckland (NZST)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          {/* Domain Alert Thresholds */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-domain-thresholds"
                checked={updateDomainThresholds}
                onCheckedChange={(checked) => setUpdateDomainThresholds(checked === true)}
              />
              <Label htmlFor="update-domain-thresholds" className="cursor-pointer">
                Domain Alert Thresholds
              </Label>
            </div>
            {updateDomainThresholds && (
              <div className="ml-6 space-y-2">
                <div className="flex flex-wrap gap-1.5">
                  {domainThresholds.map(threshold => (
                    <Badge
                      key={threshold}
                      variant="outline"
                      className="cursor-pointer hover:bg-destructive/10 hover:border-destructive/30 hover:text-destructive transition-colors text-xs"
                      onClick={() => setDomainThresholds(prev => prev.filter(t => t !== threshold))}
                    >
                      {threshold}d
                      <X className="h-3 w-3 ml-1" />
                    </Badge>
                  ))}
                  {domainThresholds.length === 0 && (
                    <span className="text-xs text-muted-foreground">No thresholds</span>
                  )}
                </div>
                <div className="flex gap-2">
                  <Input
                    type="number"
                    min={1}
                    max={365}
                    placeholder="Days (1-365)"
                    value={newThresholdInput}
                    onChange={(e) => setNewThresholdInput(e.target.value)}
                    className="h-8 text-sm"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = parseInt(newThresholdInput);
                        if (val >= 1 && val <= 365 && !domainThresholds.includes(val)) {
                          setDomainThresholds(prev => [...prev, val].sort((a, b) => b - a));
                          setNewThresholdInput('');
                        }
                      }
                    }}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 shrink-0"
                    type="button"
                    onClick={() => {
                      const val = parseInt(newThresholdInput);
                      if (val >= 1 && val <= 365 && !domainThresholds.includes(val)) {
                        setDomainThresholds(prev => [...prev, val].sort((a, b) => b - a));
                        setNewThresholdInput('');
                      }
                    }}
                  >
                    Add
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1">
                  {[
                    { label: 'Standard', thresholds: [30, 14, 7, 1] },
                    { label: 'Extended', thresholds: [60, 30, 14, 7, 1] },
                    { label: 'Minimal', thresholds: [7, 1] },
                  ].map(preset => (
                    <Button
                      key={preset.label}
                      variant="ghost"
                      size="sm"
                      className="h-6 text-xs px-2"
                      type="button"
                      onClick={() => setDomainThresholds([...preset.thresholds])}
                    >
                      {preset.label}
                    </Button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  Only applies to checks with Domain Intelligence enabled.
                </p>
              </div>
            )}
          </div>

          {/* Severity */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="update-severity"
                checked={updateSeverity}
                onCheckedChange={(checked) => setUpdateSeverity(checked === true)}
              />
              <Label htmlFor="update-severity" className="cursor-pointer">
                Severity
              </Label>
            </div>
            {updateSeverity && (
              <div className="ml-6 space-y-2">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="bulk-severity-default"
                    checked={severityUseDefault}
                    onCheckedChange={(checked) => setSeverityUseDefault(checked === true)}
                  />
                  <Label htmlFor="bulk-severity-default" className="cursor-pointer text-sm text-muted-foreground">
                    Use default priority (clear severity)
                  </Label>
                </div>
                <div className={severityUseDefault ? 'space-y-2 opacity-40 pointer-events-none select-none' : 'space-y-2'}>
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-muted-foreground">Alert importance</span>
                    <span className="text-sm font-medium">{severityUseDefault ? 'Default' : SEVERITY_LABELS[severity]}</span>
                  </div>
                  <Slider
                    min={1}
                    max={5}
                    step={1}
                    disabled={severityUseDefault}
                    value={[severity]}
                    onValueChange={(values) => setSeverity(values[0] as 1 | 2 | 3 | 4 | 5)}
                  />
                  <div className="flex justify-between px-0.5 text-[10px] text-muted-foreground/70">
                    <span>P1</span>
                    <span>P2</span>
                    <span>P3</span>
                    <span>P4</span>
                    <span>P5</span>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  Severity caps every alert these checks send. Default keeps each integration's own priority. Pushover only for now.
                </p>
              </div>
            )}
          </div>

          {/* Public landing pages (admin-only) */}
          {isAdmin && (
            <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.04] p-3">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="update-public"
                  checked={updatePublic}
                  onCheckedChange={(checked) => setUpdatePublic(checked === true)}
                />
                <Label htmlFor="update-public" className="flex items-center gap-1.5 cursor-pointer">
                  <Shield className="h-3.5 w-3.5 text-amber-500" />
                  Public landing page
                  <Badge variant="outline" className="ml-1 text-[10px] uppercase tracking-wider">Admin</Badge>
                </Label>
              </div>
              {updatePublic && (
                <div className="ml-6 flex items-center justify-between py-1">
                  <span className="text-sm text-muted-foreground">
                    {publicEnabled ? 'Publish to exit1.dev/status' : 'Remove from exit1.dev/status'}
                  </span>
                  <Switch checked={publicEnabled} onCheckedChange={setPublicEnabled} />
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={loading}
            className="cursor-pointer"
          >
            Cancel
          </Button>
          <Button
            onClick={handleApply}
            disabled={!hasChanges || loading}
            className="cursor-pointer"
          >
            {loading ? (progress ? `Applying ${progress.done} of ${progress.total}` : 'Applying...') : 'Apply'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
