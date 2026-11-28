import { useEffect, useMemo, useState, useCallback, Fragment, memo } from 'react';
import { useAccountId } from '@/AccountProvider';
import { getFunctions } from 'firebase/functions';
import { httpsCallable } from '@/lib/callable';
import {
  Button,
  Input,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Progress,
  Alert,
  AlertTitle,
  AlertDescription,
  Switch,
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
  Label,
  Checkbox,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
  BulkActionsBar,
  type BulkAction,
  FeatureGate,
} from '../components/ui';
import { PageHeader, PageContainer } from '../components/layout';
import { AlertCircle, AlertTriangle, Loader2, MessageSquare, TestTube2, RotateCcw, ChevronDown, Save, CheckCircle2, XCircle, Search, Info, Minus, Plus, X, Folder } from 'lucide-react';
import type { WebhookEvent } from '../api/types';
import ChecksTableShell from '../components/check/ChecksTableShell';
import { FolderGroupHeaderRow } from '../components/check/FolderGroupHeaderRow';
import { useLocalStorage } from '../hooks/useLocalStorage';
import { usePlan } from '@/hooks/usePlan';
import { useAdmin } from '@/hooks/useAdmin';
import type { Website } from '../types';
import { toast } from 'sonner';
import { ALL_NOTIFICATION_EVENTS, SMS_DEFAULT_NOTIFICATION_EVENTS, whatsappNumberError, isSmsUnsupportedNumber, toWhatsappNumber } from '../lib/notification-shared';
import { useNotificationSettings } from '../hooks/useNotificationSettings';

// Firebase callable references at module scope to avoid recreating on every render
const functions = getFunctions();
const getSmsSettingsFn = httpsCallable(functions, 'getSmsSettings');
const saveSmsSettingsFn = httpsCallable(functions, 'saveSmsSettings');
const updateSmsPerCheckFn = httpsCallable(functions, 'updateSmsPerCheck');
const bulkUpdateSmsPerCheckFn = httpsCallable(functions, 'bulkUpdateSmsPerCheck');
const getSmsUsageFn = httpsCallable(functions, 'getSmsUsage');
const sendTestSmsFn = httpsCallable(functions, 'sendTestSms');

// ---------------------------------------------------------------------------
// SmsCheckRow — memoized row component
// ---------------------------------------------------------------------------

interface SmsCheckRowProps {
  check: Website;
  per: { enabled?: boolean; events?: WebhookEvent[] } | undefined;
  checkFilterMode: 'all' | 'include';
  defaultEvents: WebhookEvent[];
  showFolder: boolean;
  isSelected: boolean;
  isPending: boolean;
  onToggle: (checkId: string, value: boolean) => void;
  onEventsChange: (checkId: string, events: WebhookEvent[]) => void;
  onSelect: (checkId: string, selected: boolean) => void;
}

