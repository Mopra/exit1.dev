import { useAuth } from '@clerk/clerk-react';
import { Navigate, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

interface AuthGuardProps {
  children: ReactNode;
  fallbackPath?: string;
}

const AuthGuard = ({ children, fallbackPath = '/login' }: AuthGuardProps) => {
  const { isSignedIn, isLoaded } = useAuth();
  const location = useLocation();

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

  // Redirect to login if not signed in. A `plan=` link comes from a pricing
  // CTA on the website, so that visitor most likely has no account yet: send
  // them to sign-up instead. Both forms forward `state.from` (path and query)
  // back here after auth, so the chosen plan and period survive either way.
  if (!isSignedIn) {
    const wantsPlan = new URLSearchParams(location.search).has('plan');
    const target = wantsPlan && fallbackPath === '/login' ? '/sign-up' : fallbackPath;
    return <Navigate to={target} state={{ from: location }} replace />;
  }

  // Render children if authenticated
  return <>{children}</>;
};

export default AuthGuard; 