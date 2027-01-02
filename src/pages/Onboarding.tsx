import { useNavigate, useSearchParams } from 'react-router-dom';
import { usePlan } from '@/hooks/usePlan';
import { usePlanSettled } from '@/hooks/usePlanSettled';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { markOnboardingCompleteLocally, useOnboardingStatus } from '@/hooks/useOnboardingStatus';
import {
  Check,
  Sparkles,
  ArrowRight,
  ArrowLeft,
  Users,
  Search,
  MessageCircle,
  Bot,
  Twitter,
  Flame,
  Rocket,
  UserRound,
  FileText,
  MoreHorizontal,
  Server,
  ShoppingCart,
  Briefcase,
  Layers,
  Heart,
  Building2,
  User,
  Users2,
  UsersRound,
  Building,
  Globe,
  Zap,
  Loader2,
  AlertCircle,
  BellRing,
  Mail,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/textarea';
import { SiteListAdded, SiteListPreview } from '@/components/onboarding/SiteList';
import { useAuth, useUser } from '@clerk/clerk-react';
import { CheckoutButton, usePaymentAttempts, usePlans } from '@clerk/clerk-react/experimental';
import { getCheckSpeeds, useOnboardingProbes } from '@/hooks/useOnboardingData';
import { apiClient } from '@/api/client';
import { generateFriendlyName } from '@/lib/check-utils';
import { getDefaultExpectedStatusCodes } from '@/lib/check-defaults';
import { BillingPeriodToggle, PlanCard } from '@/components/billing/plan-matrix';
import {
  PLAN_MATRIX,
  TIER_BUTTON_PRIMARY,
  annualisedPrice,
  checkoutNote,
  findClerkPlan,
  findPlanEntry,
  offersTrial,
  paidCtaLabel,
  recommendPlan,
  TRIAL_DAYS,
  type BillingPeriod,
  type PlanKey,
  type PlanMatrixEntry,
} from '@/components/billing/plan-matrix-data';
import { DEFAULT_NOTIFICATION_EVENTS } from '@/lib/notification-shared';
import { getMinCheckIntervalSecondsForTier, getTierLimits } from '@/lib/subscription';
import {
  DEFAULT_MINUTES,
  defaultIntervalSeconds,
  fastestIntervalSeconds,
  slowerAfterRefusal,
  speedLine,
  withSlowerTry,
} from '@/lib/default-interval';
import { addInBatches, settleLostReplies } from '@/lib/bulk-add';
import { nameFromUrl, readAddress, type LeftOutRow } from '@/lib/bulk-import';
import { MAX_IMPORT_PER_DAY } from '@/lib/uptimerobot-import';
import { addingLine, countSites, fieldValue, isList, limitNotes, listSummary, readSiteList, retryLine, roomFor, type FieldState } from '@/lib/site-list';
import { warnBeforeLeaving } from '@/lib/leave-warning';
import { readInTime, sitesToSpeedUp, speedUpSites } from '@/lib/speed-up';
import { cn } from '@/lib/utils';
import { safeRedirectPath } from '@/lib/safe-redirect';
import { billingPlansHref } from '@/lib/billing-links';
import { addMissing, chosenPlanTooSmall, NO_SITES, NONE_MISSING, recommendForSites, type SiteCount } from '@/lib/plan-for-sites';
import { chosenPlanFromNext } from '@/lib/plan-link';
import {
  trackBeginCheckout,
  trackCheckCreated,
  trackEvent,
  trackOnboardingAlertsEnabled,
  trackOnboardingComplete,
  trackOnboardingList,
  trackOnboardingSkip,
  trackOnboardingStep,
  trackTrialStart,
  trackSignUp,
  type OnboardingStepName,
  type SignUpMethod,
} from '@/lib/analytics';
import { readAcquisition } from '@/lib/acquisition';
import { Logo } from "@/components/ui/Logo"
import { type Answers, STEP_SOURCES, STEP_USE_CASES, STEP_TEAM_SIZE, STEP_FIRST_CHECK, STEP_ALERTS, STEP_PLAN, ALL_STEPS, readProgress, writeProgress, clearProgress } from '@/lib/onboarding-progress';

const PREFILL_WEBSITE_URL_KEY = 'exit1_website_url';

const SOURCE_OPTIONS: { value: string; label: string; icon: React.ReactNode }[] = [
  { value: 'google', label: 'Google search', icon: <Search className="h-4 w-4" /> },
  { value: 'reddit', label: 'Reddit', icon: <MessageCircle className="h-4 w-4" /> },
  { value: 'ai_assistant', label: 'ChatGPT / Claude / AI', icon: <Bot className="h-4 w-4" /> },
  { value: 'twitter', label: 'X / Twitter', icon: <Twitter className="h-4 w-4" /> },
  { value: 'product_hunt', label: 'Product Hunt', icon: <Rocket className="h-4 w-4" /> },
  { value: 'hacker_news', label: 'Hacker News', icon: <Flame className="h-4 w-4" /> },
  { value: 'friend', label: 'Friend or colleague', icon: <UserRound className="h-4 w-4" /> },
  { value: 'blog', label: 'Blog or article', icon: <FileText className="h-4 w-4" /> },
  { value: 'other', label: 'Somewhere else', icon: <MoreHorizontal className="h-4 w-4" /> },
];

const USE_CASE_OPTIONS: { value: string; label: string; icon: React.ReactNode }[] = [
  { value: 'infrastructure', label: 'Infrastructure & APIs', icon: <Server className="h-4 w-4" /> },
  { value: 'ecommerce', label: 'E-commerce store', icon: <ShoppingCart className="h-4 w-4" /> },
  { value: 'client_sites', label: 'Customer / client sites', icon: <Briefcase className="h-4 w-4" /> },
  { value: 'saas', label: 'SaaS product', icon: <Layers className="h-4 w-4" /> },
  { value: 'personal', label: 'Personal / side projects', icon: <Heart className="h-4 w-4" /> },
  { value: 'agency', label: 'Agency / consultancy', icon: <Building2 className="h-4 w-4" /> },
  { value: 'other', label: 'Something else', icon: <MoreHorizontal className="h-4 w-4" /> },
];

const TEAM_SIZE_OPTIONS: { value: string; label: string; detail: string; icon: React.ReactNode }[] = [
  { value: 'solo', label: 'Just me', detail: 'Solo developer', icon: <User className="h-4 w-4" /> },
  { value: '2_5', label: '2 to 5 people', detail: 'Small team', icon: <Users2 className="h-4 w-4" /> },
  { value: '6_20', label: '6 to 20 people', detail: 'Growing team', icon: <UsersRound className="h-4 w-4" /> },
  { value: '21_100', label: '21 to 100 people', detail: 'Mid-sized company', icon: <Users className="h-4 w-4" /> },
  { value: '100_plus', label: '100+ people', detail: 'Large organization', icon: <Building className="h-4 w-4" /> },
];

const SURVEY_STEPS: readonly number[] = [STEP_SOURCES, STEP_USE_CASES, STEP_TEAM_SIZE];

/** Stable analytics slugs. Keyed by step id so a reorder cannot mislabel a step. */
const STEP_NAMES: Record<number, OnboardingStepName> = {
  [STEP_SOURCES]: 'sources',
  [STEP_USE_CASES]: 'use_cases',
  [STEP_TEAM_SIZE]: 'team_size',
  [STEP_FIRST_CHECK]: 'first_check',
  [STEP_ALERTS]: 'alerts',
  [STEP_PLAN]: 'plan',
};

// Onboarding shows the four live plans. Founders (legacy `nano` plan key) is
// intentionally hidden: new users can only pick from plans currently for sale.
// Plan data lives in `plan-matrix.tsx` so Billing and Onboarding stay in sync.

function ProgressIndicator({ currentIndex, total }: { currentIndex: number; total: number }) {
  return (
    <div className="flex items-center justify-center gap-2 mb-6">
      {Array.from({ length: total }).map((_, i) => {
        const active = i === currentIndex;
        const done = i < currentIndex;
        return (
          <div
            key={i}
            className={cn(
              'h-1.5 rounded-full transition-all',
              active ? 'w-8 bg-primary' : done ? 'w-6 bg-primary/60' : 'w-6 bg-border/60'
            )}
          />
        );
      })}
    </div>
  );
}

interface OptionGridProps {
  options: { value: string; label: string; detail?: string; icon: React.ReactNode }[];
  selected: string[];
  onToggle: (value: string) => void;
  columns?: 2 | 3;
}

function OptionGrid({ options, selected, onToggle, columns = 2 }: OptionGridProps) {
  return (
    <div
      className={cn(
        'grid gap-2.5 w-full',
        columns === 3 ? 'grid-cols-1 sm:grid-cols-2 md:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2'
      )}
    >
      {options.map((opt) => {
        const isSelected = selected.includes(opt.value);
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onToggle(opt.value)}
            aria-pressed={isSelected}
            className={cn(
              'group relative flex items-center gap-3 rounded-xl border px-4 py-3.5 text-left transition-all cursor-pointer',
              isSelected
                ? 'border-primary/60 bg-primary/5 shadow-sm shadow-primary/10'
                : 'border-border/50 bg-card/40 hover:border-border hover:bg-card/70'
            )}
          >
            <span
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                isSelected ? 'bg-primary/10 text-primary' : 'bg-muted/50 text-muted-foreground'
              )}
            >
              {opt.icon}
            </span>
            <span className="flex-1 min-w-0">
              <span
                className={cn(
                  'block text-sm font-medium',
                  isSelected ? 'text-foreground' : 'text-foreground/90'
                )}
              >
                {opt.label}
              </span>
              {opt.detail && (
                <span className="block text-xs text-muted-foreground mt-0.5">{opt.detail}</span>
              )}
            </span>
            <span
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full border transition-all',
                isSelected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border/60 bg-transparent'
              )}
            >
              {isSelected && <Check className="h-3 w-3" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default function Onboarding() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { userId } = useAuth();
  const { user } = useUser();
  // `paid`, not `nano`: an Indie subscriber is already paying and must get the
  // "already subscribed" confirmation, not the plan picker again. But `paid`
  // also counts the no-card Nano reverse trial every new account starts on, so
  // the real test is paid AND not on the reverse trial. Trial users must still
  // see the picker, or nobody new ever gets offered a plan.
  const { tier, paid, onReverseTrial, reverseTrial, trialEligible, maxChecks, isLoading } = usePlan();
  const alreadySubscribed = paid && !onReverseTrial;
  const planSettled = usePlanSettled();
  // What we say about a check's speed. Free's own limit wins once the week is over.
  const speedText = (seconds: number) =>
    speedLine(Math.max(seconds, fastestIntervalSeconds(tier, onReverseTrial)), onReverseTrial);
  const { data: plans } = usePlans();
  // Only labels a checkout that gave no trial, in the analytics below. Whether
  // one is given comes from Clerk (`trialEligible`).
  const { data: paymentAttempts, isLoading: isPaymentAttemptsLoading } =
    usePaymentAttempts({ for: 'user', pageSize: 6 });
  const hasEverPaid =
    isPaymentAttemptsLoading || (paymentAttempts ?? []).some((p) => Boolean(p.paidAt));
  const onboardingStatus = useOnboardingStatus();

  // GA4 `sign_up` conversion: the app end of the marketing→signup funnel.
  useSignUpAnalytics({ userId, user });

  // A URL handed off from the marketing site (app.exit1.dev/?website=…), stashed
  // in localStorage by App.tsx. When present we create the check in the
  // background and skip the manual first-check step entirely. The visitor
  // already told us what to monitor on the website, so asking again is friction.
  const [prefilledWebsiteUrl] = useState<string | null>(() => {
    try {
      const stored = localStorage.getItem(PREFILL_WEBSITE_URL_KEY);
      return stored && stored.trim() ? stored.trim() : null;
    } catch {
      return null;
    }
  });

  // Skip the "add your first check" step for users who already have checks, and
  // the alert step for users whose new checks would already get a down email.
  // Null = still probing. The Firestore reads live in the hook.
  const { hasExistingChecks, hasExistingAlertChannel } = useOnboardingProbes(userId);

  const steps = useMemo<readonly number[]>(
    () => ALL_STEPS.filter((s) => {
      if (s === STEP_FIRST_CHECK) return hasExistingChecks !== true;
      if (s === STEP_ALERTS) return hasExistingAlertChannel !== true;
      return true;
    }),
    [hasExistingChecks, hasExistingAlertChannel]
  );

  // Preview mode for manual testing: lets an already-completed user re-view the
  // onboarding flow via `/onboarding?force=1` without Firestore redirecting them.
  const forcePreview = searchParams.get('force') === '1';

  // Auth handlers redirect through /onboarding and stash the intended
  // destination in `?next`. Honor it here once we know the user is already
  // onboarded, and again when they finish the flow below.
  const nextDestination = useMemo(() => {
    // Only trust same-origin paths to prevent open-redirect abuse.
    return safeRedirectPath(searchParams.get('next'), '/checks');
  }, [searchParams]);

  useEffect(() => {
    if (forcePreview) return;
    if (onboardingStatus.hydrated && onboardingStatus.completed) {
      navigate(nextDestination, { replace: true });
    }
  }, [forcePreview, onboardingStatus.hydrated, onboardingStatus.completed, navigate, nextDestination]);

  const [step, setStep] = useState(1);
  const [answers, setAnswers] = useState<Answers>({
    sources: [],
    useCases: [],
    teamSize: null,
  });

  // The sites added before a reload. This visit's own are counted below.
  const [sitesBefore, setSitesBefore] = useState(NO_SITES);
  const [idsBefore, setIdsBefore] = useState<string[]>([]);

  // Resume where they left off. Runs once per user id: `userId` is null on the
  // first render while Clerk resolves, so this cannot go in the initialiser.
  const progressRestoredRef = useRef<string | null>(null);
  useEffect(() => {
    if (!userId || progressRestoredRef.current === userId) return;
    progressRestoredRef.current = userId;
    // `?force=1` exists to re-view the flow from the top; restoring saved progress
    // there would defeat the point of the preview.
    if (forcePreview) return;
    const stored = readProgress(userId);
    if (!stored) return;
    setAnswers(stored.answers);
    setStep(stored.step);
    setSitesBefore(stored.sites ?? NO_SITES);
    setIdsBefore(stored.addedIds ?? []);
  }, [userId, forcePreview]);

  // Persist on every change. Cheap, and the alternative is losing the answers on a
  // refresh in the middle of the survey.
  //
  // Gated on `restoreSettled`, not on the restore ref: the two effects run in the
  // same commit, and the ref is set before the restore's early returns, so without
  // this the very first persist wrote {step 1, empty answers} over the saved
  // progress, and `?force=1` clobbered it outright.
  const [restoreSettled, setRestoreSettled] = useState(false);
  useEffect(() => {
    if (progressRestoredRef.current === userId && userId) setRestoreSettled(true);
  }, [userId, step, answers]);

  // First-check step state. Seed the input with the prefilled URL right away so
  // it's already showing the moment the step renders: no empty-then-fill flash.
  const [firstCheckUrl, setFirstCheckUrl] = useState(prefilledWebsiteUrl ?? '');
  const [firstCheckLoading, setFirstCheckLoading] = useState(false);
  const [firstCheckPhase, setFirstCheckPhase] = useState<'adding' | 'running'>('adding');
  const [firstCheckError, setFirstCheckError] = useState<string | null>(null);
  const [firstCheckResult, setFirstCheckResult] = useState<
    | { id: string; status: string; url: string; name: string; seconds: number; responseTime?: number; detailedStatus?: string }
    | null
  >(null);
  const prefillHandledRef = useRef(false);
  const firstCheckInputRef = useRef<HTMLTextAreaElement>(null);

  // The same field takes a pasted list. `addedSites` are the ones a list has
  // added so far; `listOutcome` is the last list, shown until it is fixed.
  const siteList = useMemo(() => readSiteList(firstCheckUrl), [firstCheckUrl]);
  // What is left of a list is still a list, also when it is one site.
  const [retryingList, setRetryingList] = useState(false);
  const pastedList = isList(siteList) || (retryingList && firstCheckUrl.trim() !== '');
  // Read while typing, before React has drawn the last letter.
  const fieldRef = useRef<FieldState>({ value: firstCheckUrl, added: false });
  const [addedSites, setAddedSites] = useState<{ id?: string; url: string; name: string; seconds: number }[]>([]);
  // Sites a list had no room for, and sites that were sent but not added.
  const [missing, setMissing] = useState(NONE_MISSING);
  const [listProgress, setListProgress] = useState(0);
  const [listOutcome, setListOutcome] = useState<
    { added: number; problems: LeftOutRow[]; toFix: string[] } | null
  >(null);
  const listRoom = {
    maxChecks,
    maxPerDay: MAX_IMPORT_PER_DAY,
    added: addedSites.length + (firstCheckResult ? 1 : 0),
  };
  const sitesThatFit = roomFor(listRoom);

  // Every site they brought, for the plan step. Saved with the progress, so a
  // reload does not turn 150 sites into none.
  const sitesAdded = sitesBefore.added + listRoom.added;
  const sitesLeftOut = sitesBefore.leftOut + missing.noRoom.length;
  const sitesFailed = (sitesBefore.failed ?? 0) + missing.failed.length;
  const siteCount = useMemo<SiteCount>(
    () => ({ added: sitesAdded, leftOut: sitesLeftOut, failed: sitesFailed }),
    [sitesAdded, sitesLeftOut, sitesFailed],
  );
  // The checks themselves, for the speed-up after checkout. A site whose reply got
  // lost has no id here, and keeps the interval it has.
  const addedNow = useMemo(
    () => [...(firstCheckResult ? [firstCheckResult] : []), ...addedSites]
      .flatMap(({ id, url, name, seconds }) => (id ? [{ id, url, name, checkFrequency: seconds / 60 }] : [])),
    [firstCheckResult, addedSites],
  );
  const addedIds = useMemo(() => [...idsBefore, ...addedNow.map((site) => site.id)], [idsBefore, addedNow]);
  useEffect(() => {
    if (!userId || !restoreSettled || forcePreview) return;
    writeProgress(userId, {
      step,
      answers,
      ...(siteCount.added + siteCount.leftOut > 0 ? { sites: siteCount } : {}),
      ...(addedIds.length > 0 ? { addedIds } : {}),
    });
  }, [userId, step, answers, siteCount, addedIds, restoreSettled, forcePreview]);

  // Sent, but no answer came back. See settleLostReplies.
  const noAnswerRef = useRef(new Set<string>());

  // The browser sends the list in small calls. Closing the page drops the rest.
  const addingList = firstCheckLoading && pastedList;
  useEffect(() => (addingList ? warnBeforeLeaving(window) : undefined), [addingList]);

  // Alert step state. The recipient is seeded from the Clerk primary email, which
  // is the address they just verified to get here, so the common path is one click
  // with nothing to type.
  const clerkEmail = user?.primaryEmailAddress?.emailAddress ?? '';
  // Only what the user typed is state; the shown value derives from it. This
  // replaces a touched flag plus a seeding effect that could render the field
  // empty for a frame when Clerk resolved late.
  const [typedAlertEmail, setTypedAlertEmail] = useState<string | null>(null);
  const alertEmail = typedAlertEmail ?? clerkEmail;
  const [alertsSaving, setAlertsSaving] = useState(false);
  const [alertsEnabled, setAlertsEnabled] = useState(false);
  const [alertsError, setAlertsError] = useState<string | null>(null);

  const handleFirstCheckUrlChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const typed = e.target.value;
    const caret = e.target.selectionStart ?? typed.length;
    fieldRef.current = fieldValue(typed, fieldRef.current);
    const { value } = fieldRef.current;

    if (value !== typed) {
      const newCaret = Math.max(0, caret + value.length - typed.length);
      // Restore cursor after React's re-render so the user keeps typing in place.
      requestAnimationFrame(() => {
        firstCheckInputRef.current?.setSelectionRange(newCaret, newCaret);
      });
    }

    setFirstCheckUrl(value);
    if (!value.trim()) setRetryingList(false);
    if (firstCheckError) setFirstCheckError(null);
  };

  const runFirstCheck = useCallback(async (overrideUrl?: string) => {
    let url = (overrideUrl ?? firstCheckUrl).trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }

    // The server takes "https://https://acme.com" and then watches a host called "https".
    const address = readAddress(url, 'website');
    if ('problem' in address && /^https?:\/\/https?(?:[:/]|$)/i.test(url)) {
      setFirstCheckError(address.problem);
      return;
    }

    setFirstCheckLoading(true);
    setFirstCheckPhase('adding');
    setFirstCheckError(null);

    // Progressive feedback: the server does "create → live-check" in one
    // callable, but from the user's side we show that as two phases so it
    // doesn't feel like a dead spinner.
    const phaseTimer = window.setTimeout(() => setFirstCheckPhase('running'), 600);

    try {
      const friendlyName = generateFriendlyName(url);
      const add = (checkFrequency: number) => apiClient.addWebsite({
        url,
        name: friendlyName,
        type: 'website',
        checkFrequency,
        httpMethod: 'GET',
        expectedStatusCodes: getDefaultExpectedStatusCodes('website'),
        requestHeaders: {},
        runImmediately: true,
      });
      let minutes = defaultIntervalSeconds(tier) / 60;
      let addRes = await add(minutes);
      const slower = addRes.success ? null : slowerAfterRefusal(addRes.error, minutes);
      if (slower !== null) {
        minutes = slower;
        addRes = await add(minutes);
      }

      if (!addRes.success || !addRes.data?.id) {
        setFirstCheckError(addRes.error || 'Failed to add check');
        return;
      }
      trackCheckCreated({ surface: 'onboarding', check_type: 'website' });

      setFirstCheckResult({
        id: addRes.data.id,
        status: addRes.data.status ?? 'unknown',
        url,
        name: friendlyName,
        seconds: minutes * 60,
        responseTime: addRes.data.responseTime,
        detailedStatus: addRes.data.detailedStatus,
      });
    } catch (err: unknown) {
      const message = typeof err === 'object' && err !== null && 'message' in err ? err.message : undefined;
      setFirstCheckError(typeof message === 'string' && message ? message : 'Failed to run check');
    } finally {
      window.clearTimeout(phaseTimer);
      setFirstCheckLoading(false);
    }
  }, [firstCheckUrl, tier]);

  const addSiteList = async () => {
    const sites = siteList.sites.slice(0, sitesThatFit);
    const overLimit = siteList.sites.slice(sitesThatFit);
    if (sites.length === 0) return;

    setFirstCheckLoading(true);
    setFirstCheckError(null);
    setListProgress(0);
    let seconds = defaultIntervalSeconds(tier);
    const results = settleLostReplies(await addInBatches(
      // The settings a single address gets in runFirstCheck.
      sites.map((site) => ({
        ...site,
        checkFrequency: defaultIntervalSeconds(tier, site.type) / 60,
        ...(site.type === 'website'
          ? { httpMethod: 'GET' as const, expectedStatusCodes: getDefaultExpectedStatusCodes('website') }
          : {}),
      })),
      withSlowerTry(
        (batch) => apiClient.bulkAddChecks(batch),
        fastestIntervalSeconds(tier, onReverseTrial),
        () => { seconds = defaultIntervalSeconds('free'); },
      ),
      (_results, done) => setListProgress(done),
    ), noAnswerRef.current);
    const added = results.flatMap((r) => (r.success ? [{ id: r.id, url: r.url, name: r.name ?? nameFromUrl(r.url), seconds }] : []));
    const failed = results.filter((r) => !r.success);

    setAddedSites((before) => [...before, ...added]);
    const gotIn = [...(firstCheckResult ? [firstCheckResult] : []), ...addedSites, ...added].map((site) => site.url);
    setMissing((before) => addMissing(
      before,
      { noRoom: overLimit.map((site) => site.url), failed: failed.map((r) => r.url) },
      gotIn,
    ));
    // Nothing got in before the reload, so this is that list again.
    setSitesBefore((before) => (before.added === 0 ? NO_SITES : before));
    setListOutcome({
      added: added.length,
      problems: [
        ...failed.map((r) => ({ address: r.url, reason: (r.error ?? 'It could not be added').replace(/[^.!?]$/, '$&.') })),
        ...siteList.wrong,
        ...overLimit.map((site) => ({ address: site.url, reason: 'There was no more room.' })),
      ],
      toFix: [
        ...failed.map(retryLine),
        ...siteList.wrong.map((row) => row.address),
      ],
    });
    setFirstCheckLoading(false);

    if (added.length > 0) trackCheckCreated({ surface: 'onboarding', check_type: 'website' });
    trackOnboardingList({
      added: added.length,
      failed: failed.length,
      looksWrong: siteList.wrong.length,
      overLimit: overLimit.length,
    });
  };

  const fixSiteList = () => {
    fieldRef.current = { value: listOutcome?.toFix.join('\n') ?? '', added: false };
    setFirstCheckUrl(fieldRef.current.value);
    setListOutcome(null);
    setRetryingList(true);
    requestAnimationFrame(() => firstCheckInputRef.current?.focus());
  };

  const submitFirstCheck = () => {
    if (firstCheckLoading) return;
    if (pastedList) {
      void addSiteList();
      return;
    }
    void runFirstCheck();
  };

  // Marketing-site handoff: the prefilled URL is already in the input above. As
  // soon as we've confirmed the account is empty, kick the live check off in the
  // background. The user then spends the survey steps "paying" for the wait, so
  // by the time they reach the first-check step (second to last) the result is
  // already on screen instead of spinning. Gated on an empty account so a stale
  // prefill can never duplicate a check the user already has.
  useEffect(() => {
    if (!prefilledWebsiteUrl || prefillHandledRef.current) return;
    if (hasExistingChecks === null) return; // still probing, wait for the answer
    if (!planSettled) return; // or the check starts at Free's speed
    prefillHandledRef.current = true;
    try {
      localStorage.removeItem(PREFILL_WEBSITE_URL_KEY);
    } catch {
      /* ignore */
    }
    if (hasExistingChecks === false) {
      void runFirstCheck(prefilledWebsiteUrl);
    }
  }, [prefilledWebsiteUrl, hasExistingChecks, planSettled, runFirstCheck]);

  // Turn on email alerts for every check, now and in future.
  //
  // `mode: 'all'` is the whole point. The app's own default is `'include'`, which
  // only delivers for checks the user has individually ticked, so saving a
  // recipient without also flipping the filter produces a settings page that looks
  // configured and sends nothing. 386 of the 404 existing settings documents are in
  // include mode, which is why so many users with an address on file still get no
  // alerts.
  const enableAlerts = useCallback(async () => {
    const email = alertEmail.trim();
    if (!email) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAlertsError('That does not look like an email address.');
      return;
    }
    setAlertsSaving(true);
    setAlertsError(null);
    try {
      const res = await apiClient.enableEmailAlertsForAllChecks([email], DEFAULT_NOTIFICATION_EVENTS);
      if (!res.success) {
        setAlertsError(res.error || 'Could not turn on alerts. Please try again.');
        return;
      }
      setAlertsEnabled(true);
      trackOnboardingAlertsEnabled('button');
    } catch (err) {
      setAlertsError(err instanceof Error ? err.message : 'Could not turn on alerts.');
    } finally {
      setAlertsSaving(false);
    }
  }, [alertEmail]);

  // Someone who clicked a plan on the pricing page before signing up has already
  // chosen. The plan step then marks that plan instead of our own recommendation.
  const chosen = useMemo(() => chosenPlanFromNext(nextDestination), [nextDestination]);

  // Annual by default (matches the best per-month price), unless they clicked a
  // plan with a period. Users can switch before checkout either way.
  const [billingPeriod, setBillingPeriod] = useState<BillingPeriod>(chosen?.period ?? 'annual');

  const toggleMulti = (key: 'sources' | 'useCases', value: string) => {
    setAnswers((prev) => {
      const current = prev[key];
      const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
      return { ...prev, [key]: next };
    });
  };

  const selectTeamSize = (value: string) => {
    setAnswers((prev) => ({ ...prev, teamSize: value }));
  };

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // The submit must complete server-side BEFORE we navigate, otherwise a failed
  // network call leaves the user marked complete only in localStorage, and they'll
  // be re-shown the flow on their next device or browser. One retry covers
  // transient cold-start timeouts; on hard failure we surface the error and stay on
  // the page so the user can retry.
  const submitResponse = useCallback(
    async (choice: PlanKey): Promise<boolean> => {
      // The backend `submitOnboardingResponse` callable still uses the legacy
      // 'personal' | 'nano' enum, so collapse indie/nano/pro down to 'nano': any
      // paid choice still counts as "paid" without needing an api contract bump.
      const planChoice: 'personal' | 'nano' = choice === 'free' ? 'personal' : 'nano';
      const payload = {
        sources: answers.sources,
        useCases: answers.useCases,
        teamSize: answers.teamSize ?? '',
        planChoice,
      };

      const attempt = () => apiClient.submitOnboardingResponse(payload);
      let res = await attempt();
      if (!res.success) {
        res = await attempt();
      }
      return res.success;
    },
    [answers.sources, answers.useCases, answers.teamSize],
  );

  const finishOnboarding = useCallback((destination: string) => {
    if (userId) {
      markOnboardingCompleteLocally(userId);
      clearProgress(userId);
    }
    navigate(destination, { replace: true });
  }, [userId, navigate]);

  /**
   * Speed the onboarding checks up to what the new plan actually allows.
   *
   * Step 4 creates the checks at the app's default, a minute or 5, and
   * `enforceTierCeiling` on the backend only ever clamps intervals DOWN on a tier
   * change. Correct in general, wrong here: someone who buys Pro for 15-second
   * checks otherwise walks away without them and nothing telling them to change it.
   * Best-effort, and deliberately not blocking: a failure here must never strand a
   * user who has just paid.
   *
   * The checks are read first, because they can be days old: onboarding survives a
   * reload, and somebody may have set an interval on the Checks page in between.
   */
  const upgradeFirstCheckInterval = useCallback(
    async (choice: Exclude<PlanKey, 'free'>) => {
      if (!userId || addedIds.length === 0) return;
      const minutes = getMinCheckIntervalSecondsForTier(choice) / 60;
      // Without an answer only this visit's sites are known well enough.
      const sites = await readInTime(
        async () => sitesToSpeedUp(addedIds, await getCheckSpeeds(userId), DEFAULT_MINUTES, minutes),
        sitesToSpeedUp(addedIds, addedNow, DEFAULT_MINUTES, minutes),
      );
      // `updateCheck` re-validates and rewrites url and name, so both have to be
      // sent, as they are on the check. It re-reads the tier from Clerk and refuses a
      // speed that plan does not allow, and Clerk can briefly still report the old
      // plan, hence the second try each site gets. Only the first is waited for.
      await speedUpSites(sites, async (site) =>
        (await apiClient.updateWebsite({ ...site, checkFrequency: minutes })).success);
    },
    [userId, addedIds, addedNow],
  );

  const runSubmitAndFinish = useCallback(
    async (choice: PlanKey, destination: string) => {
      setSubmitError(null);
      setSubmitting(true);
      try {
        const ok = await submitResponse(choice);
        if (!ok) {
          setSubmitError(
            "We couldn't save your answers. Please check your connection and try again.",
          );
          return;
        }
        if (choice !== 'free') {
          await upgradeFirstCheckInterval(choice);
        }
        trackOnboardingComplete(choice, Boolean(firstCheckResult) || addedSites.length > 0, alertsEnabled);
        finishOnboarding(destination);
      } finally {
        setSubmitting(false);
      }
    },
    // finishOnboarding changes only with `userId` and `navigate`, the two values
    // listed here before, so this callback is re-created exactly as often as it was.
    [submitResponse, upgradeFirstCheckInterval, firstCheckResult, addedSites, alertsEnabled, finishOnboarding],
  );

  const handleContinueFree = () => {
    void runSubmitAndFinish('free', nextDestination);
  };

  const handlePaidCheckoutComplete = (choice: Exclude<PlanKey, 'free'>) => {
    // A trial start only when Clerk really gave one, the same test the card's
    // wording used. Clerk keeps the callback from the click, so `trialEligible`
    // is the answer from before this checkout used the trial up. Anything else
    // was billed at once and is a subscription change, as Billing reports it.
    // Neither is revenue; purchases are reported server-side from the Clerk
    // webhook.
    if (offersTrial(findPlanEntry(choice), trialEligible)) {
      trackTrialStart(choice, billingPeriod, 'onboarding');
    } else {
      trackEvent('subscription_change', {
        kind: hasEverPaid ? 'resubscribe' : 'upgrade',
        plan: choice,
        period: billingPeriod,
        surface: 'onboarding',
      });
    }
    void runSubmitAndFinish(choice, nextDestination);
  };

  // A genuine subscriber finishing onboarding. Nothing was bought here, so no
  // checkout event: just record the tier they hold and finish. The button only
  // renders when `alreadySubscribed`, so `tier` is never 'free'.
  const handleAlreadySubscribedFinish = () => {
    void runSubmitAndFinish(tier as Exclude<PlanKey, 'free'>, nextDestination);
  };

  const handlePaidFallback = (choice: Exclude<PlanKey, 'free'>) => {
    // Billing opens on the card and the period that were clicked here.
    void runSubmitAndFinish(choice, `${billingPlansHref(choice)}&period=${billingPeriod}`);
  };

  const handleBeginCheckout = (choice: Exclude<PlanKey, 'free'>) => {
    const entry = findPlanEntry(choice);
    trackBeginCheckout(choice, billingPeriod, annualisedPrice(entry, billingPeriod));
  };

  // The survey is no longer a gate: every one of its steps has a Skip. The three
  // questions are analytics, and putting three mandatory your-benefit screens
  // between signup and any value bought drop-off for nothing. Continue stays
  // primary while an answer is selected so the intended path still reads as the
  // obvious one.
  const canAdvance =
    (step === STEP_SOURCES && answers.sources.length > 0) ||
    (step === STEP_USE_CASES && answers.useCases.length > 0) ||
    (step === STEP_TEAM_SIZE && answers.teamSize !== null);

  const goBack = () =>
    setStep((s) => {
      const i = steps.indexOf(s);
      return i > 0 ? steps[i - 1] : s;
    });
  const goNext = () =>
    setStep((s) => {
      const i = steps.indexOf(s);
      return i >= 0 && i < steps.length - 1 ? steps[i + 1] : s;
    });

  const skipStep = () => {
    const name = STEP_NAMES[step];
    if (name) trackOnboardingSkip(name);
    goNext();
  };

  // If we're sitting on a step that's no longer part of the active list (e.g.,
  // the probe resolves and it turns out the user has checks while we were on
  // step 4), jump forward to the next valid step.
  useEffect(() => {
    if (!steps.includes(step)) {
      const next = steps.find((s) => s > step) ?? steps[steps.length - 1];
      setStep(next);
    }
  }, [steps, step]);

  // One view event per step, per arrival. Without this the funnel had a signal at
  // the start and a signal at the end and nothing in between, so a drop-off could
  // be counted but never located.
  const lastTrackedStepRef = useRef<number | null>(null);
  useEffect(() => {
    if (!steps.includes(step)) return;
    if (lastTrackedStepRef.current === step) return;
    const name = STEP_NAMES[step];
    if (!name) return;
    lastTrackedStepRef.current = step;
    trackOnboardingStep(name, steps.indexOf(step), steps.length);
  }, [step, steps]);

  // Someone arriving at the alert step who is already covered should not be asked;
  // record that they were covered so the funnel can tell "enabled here" from
  // "already had it".
  const alreadyCoveredTrackedRef = useRef(false);
  useEffect(() => {
    if (hasExistingAlertChannel !== true || alreadyCoveredTrackedRef.current) return;
    alreadyCoveredTrackedRef.current = true;
    trackOnboardingAlertsEnabled('already_configured');
  }, [hasExistingAlertChannel]);

  // Before the server status has hydrated, returning-onboarded users would
  // briefly see step 1 before the redirect effect fires. Gate on hydration
  // (unless we're in force-preview mode) so they see a spinner instead.
  const awaitingHydration = !forcePreview && !onboardingStatus.hydrated;

  // Same form-flash guard, post-hydration: once we know the user is onboarded,
  // the redirect useEffect is queued but hasn't fired yet, so render a spinner
  // for that one frame instead of step 1's form.
  const awaitingRedirect =
    !forcePreview && onboardingStatus.hydrated && onboardingStatus.completed;

  // The hydration retry budget is ~16s, so a slow recovery can sit on the
  // spinner long enough to feel broken. Surface a secondary line after 5s
  // so the user knows we're still working, not stuck.
  const [showStillLoading, setShowStillLoading] = useState(false);
  useEffect(() => {
    if (!isLoading && !awaitingHydration) {
      setShowStillLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowStillLoading(true), 5000);
    return () => window.clearTimeout(timer);
  }, [isLoading, awaitingHydration]);

  if (isLoading || awaitingHydration || awaitingRedirect) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="font-mono text-foreground text-center">
          <div className="text-xl tracking-widest uppercase mb-2">Loading...</div>
          {showStillLoading && (
            <div className="text-sm text-muted-foreground mt-3 normal-case tracking-normal">
              This is taking longer than usual. Hang tight.
            </div>
          )}
        </div>
      </div>
    );
  }

  // The plan grid needs more room than the narrative steps above: all four cards
  // need the full width. Paid users never
  // reach either layout (they see the short "already subscribed" confirmation), so
  // only widen when we're actually rendering the grid.
  const isPlanGridVisible = step === STEP_PLAN && !alreadySubscribed;
  const planWidthClass = !isPlanGridVisible
    ? 'max-w-2xl'
    : 'max-w-7xl';

  // Which card to badge as recommended, from the survey answers and the sites
  // added on the way here.
  const recommendation = recommendForSites(
    recommendPlan({ useCases: answers.useCases, teamSize: answers.teamSize }),
    siteCount,
    onReverseTrial,
  );
  const chosenEntry = chosen ? findPlanEntry(chosen.plan) : null;
  const highlightedPlan = chosen?.plan ?? recommendation.recommended;

  const planCta = (entry: PlanMatrixEntry) =>
    renderOnboardingCta({
      entry,
      billingPeriod,
      clerkPlans: plans,
      submitting,
      trialEligible,
      onContinueFree: handleContinueFree,
      onBeginCheckout: handleBeginCheckout,
      onCheckoutComplete: handlePaidCheckoutComplete,
      onFallback: handlePaidFallback,
    });

  return (
    <div className="flex flex-col items-center px-4 py-6 sm:py-10 overflow-y-auto">
      <div className={cn('w-full transition-[max-width] duration-300', planWidthClass)}>
        {/* Header */}
        <div className="text-center mb-6 sm:mb-8">
          <div className="flex items-center justify-center gap-2 mb-3">
            <Logo className="size-8" intro />
          </div>
          <ProgressIndicator
            currentIndex={Math.max(0, steps.indexOf(step))}
            total={steps.length}
          />
        </div>

        {step === STEP_SOURCES && (
          <StepShell
            title="Where did you find us?"
            subtitle="Pick any that apply. It helps us know which channels actually work."
          >
            <OptionGrid
              options={SOURCE_OPTIONS}
              selected={answers.sources}
              onToggle={(v) => toggleMulti('sources', v)}
              columns={3}
            />
          </StepShell>
        )}

        {step === STEP_USE_CASES && (
          <StepShell
            title="What will you be using this for?"
            subtitle={
              chosen
                ? 'Select everything that fits. It helps us see what people monitor.'
                : 'Select everything that fits. We use this to pick the right plan for you next.'
            }
          >
            <OptionGrid
              options={USE_CASE_OPTIONS}
              selected={answers.useCases}
              onToggle={(v) => toggleMulti('useCases', v)}
              columns={2}
            />
          </StepShell>
        )}

        {step === STEP_TEAM_SIZE && (
          <StepShell
            title="Are you an individual or a team?"
            subtitle={
              chosen
                ? 'This stays between us. It helps us see who we are building for.'
                : 'This stays between us. It decides which plan we recommend on the last step.'
            }
          >
            <OptionGrid
              options={TEAM_SIZE_OPTIONS}
              selected={answers.teamSize ? [answers.teamSize] : []}
              onToggle={(v) => selectTeamSize(v)}
              columns={2}
            />
          </StepShell>
        )}

        {step === STEP_FIRST_CHECK && (
          <div>
            {/* Here from the start and never taken away, so a screen reader hears each change. */}
            <p role="status" className="sr-only">
              {addingList
                ? addingLine(listProgress, Math.min(siteList.sites.length, sitesThatFit))
                : pastedList && !listOutcome && !firstCheckResult ? listSummary(siteList) : ''}
            </p>
            {!firstCheckResult && !listOutcome && (
              <div className="text-center mb-6 sm:mb-8">
                <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                  <Zap className="h-5 w-5" />
                </div>
                <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">
                  {pastedList ? 'Add your sites' : 'Add your first check'}
                </h1>
                <p className="text-muted-foreground text-base">
                  {pastedList
                    ? "We'll start checking them right away."
                    : "Paste a URL. We'll monitor it and run a live check right now."}
                </p>
              </div>
            )}

            {listOutcome ? (
              <SiteListAdded
                added={listOutcome.added}
                problems={listOutcome.problems}
                nextLine={`${speedText(addedSites.at(-1)?.seconds ?? defaultIntervalSeconds(tier))} ${
                  steps.includes(STEP_ALERTS)
                    ? 'Alerts are the next step.'
                    : "We'll alert you the moment one goes down."
                }`}
                onFix={listOutcome.toFix.length > 0 ? fixSiteList : undefined}
                onContinue={goNext}
              />
            ) : !firstCheckResult ? (
              <div className="space-y-3">
                <div className="relative">
                  <Globe className="absolute left-3 top-4 h-4 w-4 text-muted-foreground pointer-events-none" />
                  <Textarea
                    ref={firstCheckInputRef}
                    rows={Math.min(8, firstCheckUrl.split('\n').length)}
                    aria-label="Site address, or a list of them"
                    aria-describedby={pastedList ? undefined : 'first-check-hint'}
                    inputMode="url"
                    enterKeyHint="go"
                    autoCapitalize="none"
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="https://example.com"
                    value={firstCheckUrl}
                    onChange={handleFirstCheckUrlChange}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                      // In a list Enter starts a new line, and Ctrl or Cmd with Enter adds it.
                      const newLine = pastedList ? !(e.ctrlKey || e.metaKey) : e.shiftKey;
                      if (newLine) return;
                      e.preventDefault();
                      if (firstCheckUrl.trim()) submitFirstCheck();
                    }}
                    disabled={firstCheckLoading}
                    // The height of the h-12 input the other steps have, until there is more than one line.
                    className={cn(
                      'min-h-12 max-h-44 resize-none py-[0.75rem] pl-10 text-base md:py-[0.875rem]',
                      !pastedList && 'break-all',
                    )}
                    autoFocus
                  />
                </div>

                {!pastedList ? (
                  <p id="first-check-hint" className="text-xs text-muted-foreground">
                    More than one site? Paste a list or a sheet column.
                  </p>
                ) : (
                  <SiteListPreview
                    list={siteList}
                    notes={limitNotes(
                      siteList.sites.length,
                      listRoom,
                      onReverseTrial ? { keeps: getTierLimits('free').maxChecks } : null,
                    )}
                  />
                )}

                {firstCheckError && (
                  <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{firstCheckError}</span>
                  </div>
                )}

                <Button
                  type="button"
                  size="lg"
                  onClick={submitFirstCheck}
                  disabled={
                    !firstCheckUrl.trim() || firstCheckLoading
                    || (pastedList && Math.min(siteList.sites.length, sitesThatFit) === 0)
                  }
                  className="w-full cursor-pointer gap-2 font-semibold disabled:cursor-not-allowed"
                >
                  {firstCheckLoading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {pastedList
                        ? `Adding sites… ${listProgress} of ${Math.min(siteList.sites.length, sitesThatFit)}`
                        : firstCheckPhase === 'adding' ? 'Adding check…' : 'Running live check…'}
                    </>
                  ) : (
                    <>
                      {pastedList
                        ? `Add ${countSites(Math.min(siteList.sites.length, sitesThatFit))}`
                        : 'Run check'}
                      <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </Button>
              </div>
            ) : (
              <div className="space-y-4">
                {(() => {
                  const isUp =
                    firstCheckResult.status === 'online' || firstCheckResult.status === 'up';
                  const hasMetric =
                    isUp && typeof firstCheckResult.responseTime === 'number' && firstCheckResult.responseTime > 0;
                  return (
                    <div
                      className={cn(
                        'relative overflow-hidden rounded-2xl border p-6 sm:p-7',
                        'animate-in fade-in zoom-in-95 duration-500 ease-out',
                        isUp
                          ? 'border-success/30 bg-gradient-to-br from-success/[0.09] via-success/[0.04] to-transparent'
                          : 'border-destructive/30 bg-gradient-to-br from-destructive/[0.09] via-destructive/[0.04] to-transparent'
                      )}
                    >
                      {/* Top row: live indicator + detailed status chip */}
                      <div className="flex items-center justify-between mb-5">
                        <div className="flex items-center gap-2.5">
                          <span className="relative flex size-2.5">
                            <span
                              className={cn(
                                'absolute inline-flex size-full animate-ping rounded-full opacity-75',
                                isUp ? 'bg-success' : 'bg-destructive'
                              )}
                            />
                            <span
                              className={cn(
                                'relative inline-flex size-full rounded-full',
                                isUp ? 'bg-success' : 'bg-destructive'
                              )}
                            />
                          </span>
                          <span
                            className={cn(
                              'text-[11px] font-medium uppercase tracking-[0.14em]',
                              isUp ? 'text-success' : 'text-destructive'
                            )}
                          >
                            {isUp ? 'Live · Monitoring' : 'Live · Watching'}
                          </span>
                        </div>
                      </div>

                      {/* Headline + metric */}
                      <div className="flex items-end justify-between gap-4 mb-5">
                        <div className="flex-1 min-w-0">
                          <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground mb-1">
                            {isUp ? "It's up" : "It's down"}
                          </h2>
                          {/*
                            This line used to promise "we'll alert you the moment
                            anything changes" unconditionally, before any channel
                            existed, which made it false for most people who read
                            it. Now it only claims what is true: the alert promise
                            belongs to the next step, unless the user already has a
                            channel and that step is being skipped.
                          */}
                          <p className="text-sm text-muted-foreground">
                            {steps.includes(STEP_ALERTS)
                              ? isUp
                                ? `${speedText(firstCheckResult.seconds)} Alerts are the next step.`
                                : "We're on it. Set up alerts next and we'll tell you when it's back."
                              : isUp
                                ? "We'll alert you the moment anything changes."
                                : "We've got you. We'll alert you the moment it's back."}
                          </p>
                        </div>
                        {hasMetric && (
                          <div className="text-right shrink-0 tabular-nums">
                            <div className="text-3xl sm:text-4xl font-bold tracking-tight text-success leading-none">
                              {firstCheckResult.responseTime}
                              <span className="text-sm font-semibold text-success/70 ml-0.5">
                                ms
                              </span>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2 rounded-lg bg-black/30 border border-border/40 px-3 py-2 font-mono text-xs sm:text-sm">
                        <Globe className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="truncate text-foreground/80">{firstCheckResult.url}</span>
                      </div>
                    </div>
                  );
                })()}

                <Button
                  type="button"
                  size="lg"
                  onClick={goNext}
                  className="w-full cursor-pointer gap-2 font-semibold"
                >
                  Continue
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        )}

        {step === STEP_ALERTS && (
          <div>
            {!alertsEnabled ? (
              <>
                <div className="text-center mb-6 sm:mb-8">
                  <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                    <BellRing className="h-5 w-5" />
                  </div>
                  <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">
                    Where should we reach you?
                  </h1>
                  <p className="text-muted-foreground text-base">
                    Monitoring without alerts is just a graph. We'll email this address the
                    moment something goes down, and again when it recovers.
                  </p>
                </div>

                <div className="space-y-3">
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
                    <Input
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="you@example.com"
                      value={alertEmail}
                      onChange={(e) => {
                        setTypedAlertEmail(e.target.value);
                        if (alertsError) setAlertsError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && alertEmail.trim() && !alertsSaving) {
                          e.preventDefault();
                          void enableAlerts();
                        }
                      }}
                      disabled={alertsSaving}
                      className="h-12 pl-10 text-base"
                    />
                  </div>

                  {alertsError && (
                    <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
                      <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span>{alertsError}</span>
                    </div>
                  )}

                  <Button
                    type="button"
                    size="lg"
                    onClick={() => void enableAlerts()}
                    disabled={!alertEmail.trim() || alertsSaving}
                    className="w-full cursor-pointer gap-2 font-semibold disabled:cursor-not-allowed"
                  >
                    {alertsSaving ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Turning on alerts…
                      </>
                    ) : (
                      <>
                        Email me when something breaks
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </Button>

                  <p className="text-center text-xs text-muted-foreground">
                    Down and recovery alerts, plus SSL and domain expiry. Change any of it
                    later on the Emails page.
                  </p>
                </div>
              </>
            ) : (
              <div className="space-y-4">
                <div className="relative overflow-hidden rounded-2xl border border-success/30 bg-gradient-to-br from-success/[0.09] via-success/[0.04] to-transparent p-6 sm:p-7 animate-in fade-in zoom-in-95 duration-500 ease-out">
                  <div className="flex items-center gap-2.5 mb-5">
                    <ShieldCheck className="h-4 w-4 text-success" />
                    <span className="text-[11px] font-medium uppercase tracking-[0.14em] text-success">
                      Alerts on
                    </span>
                  </div>
                  <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground mb-1">
                    You're covered
                  </h2>
                  <p className="text-sm text-muted-foreground mb-5">
                    Every check on your account, including ones you add later, will email
                    you when it goes down and when it recovers.
                  </p>
                  <div className="flex items-center gap-2 rounded-lg bg-black/30 border border-border/40 px-3 py-2 font-mono text-xs sm:text-sm">
                    <Mail className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate text-foreground/80">{alertEmail.trim()}</span>
                  </div>
                </div>

                <Button
                  type="button"
                  size="lg"
                  onClick={goNext}
                  className="w-full cursor-pointer gap-2 font-semibold"
                >
                  Continue
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        )}

        {step === STEP_PLAN && alreadySubscribed && (
          <div>
            <div className="text-center mb-8">
              <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-full bg-primary/10 text-primary">
                <Sparkles className="h-6 w-6" />
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">
                You're already subscribed
              </h1>
              <p className="text-muted-foreground text-base max-w-md mx-auto">
                Thanks for your support. We've got everything we need, so let's get you back to your checks.
              </p>
            </div>

            {submitError && (
              <div className="mb-4 mx-auto max-w-md flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{submitError}</span>
              </div>
            )}

            <div className="flex justify-center">
              <Button
                size="lg"
                onClick={handleAlreadySubscribedFinish}
                disabled={submitting}
                className="cursor-pointer gap-2 font-semibold disabled:cursor-not-allowed"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Saving…
                  </>
                ) : (
                  <>
                    Finish
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </Button>
            </div>
          </div>
        )}

        {step === STEP_PLAN && !alreadySubscribed && (
          <div>
            <div className="text-center mb-6">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">
                Choose your plan
              </h1>
              {onReverseTrial && reverseTrial.daysLeft > 0 && (
                <p className="text-sm font-medium text-primary mb-2">
                  You're on Nano free for {reverseTrial.daysLeft} more{' '}
                  {reverseTrial.daysLeft === 1 ? 'day' : 'days'}.{' '}
                  {trialEligible
                    ? `To keep it, start a new ${TRIAL_DAYS}-day trial. It runs from the day you start. Card needed, nothing charged today.`
                    : 'Pick a plan to keep it.'}
                </p>
              )}
              <p className="mx-auto max-w-2xl text-muted-foreground text-base">
                {chosenEntry
                  ? `You chose ${chosenEntry.name}, billed at ${
                      billingPeriod === 'annual'
                        ? `$${chosenEntry.priceAnnual}/year`
                        : `$${chosenEntry.priceMonthly}/month`
                    }.`
                  : recommendation.reason}{' '}
                {chosenEntry && chosenPlanTooSmall(chosenEntry.key, siteCount)}{' '}
                You can change this anytime.
              </p>
            </div>

            <div className="mb-6">
              <BillingPeriodToggle value={billingPeriod} onChange={setBillingPeriod} />
            </div>

            {submitError && (
              <div className="mb-4 mx-auto max-w-md flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{submitError}</span>
              </div>
            )}

            {/* Where the cards stack, the chosen one can be several screens down.
                Its button is repeated here rather than scrolling to the card, which
                would push Free out of view. */}
            {chosenEntry && (
              <div className="mb-8 mx-auto max-w-md xl:hidden">
                {planCta(chosenEntry)}
                <p className="mt-1.5 text-[11px] leading-tight text-center text-balance text-muted-foreground">
                  {checkoutNote(chosenEntry, billingPeriod, trialEligible)}
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 w-full md:grid-cols-2 xl:grid-cols-4">
              {PLAN_MATRIX.map((entry) => (
                <PlanCard
                  key={entry.key}
                  entry={entry}
                  billingPeriod={billingPeriod}
                  highlighted={entry.key === highlightedPlan}
                  highlightLabel={chosen ? 'Your pick' : 'Recommended'}
                  ctaNote={checkoutNote(entry, billingPeriod, trialEligible)}
                  cta={planCta(entry)}
                  footer={entry.key === 'pro' ? <ProTestimonial /> : undefined}
                />
              ))}
            </div>

          </div>
        )}

        {/* Nav controls. The check, alert and plan steps use their own CTAs. */}
        {SURVEY_STEPS.includes(step) && (
          <div className="flex items-center justify-between gap-3 mt-6 sm:mt-8">
            <Button
              type="button"
              variant="ghost"
              onClick={goBack}
              disabled={steps.indexOf(step) === 0}
              className="gap-2 cursor-pointer disabled:cursor-not-allowed"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </Button>
            <div className="flex items-center gap-1 sm:gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={skipStep}
                className="cursor-pointer text-muted-foreground"
              >
                Skip
              </Button>
              <Button
                type="button"
                onClick={goNext}
                disabled={!canAdvance}
                size="lg"
                className="gap-2 cursor-pointer disabled:cursor-not-allowed font-semibold"
              >
                Continue
                <ArrowRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}

        {step === STEP_FIRST_CHECK && (
          <div className="flex items-center justify-between mt-6">
            <Button
              type="button"
              variant="ghost"
              onClick={goBack}
              className="gap-2 cursor-pointer text-muted-foreground"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </Button>
            {!firstCheckResult && !firstCheckLoading && !(listOutcome && listOutcome.added > 0) && (
              <Button
                type="button"
                variant="ghost"
                onClick={skipStep}
                className="cursor-pointer text-muted-foreground"
              >
                {addedSites.length > 0 ? 'Continue without these' : 'Add later'}
              </Button>
            )}
          </div>
        )}

        {step === STEP_ALERTS && !alertsEnabled && (
          <div className="flex items-center justify-between mt-6">
            <Button
              type="button"
              variant="ghost"
              onClick={goBack}
              className="gap-2 cursor-pointer text-muted-foreground"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={skipStep}
              className="cursor-pointer text-muted-foreground"
            >
              Not now
            </Button>
          </div>
        )}

        {step === STEP_PLAN && (
          <div className="flex items-center justify-center mt-6">
            <Button
              type="button"
              variant="ghost"
              onClick={goBack}
              className="gap-2 cursor-pointer text-muted-foreground"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function StepShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="text-center mb-6 sm:mb-8">
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">{title}</h1>
        <p className="text-muted-foreground text-base">{subtitle}</p>
      </div>
      {children}
    </div>
  );
}

// Customer testimonial shown on the Pro card, tuned to match the amber/Pro
// tier palette so it reads as part of the card rather than a generic quote.
function ProTestimonial() {
  return (
    <figure className="rounded-lg border border-tier-pro/25 bg-tier-pro/[0.04] px-4 py-3 overflow-hidden">
      <blockquote className="text-xs leading-relaxed text-foreground italic">
        &ldquo;No-nonsense pricing, lightning fast alerts, and friendly support.
        There&rsquo;s not really a better choice.&rdquo;
      </blockquote>
      <figcaption className="mt-2.5 flex items-center gap-2.5 min-w-0">
        <img
          src="/testimonials/4u Entertainment Kai Randles.jpg"
          alt="Kai Randles"
          width={28}
          height={28}
          className="size-9 rounded-full object-cover shrink-0"
        />
        <div className="flex flex-col min-w-0">
          <span className="text-xs font-medium text-foreground">Kai Randles</span>
          <a
            href="https://4umediagroup.co.uk/"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 text-[11px] leading-none text-muted-foreground/60 min-w-0 hover:text-foreground transition-colors"
          >
            <img
              src="/testimonials/4u Entertainment Logo.png"
              alt=""
              width={48}
              height={12}
              className="h-3 w-auto max-w-12 rounded-[2px] object-contain object-left shrink-0"
            />
            <span className="truncate mt-[2px]">4u Entertainment</span>
          </a>
        </div>
      </figcaption>
    </figure>
  );
}

// Render the CTA for a plan card in the onboarding step-5 grid. Free: inline
// "Continue with Free" button (submits + bounces to the default next page).
// Paid plans: CheckoutButton wired up with onboarding-completion handlers.
// Step 5 only runs for users with no active subscription, so nearly every paid
// card here is a free-trial entry point. The label still follows Clerk's answer,
// as on Billing, because a churned user can land here again.
function renderOnboardingCta({
  entry,
  billingPeriod,
  clerkPlans,
  submitting,
  trialEligible,
  onContinueFree,
  onBeginCheckout,
  onCheckoutComplete,
  onFallback,
}: {
  entry: PlanMatrixEntry;
  billingPeriod: BillingPeriod;
  clerkPlans: ReturnType<typeof usePlans>['data'];
  submitting: boolean;
  trialEligible: boolean;
  onContinueFree: () => void;
  onBeginCheckout: (choice: Exclude<PlanKey, 'free'>) => void;
  onCheckoutComplete: (choice: Exclude<PlanKey, 'free'>) => void;
  onFallback: (choice: Exclude<PlanKey, 'free'>) => void;
}) {
  if (entry.key === 'free') {
    return (
      <Button
        variant="outline"
        className="w-full cursor-pointer disabled:cursor-not-allowed"
        onClick={onContinueFree}
        disabled={submitting}
      >
        {submitting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            Saving…
          </>
        ) : (
          'Continue with Free'
        )}
      </Button>
    );
  }

  const paidKey = entry.key as Exclude<PlanKey, 'free'>;
  const primaryClass = cn(
    'w-full cursor-pointer gap-2 font-semibold disabled:cursor-not-allowed',
    TIER_BUTTON_PRIMARY[entry.tier],
  );
  const clerkPlan = findClerkPlan(clerkPlans, entry.clerkSlugs);

  const label = paidCtaLabel(entry, trialEligible);

  if (clerkPlan?.id) {
    return (
      <CheckoutButton
        planId={clerkPlan.id}
        planPeriod={billingPeriod}
        onSubscriptionComplete={() => onCheckoutComplete(paidKey)}
        newSubscriptionRedirectUrl="/checks"
      >
        <Button
          variant="default"
          className={primaryClass}
          disabled={submitting}
          // Fires as the Clerk checkout drawer opens. Paired with `trial_start` in
          // onCheckoutComplete, this is what makes the plan step measurable: the
          // gap between the two is the checkout abandon rate.
          onClick={() => onBeginCheckout(paidKey)}
        >
          {label}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </CheckoutButton>
    );
  }

  // Plan catalogue hasn't loaded, or the slug isn't in Clerk yet. Fall back to the
  // billing page so the user can finish checkout there.
  return (
    <Button
      variant="default"
      className={primaryClass}
      onClick={() => {
        onBeginCheckout(paidKey);
        onFallback(paidKey);
      }}
      disabled={submitting}
    >
      {label}
      <ArrowRight className="h-4 w-4" />
    </Button>
  );
}

// --- GA4 sign_up conversion ------------------------------------------------
// The app end of the marketing→signup funnel. The marketing site fires
// `sign_up_click` on CTA clicks and stitches sessions cross-domain via the
// shared GA4 property (G-TW8WXE2TZP); we fire `sign_up` on genuine new-account
// creation so the two land in one session.
//
// Trigger: first authenticated load of /onboarding. Every post-auth redirect
// (email + every OAuth provider) funnels through /onboarding, and already-
// onboarded users are redirected away before this page renders, so this is the
// universal "first load of a new account" signal, not a sign-IN.
//
// Fire-once is enforced by two independent guards:
//  1. a per-user localStorage flag: covers re-render, reload, StrictMode's
//     double-mount, and the OAuth redirect round-trip (all same-browser); and
//  2. an account-age window, which covers the one case the flag can't: a returning,
//     not-yet-onboarded user signing IN on a fresh browser would re-render
//     onboarding with no local flag, but their account is no longer new.
const GA_SIGNUP_FIRED_PREFIX = 'exit1_ga_signup_fired:';
const NEW_ACCOUNT_WINDOW_MS = 60 * 60 * 1000; // 1 hour

function gaSignupAlreadyFired(userId: string): boolean {
  try {
    return localStorage.getItem(`${GA_SIGNUP_FIRED_PREFIX}${userId}`) === 'true';
  } catch {
    return false;
  }
}

function markGaSignupFired(userId: string) {
  try {
    localStorage.setItem(`${GA_SIGNUP_FIRED_PREFIX}${userId}`, 'true');
  } catch {
    // Storage unavailable (private mode / quota). The account-age window still
    // bounds re-fires to within the new-account window on this browser.
  }
}

function resolveSignUpMethod(
  user: { externalAccounts?: { provider?: string }[] } | null | undefined,
): SignUpMethod {
  const provider = user?.externalAccounts?.[0]?.provider;
  if (!provider) return 'email';
  const normalized = provider.replace(/^oauth_/, '');
  if (normalized === 'google' || normalized === 'github' || normalized === 'discord') {
    return normalized;
  }
  return 'clerk';
}

function useSignUpAnalytics({
  userId,
  user,
}: {
  userId: string | null | undefined;
  user: ReturnType<typeof useUser>['user'];
}) {
  const firedRef = useRef(false);

  useEffect(() => {
    if (!userId || !user || firedRef.current) return;
    if (gaSignupAlreadyFired(userId)) {
      firedRef.current = true;
      return;
    }
    const createdAt = user.createdAt?.getTime();
    if (!createdAt || Date.now() - createdAt > NEW_ACCOUNT_WINDOW_MS) return;

    firedRef.current = true;
    markGaSignupFired(userId);
    const acq = readAcquisition();
    trackSignUp(resolveSignUpMethod(user), {
      channel: acq.first?.channel,
      source: acq.first?.source,
      lastChannel: acq.last?.channel,
      placement: acq.placement,
      placementCampaign: acq.placementCampaign,
    });
  }, [userId, user]);
}
