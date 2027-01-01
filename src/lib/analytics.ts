// Thin, typed wrapper around the gtag.js snippet bootstrapped in index.html
// (GA4 property G-TW8WXE2TZP, the same stream the marketing site uses so the
// signup funnel stitches into one cross-domain session).
//
// `window.gtag` is defined synchronously by the inline snippet in <head>, so it
// exists by the time any React code runs, even while the async gtag.js library
// is still downloading, calls just queue in `dataLayer`.

type GtagArgs =
  | ['js', Date]
  | ['config', string, Record<string, unknown>?]
  | ['event', string, Record<string, unknown>?];

declare global {
  interface Window {
    gtag?: (...args: GtagArgs) => void;
    dataLayer?: unknown[];
  }
}

// Methods we actually expose on the sign-up screen (SignUpForm.tsx). 'email' is
// the password path; the rest are Clerk OAuth providers.
export type SignUpMethod = 'email' | 'google' | 'github' | 'discord' | 'clerk';

// GA4 reads these event parameter names as the traffic source of the session.
// An event that sent `source: 'button'` as plain data turned its session, and
// that visitor's later direct sessions, into source "button" in the Unassigned
// channel. Use `trigger` or `surface` for event data. If one of these names
// slips in anyway, it is sent with an `ev_` prefix so it cannot touch
// attribution.
const RESERVED_TRAFFIC_PARAMS = new Set([
  'source',
  'medium',
  'campaign',
  'campaign_id',
  'campaign_name',
  'campaign_source',
  'campaign_medium',
  'campaign_term',
  'campaign_content',
  'term',
  'content',
]);

