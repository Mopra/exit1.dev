import React from 'react';
import { Lock } from 'lucide-react';
import { ToggleGroup, ToggleGroupItem } from './toggle-group';

export type TimeRange = '1h' | '24h' | '7d' | '30d' | '60d' | '90d' | '1y' | 'all';

interface TimeRangeSelectorProps {
  value: TimeRange | string;
  onChange: (range: TimeRange | string) => void;
  className?: string;
  variant?: 'compact' | 'full';
  options?: (TimeRange | string)[];
  disabled?: boolean;
  /**
   * Options past the plan, keyed to the tier name that unlocks them. They render
   * muted with a lock and stay clickable, so the parent's onChange can show its
   * upgrade prompt instead of applying the range.
   */
  lockedOptions?: Record<string, string>;
}

const TimeRangeSelector: React.FC<TimeRangeSelectorProps> = ({
  value,
  onChange,
  className = '',
  variant = 'full',
  options,
  disabled = false,
  lockedOptions,
}) => {
  const defaultOptions: TimeRange[] = ['24h', '7d', '30d', '90d', '1y', 'all'];
  const displayOptions = options || (variant === 'compact' ? ['24h', '7d'] : defaultOptions);

  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(newValue) => {
        if (disabled) return;
        if (newValue) {
          onChange(newValue as TimeRange);
        }
      }}
      variant="outline"
      size="default"
      className={`${className} ${disabled ? 'opacity-50 pointer-events-none' : ''}`}
    >
      {displayOptions.map((option) => {
        const lockedTier = lockedOptions?.[option];
        return (
          <ToggleGroupItem
            key={option}
            value={option}
            className={`px-3 py-1 text-xs font-medium ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'} ${lockedTier ? 'gap-1 text-muted-foreground' : ''}`}
            aria-label={lockedTier ? `Time range ${option}, requires ${lockedTier}` : `Time range ${option}`}
            title={lockedTier ? `${option} of history is on ${lockedTier} and up` : undefined}
            aria-disabled={disabled}
            disabled={disabled}
          >
            {lockedTier && <Lock className="size-3" />}
            {option}
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
};

export default TimeRangeSelector; 