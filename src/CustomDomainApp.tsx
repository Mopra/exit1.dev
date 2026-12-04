import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { Globe } from 'lucide-react';
import { apiClient } from './api/client';
import { Spinner, Toaster, TooltipProvider } from './components/ui';
import { ErrorBoundary } from './components/ErrorBoundary';
import { devCustomHostPageId } from './lib/app-hosts';
import { lazyWithRetry as lazy } from './utils/lazyWithRetry';

const PublicStatus = lazy(() => import('./pages/PublicStatus'));

const APP_ORIGIN = 'https://app.exit1.dev';

// Backoff between lookup retries. The last value repeats until it works.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

type Resolution =
  | { state: 'loading' }
  | { state: 'retrying' }
  | { state: 'missing' }
  | { state: 'disabled'; statusPageId: string }
  | { state: 'ready'; statusPageId: string };

/**
 * Entry for a customer's custom status page domain (status.acme.com), served
 * through the status-domain-proxy Worker. Rendered by main.tsx instead of the
 * app, so Clerk, Clarity and the app shell never load here. Resolves the
 * hostname to its public status page and renders PublicStatus with an
 * anonymous viewer.
 */
export default function CustomDomainApp({ host }: { host: string }) {
  const [resolution, setResolution] = useState<Resolution>({ state: 'loading' });

  // A custom domain only ever shows its status page, at `/`.
  useEffect(() => {
    if (window.location.pathname !== '/') {
      // Dev keeps the query so ?customHost= survives the rewrite.
      const search = import.meta.env.DEV ? window.location.search : '';
      window.history.replaceState(null, '', '/' + search);
    }
  }, []);

  useEffect(() => {
    const devPageId = devCustomHostPageId();
    if (devPageId) {
      setResolution({ state: 'ready', statusPageId: devPageId });
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    // The server resolves the hostname and hands back only the page id.
    // Visitors cannot query status_pages themselves (see firestore.rules).
    // "No page for this host" is an answer. A failed call (rate limit, cold
    // start, network) is not: it is retried, and never shown as "missing".
    const resolve = async () => {
      let failure: unknown = null;
      try {
        const result = await apiClient.resolveStatusPageHost(host);
        if (cancelled) return;
        if (result.success) {
          const statusPageId = result.data?.statusPageId;
          if (!statusPageId) {
            setResolution({ state: 'missing' });
          } else {
            setResolution(result.data?.disabled
              ? { state: 'disabled', statusPageId }
              : { state: 'ready', statusPageId });
          }
          return;
        }
        failure = result.error;
      } catch (error) {
        failure = error;
      }
      if (cancelled) return;
      console.error('[CustomDomainApp] Failed to resolve status page for host', host, failure);
      attempt += 1;
      // Keep the spinner for the first quick retries, then say what is going on.
      if (attempt >= 2) setResolution({ state: 'retrying' });
      const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
      timer = setTimeout(resolve, delay);
    };
    void resolve();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [host]);

  return (
    <TooltipProvider>
      <BrowserRouter>
        <ErrorBoundary>
          {resolution.state === 'loading' && <CenteredSpinner />}
          {resolution.state === 'retrying' && (
            <Notice title="Could not load this status page. Retrying." />
          )}
          {resolution.state === 'missing' && (
            <Notice title="No status page is configured for this address" />
          )}
          {resolution.state === 'disabled' && (
            <Notice
              title="This status page is not available on this address"
              link={{ href: `${APP_ORIGIN}/status/${resolution.statusPageId}`, label: 'Open the status page' }}
            />
          )}
          {resolution.state === 'ready' && (
            <CustomDomainSuspense>
              <PublicStatus statusPageId={resolution.statusPageId} />
            </CustomDomainSuspense>
          )}
        </ErrorBoundary>
      </BrowserRouter>
      <Toaster />
    </TooltipProvider>
  );
}

function CustomDomainSuspense({ children }: { children: ReactNode }) {
  return <Suspense fallback={<CenteredSpinner />}>{children}</Suspense>;
}

function CenteredSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <Spinner size="lg" className="text-muted-foreground" />
    </div>
  );
}

function Notice({ title, link }: { title: string; link?: { href: string; label: string } }) {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <main className="flex flex-1 items-center justify-center px-4">
        <div className="w-full max-w-md rounded-xl border bg-card p-8 text-center">
          <Globe className="mx-auto mb-4 size-8 text-muted-foreground" aria-hidden />
          <h1 className="text-lg font-semibold">{title}</h1>
          {link && (
            <a
              href={link.href}
              className="mt-4 inline-block text-sm text-primary underline-offset-4 hover:underline"
            >
              {link.label}
            </a>
          )}
        </div>
      </main>
      <footer className="pb-6 text-center text-xs text-muted-foreground">
        <a href="https://exit1.dev" target="_blank" rel="noopener noreferrer" className="hover:text-foreground">
          exit1.dev
        </a>
      </footer>
    </div>
  );
}
