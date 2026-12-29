import React from 'react';
import { Link } from "react-router-dom"
import { AppSidebar } from './AppSidebar';
import { SystemAlert } from './SystemAlert';
import { PastDueBanner } from './PastDueBanner';
import { ReverseTrialBanner } from './ReverseTrialBanner';
import { NewYearBanner } from './NewYearBanner';
import { TeamAccountBanner } from './TeamAccountBanner';
import { DeployModeBanner } from './DeployModeBanner';
import NotificationBell from './NotificationBell';
import HelpButton from './HelpButton';
import { DocsLink } from './DocsLink';
import { GlobalSearch } from './GlobalSearch';
import { UsageWidget } from './UsageWidget';
import { WhatsNewDialog } from './WhatsNewDialog';
import Footer from './Footer';
import { useAuth } from "@clerk/clerk-react";
import { usePlan } from "@/hooks/usePlan";
import { TRIAL_DAYS, TRIAL_TERMS } from "@/components/billing/plan-matrix-data";
import { billingPlansHref } from "@/lib/billing-links";
import { TrialEligibleContext } from "@/lib/trial-eligible-context";
import { useAdmin } from "@/hooks/useAdmin";
import { useChecks } from "@/hooks/useChecks";
import { useAccountId } from "@/AccountProvider";
import { useTierSync } from "@/hooks/useTierSync"
import { getTierVisual } from "@/lib/tier-visual"
import { cn } from "@/lib/utils"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Button } from "@/components/ui/Button"

const Layout = ({ children }: { children: React.ReactNode }) => {
  useTierSync()
  const { isSignedIn } = useAuth();
  const accountId = useAccountId();
  const { tier, isFounders, smsAlerts, trialEligible, isLoading } = usePlan();
  const { isAdmin } = useAdmin();
  const { checks } = useChecks(accountId, () => {}, { realtime: true });
  const tierVisual = getTierVisual(tier, isFounders);

  return (
    <SidebarProvider defaultOpen={false}>
      <div className="flex h-svh w-full max-w-full overflow-hidden">
        <AppSidebar />
        <SidebarInset className="min-w-0 flex-1 flex flex-col overflow-clip rounded-none m-0 md:peer-data-[variant=inset]:m-0 md:peer-data-[variant=inset]:ml-0 md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-0 md:peer-data-[variant=inset]:rounded-none">
          <DeployModeBanner />
          <div className="app-topbar sticky top-0 z-20 isolate h-12 -mb-12 overflow-visible border-b border-border/40 bg-background/90 backdrop-blur-xl backdrop-saturate-150 shadow-sm supports-[backdrop-filter]:bg-background/75 dark:bg-primary/95 dark:supports-[backdrop-filter]:bg-black/60">
            <div className="relative h-12 flex items-center gap-2 px-2 sm:px-3 md:px-4 py-1 overflow-visible">
              {/* Left group: sidebar trigger + plan badge */}
              <div className="flex items-center gap-1 sm:gap-2 shrink-0">
                <SidebarTrigger
                  className="hidden sm:inline-flex size-6 cursor-pointer text-muted-foreground hover:text-foreground hover:bg-transparent focus-visible:ring-0 opacity-40 hover:opacity-100 flex-shrink-0 touch-manipulation"
                  aria-label="Toggle sidebar"
                  title="Toggle sidebar"
                />
                {isSignedIn && !isLoading && (
                  <span className="select-none inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap">
                    {tierVisual.palette ? (
                      // The plan name doubles as the way into billing, so a
                      // paying user looking for their card or invoices has an
                      // obvious place to click.
                      <Link
                        to="/billing"
                        data-tier-accent
                        title="Plans & billing"
                        className={cn(
                          "inline-flex items-center gap-1 cursor-pointer rounded-sm hover:opacity-80 transition-opacity",
                          tierVisual.palette.shadow,
                        )}
                        style={{ ['--tier-accent' as string]: tierVisual.palette.glow }}
                      >
                        <tierVisual.Icon className="h-3.5 w-3.5 flex-shrink-0" />
                        <span className="font-semibold lowercase">
                          {tierVisual.label}
                        </span>
                      </Link>
                    ) : (
                      <>
                        <span className="hidden sm:inline font-semibold text-muted-foreground/90">free</span>
                        <Button
                          asChild
                          size="sm"
                          variant="outline"
                          className="btn-upgrade-shine h-6 px-2 text-xs font-medium cursor-pointer bg-tier-nano/15 border-tier-nano/40 text-tier-nano hover:bg-tier-nano/25 hover:border-tier-nano/60 hover:text-tier-nano touch-manipulation whitespace-nowrap inline-flex"
                        >
                          {trialEligible ? (
                            <Link to={billingPlansHref("nano")} title={`${TRIAL_DAYS} days free. ${TRIAL_TERMS}`}>
                              <span className="sm:hidden">Try free</span>
                              <span className="hidden sm:inline">Try free for {TRIAL_DAYS} days</span>
                            </Link>
                          ) : (
                            <Link to="/billing?tab=plans">Upgrade</Link>
                          )}
                        </Button>
                      </>
                    )}
                  </span>
                )}
              </div>

              {/* Center: global search */}
              <div className="flex-1 flex justify-center min-w-0 px-2">
                {/* The only `paidOnly` search entry is SMS, which is Pro-only —
                    so `isPaid` here is the smsAlerts entitlement, not "is paying". */}
                {isSignedIn && (
                  <GlobalSearch checks={checks} isAdmin={isAdmin} isPaid={smsAlerts} />
                )}
              </div>

              {/* Right: feedback + notification bell */}
              <div className="shrink-0 overflow-visible pt-1 flex items-center gap-1 sm:gap-2">
                {isSignedIn && (
                  <div className="hidden sm:flex">
                    <DocsLink />
                  </div>
                )}
                {isSignedIn && (
                  <div className="hidden sm:flex">
                    <HelpButton />
                  </div>
                )}
                <NotificationBell />
              </div>
            </div>
          </div>
          <main className="flex flex-1 flex-col min-h-0 min-w-0 overflow-y-auto overflow-x-hidden" style={{ overscrollBehavior: 'contain' }}>
            <div className="flex flex-1 flex-col pt-16 pb-6 px-1 sm:px-4 md:px-6 lg:px-12">
              <SystemAlert />
              {isSignedIn && <PastDueBanner />}
              {isSignedIn && <ReverseTrialBanner />}
              {isSignedIn && <NewYearBanner />}
              {isSignedIn && <TeamAccountBanner />}
              <TrialEligibleContext.Provider value={trialEligible}>
                {children}
              </TrialEligibleContext.Provider>
            </div>
            <Footer />
          </main>
          {isSignedIn && <UsageWidget />}
          {isSignedIn && <WhatsNewDialog />}
        </SidebarInset>
      </div>
    </SidebarProvider>
  );
};

export default Layout; 
