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

export function trackEvent(name: string, params?: Record<string, unknown>): void {
  if (typeof window === 'undefined' || typeof window.gtag !== 'function') return;
  window.gtag('event', name, params ?? {});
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
export function trackOnboardingAlertsEnabled(source: 'button' | 'already_configured'): void {
  trackEvent('onboarding_alerts_enabled', { source });
}

export function trackOnboardingComplete(planChoice: string, hadCheck: boolean, hadAlerts: boolean): void {
  trackEvent('onboarding_complete', {
    plan_choice: planChoice,
    had_check: hadCheck,
    had_alerts: hadAlerts,
  });
}

// GA4 ecommerce events for the plan picker. `value` is the annualised price so
// monthly and annual plans are comparable in one report. `source` says which
// surface started the checkout (onboarding, billing, or a CTA's ?src= tag).
export function trackBeginCheckout(
  planKey: string,
  period: string,
  value: number,
  source: string = 'onboarding',
): void {
  trackEvent('begin_checkout', {
    currency: 'USD',
    value,
    source,
    items: [{ item_id: planKey, item_name: planKey, item_category: 'plan', price: value }],
  });
  if (source === 'onboarding') {
    trackEvent('onboarding_plan_selected', { plan: planKey, period });
  }
}

// Every paid plan starts with a free trial, so a completed Clerk checkout in
// the browser is a trial start, not revenue. Booking it as a full-price
// `purchase` inflated revenue with trials that may never convert. Real
// purchases (the first successful charge) should be reported server-side from
// the billing webhook, where the charge and its subscription id are known.
export function trackTrialStart(planKey: string, period: string, source: string = 'onboarding'): void {
  trackEvent('trial_start', {
    plan: planKey,
    period,
    source,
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
export function trackUpgradeCtaClick(source: string, targetTier: string): void {
  trackEvent('upgrade_cta_click', { source, target_tier: targetTier });
}

/** A check was created successfully. */
export function trackCheckCreated(params: Record<string, unknown> = {}): void {
  trackEvent('check_created', params);
}
