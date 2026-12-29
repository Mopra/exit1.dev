import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './Select';
import { Label } from './Label';
import { Button } from './Button';
import { cheapestTierForIntervalSeconds, type TierKey } from '../../lib/subscription';
import { billingPlansHref } from '../../lib/billing-links';
import { CHECK_INTERVALS, formatIntervalLabel } from '../../lib/check-intervals';

export { CHECK_INTERVALS, formatIntervalLabel };

interface CheckIntervalSelectorProps {
  value: number;
  onChange: (interval: number) => void;
  label?: string;
  helperText?: string;
  className?: string;
  disabled?: boolean;
  /**
   * The plan floor in seconds. Faster intervals are shown locked with the tier
   * that unlocks them, and picking one renders an upgrade hint instead of
   * applying. Interval speed is the main thing the paid tiers sell; the old
   * behaviour of filtering those options out of the list made the one
   * differentiator worth paying for invisible to exactly the people being asked to
   * pay for it.
   */
  minSeconds?: number;
  /**
   * Which plan unlocks a locked interval, for check types with a floor of their
   * own (DNS). Intervals no plan offers are left out.
   */
  tierForInterval?: (seconds: number) => { tier: TierKey; name: string } | null;
  /** Slower ceiling. A real constraint, not an upsell: nothing sells slower checks. */
  maxSeconds?: number;
}

const CheckIntervalSelector: React.FC<CheckIntervalSelectorProps> = ({
  value,
  onChange,
  label = 'Check Interval',
  helperText,
  className = '',
  disabled = false,
  minSeconds,
  tierForInterval = cheapestTierForIntervalSeconds,
  maxSeconds,
}) => {
  const [locked, setLocked] = useState<{ seconds: number; tierName: string; tier: TierKey | null } | null>(null);

  const isLocked = (seconds: number) => minSeconds !== undefined && seconds < minSeconds;

  const options = CHECK_INTERVALS.filter((i) =>
    (maxSeconds === undefined || i.value <= maxSeconds) &&
    (!isLocked(i.value) || tierForInterval(i.value) !== null));

  return (
    <div className={`space-y-2 ${className}`}>
      {label && <Label>{label}</Label>}
      <Select
        value={value.toString()}
        onValueChange={(newValue) => {
          const seconds = parseInt(newValue);
          // Radix reports '' when the value it is given has no step in the list yet.
          if (Number.isNaN(seconds)) return;
          if (isLocked(seconds)) {
            // Do NOT apply it. Radix has already closed the menu, so the hint below
            // explains the gate and the field keeps its previous value.
            const tier = tierForInterval(seconds);
            setLocked({ seconds, tierName: tier?.name ?? 'a paid plan', tier: tier?.tier ?? null });
            return;
          }
          setLocked(null);
          onChange(seconds);
        }}
        disabled={disabled}
      >
        <SelectTrigger>
          <SelectValue placeholder="Select interval">
            {formatIntervalLabel(value)}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((interval) => {
            const lockedOption = isLocked(interval.value);
            const tier = lockedOption ? tierForInterval(interval.value) : null;
            return (
              <SelectItem key={interval.value} value={interval.value.toString()}>
                <span className="flex w-full items-center justify-between gap-3">
                  <span className={lockedOption ? 'text-muted-foreground' : undefined}>
                    {interval.label}
                  </span>
                  {lockedOption && tier && (
                    <span className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      <Lock className="size-3" />
                      {tier.name}
                    </span>
                  )}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      {locked && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs">
          <Lock className="size-3.5 shrink-0 text-primary" />
          <span className="text-foreground">
            {formatIntervalLabel(locked.seconds)} checks are on {locked.tierName} and up.
          </span>
          <Button
            asChild
            size="sm"
            variant="link"
            className="h-auto p-0 text-xs font-semibold cursor-pointer"
          >
            <Link to={billingPlansHref(locked.tier)}>See plans</Link>
          </Button>
        </div>
      )}
      {helperText && (
        <p className="text-xs text-muted-foreground">
          {helperText}
        </p>
      )}
    </div>
  );
};

export default CheckIntervalSelector;