const SmsCheckRow = memo(function SmsCheckRow({
  check,
  per,
  checkFilterMode,
  defaultEvents,
  showFolder,
  isSelected,
  isPending,
  onToggle,
  onEventsChange,
  onSelect,
}: SmsCheckRowProps) {
  const perEnabled = per?.enabled;
  const perEvents = per?.events;
  const autoIncluded = checkFilterMode === 'all' && perEnabled !== false && !per;
  const effectiveOn = perEnabled === true || autoIncluded;
  const effectiveEvents = perEvents && perEvents.length > 0
    ? perEvents
    : autoIncluded
      ? (defaultEvents.length > 0 ? defaultEvents : SMS_DEFAULT_NOTIFICATION_EVENTS)
      : (effectiveOn ? SMS_DEFAULT_NOTIFICATION_EVENTS : []);
  const folderLabel = (check.folder ?? '').trim();

  return (
    <TableRow>
      <TableCell className="px-4 py-4">
        <Checkbox
          checked={isSelected}
          onCheckedChange={(checked) => onSelect(check.id, !!checked)}
          className="cursor-pointer"
        />
      </TableCell>
      <TableCell className="px-4 py-4">
        <div className="flex items-center gap-2">
          <Switch
            checked={effectiveOn}
            onCheckedChange={(v) => onToggle(check.id, v)}
            disabled={isPending}
            className="cursor-pointer"
          />
          {isPending && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
          {autoIncluded && (
            <span className="text-[10px] text-muted-foreground" title="Auto-included (all checks mode)">
              Auto
            </span>
          )}
        </div>
      </TableCell>
      <TableCell className="px-4 py-4">
        <div className="flex flex-col">
          <div className="font-medium text-sm flex items-center gap-2">
            {check.name}
            {perEvents && perEvents.length > 0 && (
              <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                Custom
              </Badge>
            )}
          </div>
          <div className="text-xs text-muted-foreground font-mono truncate max-w-md">
            {check.url}
          </div>
          {showFolder && folderLabel && (
            <div className="pt-1 flex flex-wrap items-center gap-2">
              <Badge variant="secondary" className="font-mono text-[11px] w-fit">
                {folderLabel}
              </Badge>
            </div>
          )}
        </div>
      </TableCell>
      <TableCell className="px-4 py-4">
        <div className="flex flex-wrap gap-1">
          {ALL_NOTIFICATION_EVENTS.map((e) => {
            const isOn = effectiveOn && effectiveEvents.includes(e.value);
            const Icon = e.icon;
            const isLastEvent = isOn && effectiveEvents.length === 1;
            const badgeOpacity = isPending ? 'opacity-40' : (!effectiveOn || !isOn ? 'opacity-50' : '');
            const badgeCursor = isPending ? 'cursor-not-allowed' : 'cursor-pointer hover:opacity-80';
            return (
              <Badge
                key={e.value}
                variant={isOn ? "default" : "outline"}
                className={`text-xs px-2 py-0.5 transition-all ${badgeCursor} ${badgeOpacity}`}
                onClick={(event) => {
                  event.stopPropagation();
                  if (isPending) return;
                  if (!effectiveOn) {
                    onToggle(check.id, true);
                    return;
                  }
                  const currentEvents = perEvents && perEvents.length > 0 ? perEvents : effectiveEvents;
                  const next = new Set(currentEvents);
                  if (next.has(e.value)) {
                    if (next.size === 1) return;
                    next.delete(e.value);
                  } else {
                    next.add(e.value);
                  }
                  onEventsChange(check.id, Array.from(next) as WebhookEvent[]);
                }}
                title={isPending ? "Saving changes..." : !effectiveOn ? "Enable notifications first" : isLastEvent ? "At least one alert type must be enabled" : `Click to ${isOn ? 'disable' : 'enable'} ${e.label}`}
              >
                <Icon className="w-3 h-3 mr-1" />
                {e.label}
              </Badge>
            );
          })}
        </div>
      </TableCell>
    </TableRow>
  );
});

// ---------------------------------------------------------------------------
// Sms page
// ---------------------------------------------------------------------------

export default function Sms() {
  const accountId = useAccountId();
  const { tier, pro } = usePlan();
  const { isAdmin } = useAdmin();
  // SMS is Pro+ per plan §3 (tightened from Nano in Phase B1).
  const hasAccess = pro || isAdmin;

  // Local UI state
  const [isSetupOpen, setIsSetupOpen] = useLocalStorage('sms-setup-open', true);
  const [isInfoOpen, setIsInfoOpen] = useState(false);
  const [newPhone, setNewPhone] = useState('');
  const [newWhatsapp, setNewWhatsapp] = useState('');
  const [newWhatsappError, setNewWhatsappError] = useState<string | null>(null);
  // WhatsApp stays hidden until the backend says the Meta setup is live.
  const [whatsappAvailable, setWhatsappAvailable] = useState(false);

  useEffect(() => {
    if (!hasAccess || !accountId) return;
    let cancelled = false;
    getSmsSettingsFn({})
      .then((res) => {
        const available = (res.data as { whatsappAvailable?: boolean } | null)?.whatsappAvailable === true;
        if (!cancelled) setWhatsappAvailable(available);
      })
      .catch(() => {
        if (!cancelled) setWhatsappAvailable(false);
      });
    return () => { cancelled = true; };
  }, [hasAccess, accountId]);

  // Hook callables & params (stable via useMemo)
  const callables = useMemo(() => ({
    saveSettings: saveSmsSettingsFn,
    updatePerCheck: updateSmsPerCheckFn,
    bulkUpdatePerCheck: bulkUpdateSmsPerCheckFn,
    getUsage: getSmsUsageFn,
    sendTest: sendTestSmsFn,
  }), []);

  const n = useNotificationSettings({
    channel: 'sms',
    settingsCollection: 'smsSettings',
    userId: accountId,
    hasAccess: !!hasAccess,
    callables,
    whatsappAvailable,
  });

  const whatsappCount = whatsappAvailable ? n.whatsappRecipients.length : 0;
  const savedWhatsappCount = whatsappAvailable ? (n.settings?.whatsappRecipients?.length ?? 0) : 0;

  const { whatsappRecipients, setWhatsappRecipients } = n;
  const addWhatsapp = useCallback(() => {
    const phone = newWhatsapp.trim();
    if (!phone) return;
    const error = whatsappNumberError(phone);
    if (error) {
      setNewWhatsappError(error);
      return;
    }
    if (!whatsappRecipients.includes(phone)) {
      setWhatsappRecipients([...whatsappRecipients, phone]);
    }
    setNewWhatsapp('');
    setNewWhatsappError(null);
  }, [newWhatsapp, whatsappRecipients, setWhatsappRecipients]);

  // One click from an SMS number we can not text to the same number on
  // WhatsApp. The button carries the consent Meta requires, so the opt-in is
  // set with it and the autosave stores everything in one go.
  const { recipients: smsRecipients, setRecipients: setSmsRecipients, setWhatsappOptIn } = n;
  const moveToWhatsapp = useCallback((phone: string) => {
    const target = toWhatsappNumber(phone);
    if (whatsappNumberError(target)) return;
    setSmsRecipients(smsRecipients.filter((p) => p !== phone));
    if (!whatsappRecipients.includes(target)) {
      setWhatsappRecipients([...whatsappRecipients, target]);
    }
    setWhatsappOptIn(true);
    toast.success('Moved to WhatsApp', {
      description: 'Press "Send test WhatsApp" to see a message arrive.',
      duration: 6000,
    });
  }, [smsRecipients, setSmsRecipients, whatsappRecipients, setWhatsappRecipients, setWhatsappOptIn]);

  const handleSelect = useCallback((checkId: string, selected: boolean) => {
    n.setSelectedChecks((prev) => {
      const next = new Set(prev);
      if (selected) next.add(checkId);
      else next.delete(checkId);
      return next;
    });
  }, [n.setSelectedChecks]);

  return (
    <PageContainer>
      <PageHeader
        title={whatsappAvailable ? 'SMS & WhatsApp Alerts' : 'SMS Alerts'}
        description={whatsappAvailable ? 'Get a text or a WhatsApp message when a check needs you' : 'Configure SMS notifications for your checks'}
        icon={MessageSquare}
      />

      <div className="mx-6 mt-4 px-3 py-2 text-xs text-muted-foreground bg-muted/50 rounded-md border border-border/50">
        SMS delivery to US and Canada is temporarily unavailable.
      </div>

      <FeatureGate
        requiredTier="pro"
        currentTier={isAdmin ? "pro" : tier}
        title="Upgrade to Pro"
        description="SMS alerts are available on the Pro plan. Upgrade to enable SMS notifications for your checks."
        ctaLabel="Upgrade to Pro"
        className="p-6"
      >
      <div className="space-y-4 sm:space-y-6 p-2 sm:p-4 md:p-6">
        <Collapsible open={isSetupOpen} onOpenChange={setIsSetupOpen}>
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium text-muted-foreground">Setup</div>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 gap-2 cursor-pointer text-xs"
              >
                {isSetupOpen ? <Minus className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                {isSetupOpen ? 'Minimize' : 'Expand'}
              </Button>
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent className="mt-3">
            <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
              <Card className="border-border/50">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm font-medium">SMS Setup</CardTitle>
                  <CardDescription>
                    Add a phone number and fine tune when we send a text.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-6">
                  {hasAccess && n.isInitialized && n.recipients.length === 0 && whatsappCount === 0 && (
                    <Alert className="bg-background/80 border-primary/30 backdrop-blur-md shadow-lg shadow-primary/10">
                      <AlertCircle className="h-4 w-4 text-primary" />
                      <AlertTitle className="text-foreground">Phone number required</AlertTitle>
                      <AlertDescription className="text-muted-foreground">
                        {whatsappAvailable
                          ? 'Add an SMS or WhatsApp number in E.164 format (e.g., +15551234567) to start receiving alerts.'
                          : 'Add a phone number in E.164 format (e.g., +15551234567) to start receiving alerts.'}
                      </AlertDescription>
                    </Alert>
                  )}
                  {/* Phone Numbers */}
                  <div className="space-y-2">
                    <Label className="text-xs">Phone Numbers</Label>
                    {n.recipients.map((phone, index) => {
                      const unsupported = isSmsUnsupportedNumber(phone);
                      const canMove = unsupported && whatsappAvailable && !whatsappNumberError(toWhatsappNumber(phone));
                      return (
                        <div key={index} className="space-y-2 max-w-md">
                          <div className="flex items-center gap-2">
                            <Input
                              type="tel"
                              value={phone}
                              onChange={(e) => {
                                const updated = [...n.recipients];
                                updated[index] = e.target.value;
                                n.setRecipients(updated);
                              }}
                              className="flex-1 h-9"
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => n.setRecipients(n.recipients.filter((_, i) => i !== index))}
                              className="h-9 w-9 p-0 text-muted-foreground hover:text-destructive"
                            >
                              <X className="h-4 w-4" />
                            </Button>
                          </div>
                          {unsupported && (
                            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 space-y-2">
                              <p className="text-xs text-foreground leading-relaxed">
                                {canMove
                                  ? 'Texts do not reach this number. Move it to WhatsApp and you get the same alerts there.'
                                  : 'Texts do not reach this number. Use email, Pushover, Slack or Discord for it instead.'}
                              </p>
                              {canMove && (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    onClick={() => moveToWhatsapp(phone)}
                                    className="h-8 text-xs cursor-pointer"
                                  >
                                    Move to WhatsApp
                                  </Button>
                                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                                    By moving it you agree to receive exit1 alerts on WhatsApp at your WhatsApp numbers.
                                  </p>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    <div className="flex items-center gap-2 max-w-md">
                      <Input
                        type="tel"
                        placeholder="Add another phone... (+15551234567)"
                        value={newPhone}
                        onChange={(e) => setNewPhone(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && newPhone.trim()) {
                            e.preventDefault();
                            n.setRecipients([...n.recipients, newPhone.trim()]);
                            setNewPhone('');
                          }
                        }}
                        className="flex-1 h-9"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!newPhone.trim()}
                        onClick={() => {
                          if (newPhone.trim()) {
                            n.setRecipients([...n.recipients, newPhone.trim()]);
                            setNewPhone('');
                          }
                        }}
                        className="h-9"
                      >
                        <Plus className="h-4 w-4" />
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground max-w-md">
                      {whatsappAvailable
                        ? 'SMS works for numbers in the US, Canada, the UK and the EU (except Belgium). For any other country, add the number under WhatsApp below.'
                        : 'SMS works for numbers in the US, Canada, the UK and the EU (except Belgium). Elsewhere, use email, Pushover, Slack or Discord.'}
                    </p>
                    <p className="text-[11px] text-muted-foreground/70 max-w-md leading-relaxed">
                      By adding your phone number, you agree to receive automated SMS text messages from Exit1.dev (Pradsgaard Labs) with website monitoring alerts for the checks you configure (e.g., site down, site up, SSL errors). Consent is not a condition of purchase. Message frequency varies based on your alert configuration. Msg &amp; data rates may apply. Reply HELP for help or STOP to opt out at any time. Your phone number will never be shared with third parties for marketing. See our{' '}
                      <a href="/privacy" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">Privacy Policy</a>
                      {' '}and{' '}
                      <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">Terms of Service</a>.
                    </p>
                  </div>

                  {/* WhatsApp Numbers */}
                  {whatsappAvailable && (
                    <div className="space-y-2">
                      <Label className="text-xs">WhatsApp Numbers</Label>
                      {n.whatsappRecipients.map((phone, index) => {
                        const rowError = phone.trim() ? whatsappNumberError(phone) : null;
                        return (
                          <div key={index} className="space-y-1 max-w-md">
                            <div className="flex items-center gap-2">
                              <Input
                                type="tel"
                                value={phone}
                                onChange={(e) => {
                                  const updated = [...n.whatsappRecipients];
                                  updated[index] = e.target.value;
                                  n.setWhatsappRecipients(updated);
                                }}
                                aria-invalid={!!rowError}
                                className="flex-1 h-9"
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => n.setWhatsappRecipients(n.whatsappRecipients.filter((_, i) => i !== index))}
                                className="h-9 w-9 p-0 text-muted-foreground hover:text-destructive"
                              >
                                <X className="h-4 w-4" />
                              </Button>
                            </div>
                            {rowError && <p className="text-xs text-destructive">{rowError}</p>}
                          </div>
                        );
                      })}
                      <div className="flex items-center gap-2 max-w-md">
                        <Input
                          type="tel"
                          placeholder="Add a WhatsApp number... (+27821234567)"
                          value={newWhatsapp}
                          onChange={(e) => {
                            setNewWhatsapp(e.target.value);
                            if (newWhatsappError) setNewWhatsappError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newWhatsapp.trim()) {
                              e.preventDefault();
                              addWhatsapp();
                            }
                          }}
                          aria-invalid={!!newWhatsappError}
                          className="flex-1 h-9"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!newWhatsapp.trim()}
                          onClick={addWhatsapp}
                          className="h-9"
                        >
                          <Plus className="h-4 w-4" />
                        </Button>
                      </div>
                      {newWhatsappError && (
                        <p className="text-xs text-destructive max-w-md">{newWhatsappError}</p>
                      )}
                      <p className="text-xs text-muted-foreground max-w-md">
                        WhatsApp works in every country except Cuba, Iran, North Korea and Syria, so it reaches places SMS can't, like South Africa, Brazil, Belgium and Japan. WhatsApp alerts use the same alert types, check settings and monthly budget as SMS.
                      </p>
                      {n.whatsappRecipients.length > 0 && (
                        <div className="space-y-1 max-w-md pt-1">
                          <div className="flex items-start gap-2">
                            <Checkbox
                              id="whatsapp-opt-in"
                              checked={n.whatsappOptIn}
                              onCheckedChange={(checked) => n.setWhatsappOptIn(checked === true)}
                              className="mt-0.5 cursor-pointer"
                            />
                            <Label htmlFor="whatsapp-opt-in" className="text-xs font-normal leading-relaxed cursor-pointer">
                              I agree to receive exit1 alerts on WhatsApp at these numbers.
                            </Label>
                          </div>
                          {!n.whatsappOptIn && (
                            <p className="text-xs text-muted-foreground pl-6">
                              Tick the box to save your WhatsApp numbers.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={n.handleResetToDefault}
                      disabled={!n.settings?.perCheck || Object.keys(n.settings.perCheck).length === 0}
                      className="gap-2 cursor-pointer h-8 text-xs"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reset to default
                    </Button>
                    <Button
                      onClick={() => n.handleTest('sms')}
                      disabled={n.manualSaving || n.recipients.length === 0 || !hasAccess}
                      variant="outline"
                      size="sm"
                      className="gap-2 cursor-pointer h-8 text-xs"
                    >
                      <TestTube2 className="w-3 h-3" />
                      Test SMS
                    </Button>
                    {savedWhatsappCount > 0 && (
                      <Button
                        onClick={() => n.handleTest('whatsapp')}
                        disabled={n.manualSaving || !n.whatsappOptIn || !hasAccess}
                        variant="outline"
                        size="sm"
                        className="gap-2 cursor-pointer h-8 text-xs"
                      >
                        <TestTube2 className="w-3 h-3" />
                        Send test WhatsApp
                      </Button>
                    )}
                  </div>

                  <div className="rounded-md border border-border/50">
                    <Collapsible open={isInfoOpen} onOpenChange={setIsInfoOpen}>
                      <CollapsibleTrigger asChild>
                        <button className="w-full px-3 py-2 text-left text-sm font-medium flex items-center justify-between cursor-pointer hover:bg-muted/40 transition-colors">
                          <span className="flex items-center gap-2 text-muted-foreground">
                            <Info className="w-4 h-4" />
                            How SMS alerts behave
                          </span>
                          <ChevronDown
                            className={`w-4 h-4 text-muted-foreground transition-transform ${isInfoOpen ? 'rotate-180' : ''}`}
                          />
                        </button>
                      </CollapsibleTrigger>
                      <CollapsibleContent>
                        <div className="px-3 pb-3 text-sm text-muted-foreground space-y-3">
                          <p>
                            Quick refresher so you always know why (and when) we send a text.
                          </p>
                          <ul className="list-disc pl-4 space-y-2">
                            <li>We text only when a check flips states, so steady checks stay quiet.</li>
                            <li>Down/up alerts can resend roughly a minute after the last one.</li>
                            <li>SMS alerts use a separate hourly budget to avoid spam and unexpected usage.</li>
                            <li>SSL and domain reminders respect longer windows and count toward your budget.</li>
                          </ul>
                        </div>
                      </CollapsibleContent>
                    </Collapsible>
                  </div>
                </CardContent>
              </Card>
              <Card className="border-border/50">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm font-medium">SMS Usage</CardTitle>
                  <CardDescription>
                    Keep track of your monthly SMS budget.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {n.usageError && (
                    <Alert variant="destructive">
                      <AlertTriangle className="h-4 w-4" />
                      <AlertTitle>Usage unavailable</AlertTitle>
                      <AlertDescription>{n.usageError}</AlertDescription>
                    </Alert>
                  )}
                  {!n.usage && !n.usageError && (
                    <div className="text-sm text-muted-foreground">Loading usage...</div>
                  )}
                  {n.usage && (
                    <>
                      {n.limitMessage && (
                        <Alert variant="destructive">
                          <AlertTriangle className="h-4 w-4" />
                          <AlertTitle>SMS limit reached</AlertTitle>
                          <AlertDescription>{n.limitMessage}</AlertDescription>
                        </Alert>
                      )}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>Monthly usage</span>
                          <span>
                            {n.usage.monthly.count}/{n.usage.monthly.max}
                          </span>
                        </div>
                        <Progress value={n.monthlyPercent} />
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>Resets {n.formatWindowEnd(n.usage.monthly.windowEnd, false)}</span>
                          {n.monthlyReached && (
                            <Badge variant="destructive" className="text-[10px] uppercase tracking-wide">
                              Limit reached
                            </Badge>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>
            </div>
          </CollapsibleContent>
        </Collapsible>

        {/* Per-Check Settings */}
        <Card className="border-0">
          <CardHeader className="pt-4 pb-4 px-0">
            <CardTitle>Check Settings</CardTitle>
            <CardDescription>
              Enable/disable SMS notifications and customize alert types for each check. When enabled, configure which alert types trigger texts.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-8 pb-4 px-0">
            {/* Check filter mode toggle */}
            <div className="space-y-3">
              <Label className="text-sm font-medium">Apply to</Label>
              <div className="inline-flex items-center rounded-md border border-border/60 bg-muted/40 p-0.5">
                <button
                  type="button"
                  onClick={() => n.setCheckFilterMode('all')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-sm transition-colors cursor-pointer ${
                    n.checkFilterMode === 'all'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  All checks
                </button>
                <button
                  type="button"
                  onClick={() => n.setCheckFilterMode('include')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-sm transition-colors cursor-pointer ${
                    n.checkFilterMode === 'include'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  Selected checks only
                </button>
              </div>
              {n.checkFilterMode === 'all' && (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    All checks (including newly created ones) will receive SMS alerts. You can exclude specific checks below.
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {ALL_NOTIFICATION_EVENTS.map((e) => {
                      const isOn = n.defaultEvents.includes(e.value);
                      const Icon = e.icon;
                      return (
                        <Badge
                          key={e.value}
                          variant={isOn ? "default" : "outline"}
                          className={`text-xs px-2 py-0.5 cursor-pointer transition-all ${!isOn ? 'opacity-50' : ''} hover:opacity-80`}
                          onClick={() => {
                            const next = isOn
                              ? n.defaultEvents.filter((v) => v !== e.value)
                              : [...n.defaultEvents, e.value];
                            if (next.length === 0) return;
                            n.setDefaultEvents(next as WebhookEvent[]);
                          }}
                          title={`Click to ${isOn ? 'disable' : 'enable'} ${e.label} for auto-included checks`}
                        >
                          <Icon className="w-3 h-3 mr-1" />
                          {e.label}
                        </Badge>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center gap-4 flex-wrap">
              <div className="relative max-w-xs">
                <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                <Input
                  type="text"
                  placeholder="Search checks..."
                  value={n.search}
                  onChange={(e) => n.setSearch(e.target.value)}
                  className="pl-10"
                />
              </div>
              <div className="text-sm text-muted-foreground">
                {n.filteredChecks.length} {n.filteredChecks.length === 1 ? 'check' : 'checks'}
              </div>
            </div>

            <ChecksTableShell
              minWidthClassName="min-w-[600px]"
              hasRows={n.filteredChecks.length > 0}
              toolbar={(
                <div className="inline-flex items-center rounded-md border border-border/60 bg-muted/40 p-0.5">
                  <button
                    type="button"
                    onClick={() => n.setGroupBy('none')}
                    className={`px-3 py-1 text-xs font-mono rounded-sm transition-all duration-150 cursor-pointer border ${
                      n.groupBy === 'none'
                        ? 'bg-primary/15 text-primary shadow-sm border-primary/30'
                        : 'text-muted-foreground hover:text-foreground border-transparent'
                    }`}
                  >
                    List
                  </button>
                  <button
                    type="button"
                    onClick={() => n.setGroupBy('folder')}
                    className={`px-3 py-1 text-xs font-mono rounded-sm transition-all duration-150 cursor-pointer flex items-center gap-1.5 border ${
                      n.groupBy === 'folder'
                        ? 'bg-primary/15 text-primary shadow-sm border-primary/30'
                        : 'text-muted-foreground hover:text-foreground border-transparent'
                    }`}
                  >
                    <Folder className="w-3 h-3" />
                    Folders
                  </button>
                </div>
              )}
              emptyState={(
                <div className="text-center py-8 text-muted-foreground">
                  {n.search ? 'No checks found' : 'No checks configured yet'}
                </div>
              )}
              table={(
                <Table>
                  <TableHeader className="bg-muted border-b">
                    <TableRow>
                      <TableHead className="px-4 py-4 text-left w-12">
                        <Checkbox
                          checked={n.selectedChecks.size > 0 && n.selectedChecks.size === n.filteredChecks.length}
                          onCheckedChange={(checked) => {
                            if (checked) {
                              n.setSelectedChecks(new Set(n.filteredChecks.map(c => c.id)));
                            } else {
                              n.setSelectedChecks(new Set());
                            }
                          }}
                          className="cursor-pointer"
                        />
                      </TableHead>
                      <TableHead className="px-4 py-4 text-left w-32">
                        <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                          Notifications
                        </div>
                      </TableHead>
                      <TableHead className="px-4 py-4 text-left">
                        <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                          Check
                        </div>
                      </TableHead>
                      <TableHead className="px-4 py-4 text-left">
                        <div className="text-xs font-medium uppercase tracking-wider font-mono text-muted-foreground">
                          Alert Types
                        </div>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {n.groupBy === 'folder' && n.groupedByFolder
                      ? n.groupedByFolder.map((group) => (
                          <Fragment key={group.key}>
                            {(() => {
                              const groupColor = group.key === '__unsorted__' ? undefined : n.getFolderColor(group.key);
                              return (
                                <FolderGroupHeaderRow
                                  colSpan={4}
                                  label={group.label}
                                  count={group.checks.length}
                                  isCollapsed={n.collapsedSet.has(group.key)}
                                  onToggle={() => n.toggleFolderCollapsed(group.key)}
                                  color={groupColor}
                                />
                              );
                            })()}
                            {!n.collapsedSet.has(group.key) &&
                              group.checks.map((check) => (
                                <SmsCheckRow
                                  key={check.id}
                                  check={check}
                                  per={n.settings?.perCheck?.[check.id]}
                                  checkFilterMode={n.checkFilterMode}
                                  defaultEvents={n.defaultEvents}
                                  showFolder={false}
                                  isSelected={n.selectedChecks.has(check.id)}
                                  isPending={n.pendingCheckUpdates.has(check.id)}
                                  onToggle={n.handleTogglePerCheck}
                                  onEventsChange={n.handlePerCheckEvents}
                                  onSelect={handleSelect}
                                />
                              ))}
                          </Fragment>
                        ))
                      : n.filteredChecks.map((c) => (
                          <SmsCheckRow
                            key={c.id}
                            check={c}
                            per={n.settings?.perCheck?.[c.id]}
                            checkFilterMode={n.checkFilterMode}
                            defaultEvents={n.defaultEvents}
                            showFolder={n.groupBy !== 'folder'}
                            isSelected={n.selectedChecks.has(c.id)}
                            isPending={n.pendingCheckUpdates.has(c.id)}
                            onToggle={n.handleTogglePerCheck}
                            onEventsChange={n.handlePerCheckEvents}
                            onSelect={handleSelect}
                          />
                        ))}
                  </TableBody>
                </Table>
              )}
            />
          </CardContent>
        </Card>
      </div>

      {/* Bulk Actions Bar */}
      <BulkActionsBar
        selectedCount={n.selectedChecks.size}
        totalCount={n.filteredChecks.length}
        onClearSelection={() => {
          n.setSelectedChecks(new Set());
          n.setPendingBulkChanges(new Map());
        }}
        itemLabel="check"
        actions={[
          ...ALL_NOTIFICATION_EVENTS.map((e): BulkAction => ({
            label: e.label,
            icon: <e.icon className="w-3 h-3" />,
            onClick: () => n.handleBulkToggleEvent(e.value),
            variant: n.bulkEventStates[e.value] ? 'default' : 'outline',
            className: 'font-semibold',
          })),
          {
            label: n.allEventsEnabled ? 'Disable All' : 'Enable All',
            icon: n.allEventsEnabled ? <XCircle className="w-3 h-3" /> : <CheckCircle2 className="w-3 h-3" />,
            onClick: n.handleBulkToggleAllEvents,
            variant: n.allEventsEnabled ? 'destructive' : 'default',
            className: 'font-semibold',
          },
          {
            label: 'Save',
            icon: <Save className="w-3 h-3" />,
            onClick: n.handleBulkSave,
            variant: 'default',
            disabled: n.pendingBulkChanges.size === 0,
            className: 'font-semibold',
          },
        ]}
      />
      </FeatureGate>
    </PageContainer>
  );
}
