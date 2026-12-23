import { useAuth } from '@clerk/clerk-react';
import { Navigate, useLocation } from 'react-router-dom';
import { useEffect, useRef, type ReactNode } from 'react';
import ConnectIntro from './ConnectIntro';
import { authRedirect } from '@/lib/auth-redirect';
import { forgetDestination, isConsentPath, rememberDestination } from '@/lib/post-auth';

interface AuthGuardProps {
  children: ReactNode;
  fallbackPath?: string;
}

const AuthGuard = ({ children, fallbackPath = '/login' }: AuthGuardProps) => {
  const { isSignedIn, isLoaded } = useAuth();
  const location = useLocation();
  const { pathname, search } = location;

  // Keep a plan picked on the website, or the consent page of an AI tool, while
  // the visitor signs in. Once signed in, onboarding still passes it on
  // (`?next`); any other page means it arrived.
  // Signing out on the billing page is not picking a plan. Signing out on the
  // consent page is how someone changes account, and the tool still waits.
  const wasSignedIn = useRef(false);
  useEffect(() => {
    if (!isLoaded) return;
    if (isSignedIn) {
      wasSignedIn.current = true;
      if (pathname !== '/onboarding') forgetDestination();
    } else if (!wasSignedIn.current || isConsentPath(pathname)) {
      rememberDestination(isConsentPath(pathname) ? pathname : `${pathname}${search}`);
    }
  }, [isLoaded, isSignedIn, pathname, search]);

  // Show loading while Clerk is initializing
  if (!isLoaded) {
    return (
      <div className="flex items-center justify-center min-h-[200px]">
        <div className="font-mono text-white text-center">
          <div className="text-xl tracking-widest uppercase mb-2">Loading...</div>
          <div className="text-sm opacity-80">→ Checking authentication</div>
        </div>
      </div>
    );
  }

  // Someone an AI tool sent here often has no account, and would take a login
  // form for the wrong page.
  if (!isSignedIn && isConsentPath(pathname)) return <ConnectIntro />;

  // Sign-in or sign-up, see authRedirect. Both forms forward `state.from` (path
  // and query) back here after auth, so a chosen plan and period survive.
  const target = authRedirect({ isSignedIn, search: location.search, fallbackPath });
  if (target) {
    return <Navigate to={target} state={{ from: location }} replace />;
  }

  // Render children if authenticated
  return <>{children}</>;
};

export default AuthGuard; 