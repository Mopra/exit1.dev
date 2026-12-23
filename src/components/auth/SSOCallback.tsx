import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { AuthenticateWithRedirectCallback } from '@clerk/clerk-react';
import { Spinner } from '../ui';
import { safeRedirectPath } from '@/lib/safe-redirect';
import { CLERK_CAPTCHA_PROPS } from '@/lib/clerk-errors';
import { postAuthFrom, resolvePostAuthDestination } from '@/lib/post-auth';

const SSOCallback: React.FC = () => {
  const [searchParams] = useSearchParams();
  // LoginForm/SignUpForm already resolve the post-auth destination (always a
  // path like `/onboarding` or `/onboarding?next=/checks`) and stash it in
  // `__clerk_redirect_url`. Trust it, but validate to avoid open redirects:
  // only same-origin paths are accepted.
  const target = safeRedirectPath(
    searchParams.get('__clerk_redirect_url'),
    resolvePostAuthDestination(postAuthFrom({ state: null, search: '' })),
  );

  return (
    <div className={`min-h-svh bg-background text-foreground font-sans flex items-center justify-center`}>
      <div className="text-center">
        <Spinner size="lg" className="mb-4" />
        <div className="text-xl tracking-widest uppercase mb-2">Processing Authentication</div>
        <div className="text-sm opacity-80">→ Completing authentication process</div>
        {/* A cancelled or refused Google, GitHub or Discord sign-in comes back
            to our own forms. Without these two urls Clerk opens the sign-in page
            it hosts, away from the app. */}
        <AuthenticateWithRedirectCallback
          afterSignInUrl={target}
          afterSignUpUrl={target}
          signInUrl="/login?sso=failed"
          signUpUrl="/sign-up?sso=failed"
        />
        {/* A first-time visitor who pressed an OAuth button is turned into a
            sign-up on this page, so Clerk's bot protection needs its element
            here as well. It stays at zero height unless a challenge shows. */}
        <div {...CLERK_CAPTCHA_PROPS} className="mx-auto mt-4 w-full max-w-sm overflow-hidden rounded-md" />
      </div>
    </div>
  );
};

export default SSOCallback;