function withoutTrafficParams(params: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (RESERVED_TRAFFIC_PARAMS.has(key)) {
      if (import.meta.env.DEV) {
        console.warn(`[analytics] "${key}" is a GA4 traffic source parameter, sent as "ev_${key}"`);
      }
      safe[`ev_${key}`] = value;
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

export function trackEvent(name: string, params?: Record<string, unknown>): void {
  if (typeof window === 'undefined' || typeof window.gtag !== 'function') return;
  window.gtag('event', name, withoutTrafficParams(params ?? {}));
}

// GA4 recommended `sign_up` conversion event. Fire ONLY on genuine new-account
// creation, exactly once per account. See useSignUpAnalytics in Onboarding.tsx.
//
// `source` is our own first-touch record (src/lib/acquisition.ts), sent along
// because GA4's session source is often missing or wrong for signups. The CTA
// placement reuses the `cta_medium` / `cta_campaign` names the website sends on
// sign_up_click, so one pair of custom dimensions covers both events.
export function trackSignUp(
  method: SignUpMethod,
  source?: {
    channel?: string | null;
    source?: string | null;
    lastChannel?: string | null;
    placement?: string | null;
    placementCampaign?: string | null;
  },
): void {
  trackEvent('sign_up', {
    method,
    acq_channel: source?.channel || '(none)',
    acq_source: source?.source || '(none)',
    acq_last_channel: source?.lastChannel || '(none)',
    cta_medium: source?.placement || '(none)',
    cta_campaign: source?.placementCampaign || '(none)',
  });
}

// ---------------------------------------------------------------------------
// Sign-up form funnel
// ---------------------------------------------------------------------------
//
// Fills the gap between the /sign-up page view and `sign_up`: who pressed a
// button, who was stopped by an error, and who reached the email code step.
// `surface` is 'sign_up' for the sign-up page and 'login' for the sign-in
// form, which creates an account when the email is unknown.

export type SignUpSurface = 'sign_up' | 'login';
export type SignUpStep = 'validate' | 'create' | 'oauth' | 'verify';

/** 'oauth_google' and friends to the method names `sign_up` already uses. */
export function signUpMethodFromStrategy(strategy: string): SignUpMethod {
  const name = strategy.replace(/^oauth_/, '');
  return name === 'google' || name === 'github' || name === 'discord' ? name : 'clerk';
}

// Only a code ever leaves the browser. Anything that does not look like a
// code (a message, an email, something the visitor typed) becomes 'unknown'.
function safeErrorCode(code: string | undefined): string {
  return code && /^[a-z0-9_]{1,64}$/i.test(code) ? code.toLowerCase() : 'unknown';
}

/** The form was submitted or an OAuth button was pressed. */
export function trackSignUpSubmit(method: SignUpMethod, surface: SignUpSurface = 'sign_up'): void {
  trackEvent('sign_up_submit', { method, surface });
}

/** A sign-up attempt stopped. `code` is a Clerk error code or one of our own `client_` codes. */
export function trackSignUpError(
  method: SignUpMethod,
  code: string | undefined,
  step: SignUpStep,
  surface: SignUpSurface = 'sign_up',
): void {
  trackEvent('sign_up_error', { method, error_code: safeErrorCode(code), step, surface });
}

/**
 * The visitor was stopped by `client_terms_not_accepted` and then pressed
 * "Agree and continue". A normal `sign_up_submit` follows, as it does when
 * someone ticks the box and presses the button again.
 */
export function trackSignUpTermsAgreed(method: SignUpMethod, surface: SignUpSurface = 'sign_up'): void {
  trackEvent('sign_up_terms_agreed', { method, surface });
}

/** The email code step appeared. */
export function trackSignUpVerifyShown(surface: SignUpSurface = 'sign_up'): void {
  trackEvent('sign_up_verify_shown', { method: 'email', surface });
}

/** A new email code was asked for. */
export function trackSignUpCodeResend(surface: SignUpSurface = 'sign_up'): void {
  trackEvent('sign_up_code_resend', { method: 'email', surface });
}

/** "Change it" was pressed on the email code step. */
export function trackSignUpEmailChange(surface: SignUpSurface = 'sign_up'): void {
  trackEvent('sign_up_email_change', { method: 'email', surface });
}

/** Back from Google, GitHub or Discord without an account. */
export function trackSignUpProviderReturn(method: SignUpMethod): void {
  trackEvent('sign_up_provider_return', { method, surface: 'sign_up' });
}

/** The form stopped waiting. `captchaShown` when a challenge was on screen at that moment. */
export function trackSignUpTimeLimit(captchaShown: boolean): void {
  trackEvent('sign_up_time_limit', { method: 'email', surface: 'sign_up', step: captchaShown ? 'captcha' : 'create' });
}

// ---------------------------------------------------------------------------
// Onboarding funnel
// ---------------------------------------------------------------------------
//
// Until these existed the only two signals were `sign_up` on first load and the
// `submitOnboardingResponse` callable at the very end, and the BigQuery table
// only ever received completed responses. That measured survivors, not a funnel:
// there was no way to see which step people abandoned, or how many reached the
// plan picker and left. Every step now reports on view, and the plan picker
// reports the standard GA4 ecommerce trio so it shows up in the funnel report.

/** Stable slugs so a step reorder does not break historical reporting. */
export type OnboardingStepName =
  | 'sources'
  | 'use_cases'
  | 'team_size'
  | 'first_check'
  | 'alerts'
  | 'plan';

export function trackOnboardingStep(step: OnboardingStepName, index: number, total: number): void {
  trackEvent('onboarding_step_viewed', { step, step_index: index + 1, step_total: total });
}

export function trackOnboardingSkip(step: OnboardingStepName): void {
  trackEvent('onboarding_step_skipped', { step });
}

/** Fired when the alert step actually writes a channel, not when it renders. */
export function trackOnboardingAlertsEnabled(trigger: 'button' | 'already_configured'): void {
  trackEvent('onboarding_alerts_enabled', { trigger });
}

/** A pasted list of sites was added in the first check step. One address on its own sends no such event. */
export function trackOnboardingList(result: { added: number; failed: number; looksWrong: number; overLimit: number }): void {
  trackEvent('onboarding_list_added', {
    added: result.added,
    failed: result.failed,
    looks_wrong: result.looksWrong,
    over_limit: result.overLimit,
  });
}

export function trackOnboardingComplete(planChoice: string, hadCheck: boolean, hadAlerts: boolean): void {
  trackEvent('onboarding_complete', {
    plan_choice: planChoice,
    had_check: hadCheck,
    had_alerts: hadAlerts,
  });
}

// GA4 ecommerce events for the plan picker. `value` is the annualised price so
// monthly and annual plans are comparable in one report. `surface` says where
// the checkout started (onboarding, billing, or a CTA's ?src= tag). It is not
// called `source`, which GA4 would read as the traffic source.
export function trackBeginCheckout(
  planKey: string,
  period: string,
  value: number,
  surface: string = 'onboarding',
): void {
  trackEvent('begin_checkout', {
    currency: 'USD',
    value,
    surface,
    items: [{ item_id: planKey, item_name: planKey, item_category: 'plan', price: value }],
  });
  if (surface === 'onboarding') {
    trackEvent('onboarding_plan_selected', { plan: planKey, period });
  }
}

// Every paid plan starts with a free trial, so a completed Clerk checkout in
// the browser is a trial start, not revenue. Booking it as a full-price
// `purchase` inflated revenue with trials that may never convert. Real
// purchases (the first successful charge) should be reported server-side from
// the billing webhook, where the charge and its subscription id are known.
export function trackTrialStart(planKey: string, period: string, surface: string = 'onboarding'): void {
  trackEvent('trial_start', {
    plan: planKey,
    period,
    surface,
    value: 0,
    currency: 'USD',
  });
}

// Kept for a real, charged purchase. Do not call it for trial checkouts (see
// trackTrialStart above); real purchases should come from the server.
export function trackPurchase(
  planKey: string,
  period: string,
  value: number,
  userId?: string | null,
): void {
  trackEvent('purchase', {
    currency: 'USD',
    value,
    // GA4 dedupes `purchase` on transaction_id, so it must be unique per real
    // transaction. Clerk does not hand the subscription id back to the CTA
    // callback, so scope it to the user, plan, period and time instead: a
    // constant id would have GA4 drop every purchase after the first one.
    transaction_id: `${userId ?? 'anon'}-${planKey}-${period}-${Date.now()}`,
    items: [{ item_id: planKey, item_name: planKey, item_category: 'plan', price: value }],
  });
}

/** Clicks on an upgrade CTA (UpgradeBanner, FeatureGate). */
export function trackUpgradeCtaClick(surface: string, targetTier: string): void {
  trackEvent('upgrade_cta_click', { surface, target_tier: targetTier });
}

/** A check was created successfully. */
export function trackCheckCreated(params: Record<string, unknown> = {}): void {
  trackEvent('check_created', params);
}
