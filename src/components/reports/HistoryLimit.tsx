import { UpgradeBanner } from '@/components/ui/UpgradeBanner';
import { formatNumber } from '@/lib/reports/format';
import { formatRetentionForTier, nextTierWithMore, type TierKey } from '@/lib/subscription';

interface HistoryLimitProps {
  planDays: number;
  tier: TierKey;
  /** False for a member: the plan is the owner's. */
  canUpgrade: boolean;
}

/** Why the report goes no further back. */
export function HistoryLimit({ planDays, tier, canUpgrade }: HistoryLimitProps) {
  const keeps = planDays < 365 ? `${formatNumber(planDays)} days` : planDays < 730 ? '1 year' : `${Math.round(planDays / 365)} years`;
  const next = canUpgrade ? nextTierWithMore(tier, 'retentionDays', planDays) : null;
  if (!next) {
    return <p role="status" className="text-sm text-muted-foreground">This account keeps {keeps} of history, so the report goes no further back.</p>;
  }
  return (
    <UpgradeBanner
      variant="teaser"
      targetTier={next.tier}
      message={`Your plan keeps ${keeps} of history. ${next.name} keeps ${formatRetentionForTier(next.tier)}.`}
    />
  );
}
