import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Mail, MessageSquare, ChevronUp, ChevronDown, Sparkles, AlertTriangle } from 'lucide-react';
import { useUsage } from '@/hooks/useUsage';
import { usePlan } from '@/hooks/usePlan';
import { Button } from '@/components/ui/Button';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils';
import { getTierVisual } from '@/lib/tier-visual';
import { trialPrompt } from '@/components/billing/plan-matrix-data';
import { billingPlansHref } from '@/lib/billing-links';
import { nextTierWithMore } from '@/lib/subscription';

export function UsageWidget() {
  const { usage, loading } = useUsage();
  // SMS availability and "should we upsell" are two separate questions: the
  // first is the smsAlerts entitlement, the second is whether they already pay.
  const { tier, isFounders, paid, smsAlerts, trialEligible, isLoading: nanoLoading } = usePlan();
  const tierVisual = getTierVisual(tier, isFounders);
  const [isExpanded, setIsExpanded] = useState(false);
  const [hasAutoExpanded, setHasAutoExpanded] = useState(false);

  const emailMonthly = usage.email?.monthly;
  const emailPercent = emailMonthly && emailMonthly.max > 0
    ? Math.min(100, Math.round((emailMonthly.count / emailMonthly.max) * 100))
    : 0;

  const smsMonthly = usage.sms?.monthly;
  const smsPercent = smsMonthly && smsMonthly.max > 0
    ? Math.min(100, Math.round((smsMonthly.count / smsMonthly.max) * 100))
    : 0;

  const isEmailAtLimit = emailPercent >= 100;
  const isEmailNearLimit = emailPercent >= 70;
  const isSmsAtLimit = smsPercent >= 100;
  const isSmsNearLimit = smsPercent >= 70;

  // Auto-expand for free users at limit (only once per session)
  useEffect(() => {
    if (!loading && !nanoLoading && !paid && isEmailAtLimit && !hasAutoExpanded) {
      setIsExpanded(true);
      setHasAutoExpanded(true);
    }
  }, [loading, nanoLoading, paid, isEmailAtLimit, hasAutoExpanded]);

  // Don't show while loading
  if (nanoLoading || loading) {
    return null;
  }
  
  const hasEmailUsage = emailMonthly && emailMonthly.max > 0;

  if (!hasEmailUsage) {
    return null;
  }

  // Overall warning state (for border color)
  const hasWarning = isEmailNearLimit || isSmsNearLimit;
  const hasLimit = isEmailAtLimit || isSmsAtLimit;
  
  // Show more prominent state for free users at limit
  const showLimitAlert = !paid && isEmailAtLimit;
  // The email budget is a fixed 30-day bucket, not a calendar month, so name
  // the real reset date rather than "next month".
  const emailResetLabel = emailMonthly?.windowEnd
    ? new Date(emailMonthly.windowEnd).toLocaleString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
    : null;
  const emailUpgradeTier = nextTierWithMore(tier, 'emailsPerMonth')?.tier ?? null;
  const trial = trialPrompt(emailUpgradeTier, trialEligible);

  return (
    <div className="usage-widget fixed bottom-16 right-4 z-20 hidden sm:block">
      <div
        className={cn(
          "rounded-lg border shadow-lg backdrop-blur-xl transition-all duration-200",
          "bg-background/95 dark:bg-background/90",
          isExpanded ? "w-72" : "w-auto",
          hasLimit && "border-destructive/50",
          hasWarning && !hasLimit && "border-warning/50"
        )}
      >
        {/* Collapsed state - just show a small indicator */}
        {!isExpanded && (
          <button
            onClick={() => setIsExpanded(true)}
            className="flex items-center gap-3 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <Mail className="w-3.5 h-3.5" />
              <span className={cn(
                isEmailAtLimit && "text-destructive",
                isEmailNearLimit && !isEmailAtLimit && "text-warning"
              )}>
                {emailMonthly?.count}/{emailMonthly?.max}
              </span>
            </span>
            {smsAlerts && smsMonthly && (
              <span className="flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5" />
                <span className={cn(
                  isSmsAtLimit && "text-destructive",
                  isSmsNearLimit && !isSmsAtLimit && "text-warning"
                )}>
                  {smsMonthly.count}/{smsMonthly.max}
                </span>
              </span>
            )}
            <ChevronUp className="w-3 h-3 opacity-50" />
          </button>
        )}

        {/* Expanded state - show full details */}
        {isExpanded && (
          <div className="p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-sm font-medium flex items-center gap-2">
                Monthly Usage
                {tierVisual.palette && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 text-[10px] font-semibold lowercase",
                      tierVisual.palette.shadow,
                      tierVisual.palette.text,
                    )}
                  >
                    <tierVisual.Icon className="h-2.5 w-2.5" />
                    {tierVisual.label}
                  </span>
                )}
              </h4>
              <button
                onClick={() => setIsExpanded(false)}
                className="p-1 text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Limit reached alert for free users */}
            {showLimitAlert && (
              <div className="mb-3 p-2.5 rounded-md bg-destructive/10 border border-destructive/20">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
                  <div className="text-xs">
                    <p className="font-medium text-destructive">Email limit reached</p>
                    <p className="text-muted-foreground mt-0.5">{emailResetLabel
                        ? `You won't receive email alerts until ${emailResetLabel}.`
                        : "You won't receive email alerts until your limit resets."}</p>
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-3">
              {/* Email usage */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5 text-muted-foreground">
                    <Mail className="w-3.5 h-3.5" />
                    <span>Email alerts</span>
                  </div>
                  <span className={cn(
                    "font-medium",
                    isEmailAtLimit && "text-destructive",
                    isEmailNearLimit && !isEmailAtLimit && "text-warning"
                  )}>
                    {emailMonthly?.count}/{emailMonthly?.max}
                  </span>
                </div>
                <Progress 
                  value={emailPercent} 
                  className={cn(
                    "h-1.5",
                    isEmailAtLimit && "[&>div]:bg-destructive",
                    isEmailNearLimit && !isEmailAtLimit && "[&>div]:bg-warning"
                  )}
                />
              </div>

              {/* SMS usage - show actual usage on Pro, locked below it */}
              {smsAlerts && smsMonthly ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>SMS alerts</span>
                    </div>
                    <span className={cn(
                      "font-medium",
                      isSmsAtLimit && "text-destructive",
                      isSmsNearLimit && !isSmsAtLimit && "text-warning"
                    )}>
                      {smsMonthly.count}/{smsMonthly.max}
                    </span>
                  </div>
                  <Progress 
                    value={smsPercent} 
                    className={cn(
                      "h-1.5",
                      isSmsAtLimit && "[&>div]:bg-destructive",
                      isSmsNearLimit && !isSmsAtLimit && "[&>div]:bg-warning"
                    )}
                  />
                </div>
              ) : (
                <div className="space-y-1.5 opacity-50">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>SMS alerts</span>
                    </div>
                    <span className="text-muted-foreground text-[10px]">Pro only</span>
                  </div>
                  <Progress value={0} className="h-1.5" />
                </div>
              )}
            </div>

            {/* Upgrade CTA - only for free users */}
            {!paid && (
              <div className="mt-4 pt-3 border-t">
                <Button asChild size="sm" className="w-full gap-1.5 cursor-pointer h-8 text-xs">
                  <Link to={billingPlansHref(emailUpgradeTier)}>
                    <Sparkles className="w-3 h-3" />
                    {trial?.label ?? 'Upgrade for more email alerts'}
                  </Link>
                </Button>
                {trial && (
                  <p className="mt-1.5 text-[11px] leading-tight text-center text-muted-foreground">
                    More email alerts. {trial.terms}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
