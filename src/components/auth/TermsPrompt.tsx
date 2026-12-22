import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Button } from "@/components/ui/Button"

const linkClass = 'underline underline-offset-2 hover:text-foreground';

/** Both open in a new tab, so the typed fields and the plan target survive. */
export function TermsLinks() {
  return (
    <>
      <Link to="/terms" target="_blank" rel="noopener noreferrer" className={linkClass}>
        Terms of Service
      </Link>
      {' '}and{' '}
      <Link to="/privacy" target="_blank" rel="noopener noreferrer" className={linkClass}>
        Privacy Policy
      </Link>
    </>
  );
}

const DOUBLE_CLICK_MS = 500;

/**
 * Stands in for a sign-up button that was pressed before the terms box was
 * ticked. Agreeing has to be a press of its own: focus lands on the text, not on
 * the agree button, so a held Enter key cannot agree, and the agree button
 * ignores the second half of a double click on the first button.
 */
export function TermsPrompt({
  methodLabel,
  onAgree,
  onCancel,
}: {
  methodLabel: string;
  onAgree: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const shownAt = useRef(0);

  useEffect(() => {
    shownAt.current = performance.now();
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, []);

  const handleAgree = () => {
    if (performance.now() - shownAt.current < DOUBLE_CLICK_MS) return;
    onAgree();
  };

  return (
    <div
      ref={ref}
      role="group"
      aria-labelledby="terms-prompt-text"
      tabIndex={-1}
      className="flex flex-col gap-3 rounded-md border bg-muted/40 p-3 scroll-my-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <p id="terms-prompt-text" className="text-sm leading-relaxed">
        To create your account, please agree to our <TermsLinks />.
      </p>
      <div className="flex flex-col gap-2">
        <Button type="button" className="w-full" onClick={handleAgree}>
          Agree and continue with {methodLabel}
        </Button>
        <Button type="button" variant="ghost" className="w-full" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
