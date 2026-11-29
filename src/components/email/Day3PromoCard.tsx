import { useUser } from '@clerk/clerk-react';
import { ArrowUpRight, Send, X } from 'lucide-react';
import { Alert, AlertDescription } from '../ui';
import { useLocalStorage } from '../../hooks/useLocalStorage';

const DAY3_URL = 'https://day3.app/?ref=exit1-settings';

/**
 * Quiet cross-promo for Day3 (exit1's alert emails are sent with it).
 * Dismissal is remembered per signed-in user in localStorage.
 */
export function Day3PromoCard() {
  const { user } = useUser();
  if (!user) return null;
  // Keyed so the stored dismissal is re-read if the signed-in user changes.
  return <Day3PromoCardInner key={user.id} userId={user.id} />;
}

function Day3PromoCardInner({ userId }: { userId: string }) {
  const [dismissed, setDismissed] = useLocalStorage<boolean>(`day3-promo-dismissed:${userId}`, false);

  if (dismissed) return null;

  return (
    <Alert className="relative mt-4 border-border/50 bg-card pr-10">
      <Send />
      <AlertDescription>
        <p>
          Like these emails? exit1's alerts are sent with Day3. You can send your own users
          product updates and transactional mail the same way, from $1 a month.
        </p>
        <a
          href={DAY3_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
        >
          Try Day3
          <ArrowUpRight className="size-3.5" />
        </a>
      </AlertDescription>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss"
        className="absolute right-2 top-2 rounded-sm p-1 text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
      >
        <X className="size-4" />
      </button>
    </Alert>
  );
}
