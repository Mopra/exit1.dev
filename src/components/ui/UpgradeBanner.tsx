import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Rocket, Sparkles, X } from 'lucide-react';
import { Alert, AlertDescription } from './alert';
import { Button } from './Button';
import { trialPrompt } from '@/components/billing/plan-matrix-data';
import { billingPlansHref } from '@/lib/billing-links';
import { useTrialEligible } from '@/lib/trial-eligible-context';
import { trackUpgradeCtaClick } from '@/lib/analytics';
import type { TierKey } from '@/lib/subscription';

type TargetTier = 'indie' | 'nano' | 'pro';

const TIER_LABEL: Record<TargetTier, string> = {
  indie: 'Indie',
  nano: 'Nano',
  pro: 'Pro',
};

interface UpgradeBannerProps {
  message: string;
  description?: string;
  variant?: 'limit' | 'teaser';
  onDismiss?: () => void;
  /**
   * Tier being promoted. Drives the default label and preselects that plan on
   * the Billing page. Pass the tier the message names, or the button and the
   * message disagree. `free` and null mean no tier: the button says "See plans".
   */
  targetTier?: TierKey | null;
  ctaLabel?: string;
  ctaHref?: string;
  /** Analytics label for the CTA click. Defaults to the current route. */
  source?: string;
}

export const UpgradeBanner: React.FC<UpgradeBannerProps> = ({
  message,
  description,
  variant = 'limit',
  onDismiss,
  targetTier,
  ctaLabel,
  ctaHref,
  source,
}) => {
  const { pathname } = useLocation();
  const target: TargetTier | null = targetTier && targetTier !== 'free' ? targetTier : null;
  const trial = trialPrompt(target, useTrialEligible());
  const resolvedCtaLabel =
    trial?.label ?? ctaLabel ?? (target ? `Upgrade to ${TIER_LABEL[target]}` : 'See plans');
  const resolvedCtaHref = ctaHref ?? billingPlansHref(target);
  const handleCtaClick = () =>
    trackUpgradeCtaClick(source ?? `upgrade_banner:${pathname}`, target ?? 'none');

  if (variant === 'teaser') {
    return (
      <div className="rounded-lg border border-primary/20 bg-gradient-to-br from-primary/10 via-primary/5 to-transparent backdrop-blur-sm p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3">
            <Sparkles className="h-5 w-5 text-primary shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-sm text-foreground">{message}</p>
              {description && (
                <p className="text-xs text-muted-foreground">{description}</p>
              )}
              {trial && <p className="text-xs text-muted-foreground">{trial.terms}</p>}
            </div>
          </div>
          <Button asChild size="sm" className="cursor-pointer w-full sm:w-auto shrink-0">
            <Link to={resolvedCtaHref} onClick={handleCtaClick}>{resolvedCtaLabel}</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Alert className="border-warning/30 bg-warning/10 backdrop-blur-sm relative">
      <Rocket className="h-4 w-4 text-warning self-center !translate-y-0" />
      <AlertDescription className={`text-sm text-foreground flex items-center gap-3 flex-wrap ${onDismiss ? 'pr-8' : ''}`}>
        <span>{message}</span>
        <Button asChild size="sm" className="cursor-pointer w-fit shrink-0">
          <Link to={resolvedCtaHref} onClick={handleCtaClick}>{resolvedCtaLabel}</Link>
        </Button>
        {trial && <span className="text-xs text-muted-foreground">{trial.terms}</span>}
      </AlertDescription>
      {onDismiss && (
        <button
          onClick={onDismiss}
          className="absolute top-1/2 -translate-y-1/2 right-3 rounded-sm opacity-70 hover:opacity-100 transition-opacity focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 p-1"
          aria-label="Dismiss"
        >
          <X className="h-4 w-4 text-foreground" />
        </button>
      )}
    </Alert>
  );
};
