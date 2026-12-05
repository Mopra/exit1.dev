import React, { useState, useCallback, useRef } from 'react';
import { useSignUp } from '@clerk/clerk-react';
import { useNavigate, Link, useLocation } from 'react-router-dom';
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/Button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/Card"
import { Input } from "@/components/ui/Input"
import { Label } from "@/components/ui/Label"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from '../ui';
import { db } from '../../firebase';
import { doc, getDoc } from 'firebase/firestore';
import { resolvePostAuthDestination, fromLocationState } from '@/hooks/useOnboardingStatus';
import {
  signUpMethodFromStrategy,
  trackSignUpError,
  trackSignUpSubmit,
  trackSignUpVerifyShown,
} from '@/lib/analytics';
import { CAPTCHA_ERROR_MESSAGE, CLERK_CAPTCHA_PROPS, clerkErrorCode, isCaptchaError } from '@/lib/clerk-errors';

type Phase = 'initial' | 'verifying';

// Bumped whenever Terms or Privacy are materially revised — represents the
// "Last updated" date of the most recently changed of the two. Stored on
// each Clerk user via unsafeMetadata at sign-up so we have a per-user
// audit trail of which version they accepted.
const LEGAL_VERSION = '2026-05-02';

export function SignUpForm({
  className,
  ...props
}: React.ComponentProps<"div">) {
  const navigate = useNavigate();
  const location = useLocation();
  const { isLoaded, signUp, setActive } = useSignUp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [phase, setPhase] = useState<Phase>('initial');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [oauthLoading, setOauthLoading] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [passwordError, setPasswordError] = useState<string | undefined>(undefined);
  const [agreed, setAgreed] = useState(false);
  const [agreedError, setAgreedError] = useState<string | undefined>(undefined);
  const agreementRowRef = useRef<HTMLDivElement>(null);

  const validateAgreement = (): boolean => {
    if (!agreed) {
      setAgreedError('Please agree to the Terms and Privacy Policy to continue.');
      // OAuth buttons live above the checkbox now — bring it into view so the
      // user can see what's blocking them rather than just a silent no-op.
      agreementRowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return false;
    }
    setAgreedError(undefined);
    return true;
  };

  const validateEmail = (value: string): string | undefined => {
    if (!value) return 'Email is required';
    if (!/^[\w-.]+@([\w-]+\.)+[\w-]{2,}$/.test(value)) return 'Invalid email format';
    return undefined;
  };
  
  const validatePassword = (value: string): string | undefined => {
    if (!value) return 'Password is required';
    return undefined;
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    trackSignUpSubmit('email');

    if (!validateAgreement()) {
      trackSignUpError('email', 'client_terms_not_accepted', 'validate');
      return;
    }

    const emailErr = validateEmail(email);
    const passwordErr = validatePassword(password);
    setEmailError(emailErr);
    setPasswordError(passwordErr);

    if (emailErr || passwordErr) {
      trackSignUpError('email', emailErr ? 'client_invalid_email' : 'client_missing_password', 'validate');
      return;
    }

    setLoading(true);

    try {
      // Check migration table to see if user already exists in dev instance
      const normalizedEmail = email.toLowerCase().trim();
      
      try {
        const migrationDocRef = doc(db, 'userMigrations', normalizedEmail);
        const migrationDoc = await getDoc(migrationDocRef);
        
        if (migrationDoc.exists()) {
          const migrationData = migrationDoc.data();
          if (migrationData.instance === 'dev' && !migrationData.migrated) {
            // User exists in dev instance - block sign-up
            setError('An account with this email already exists. Please sign in instead.');
            trackSignUpError('email', 'client_dev_instance_account', 'create');
            return;
          }
          // If migrated, allow sign-up (though this shouldn't happen normally)
        }
      } catch (firestoreError) {
        // If Firestore check fails, log but continue with sign-up
        // This allows new users to sign up even if migration table is unavailable
        console.warn('[SignUpForm] Migration table check failed:', firestoreError);
      }
      
      const result = await signUp!.create({
        emailAddress: email,
        password,
        unsafeMetadata: {
          legalAcceptedAt: Date.now(),
          legalVersion: LEGAL_VERSION,
        },
      });

      if (result.status === 'complete') {
        await setActive!({ session: result.createdSessionId });
        navigate(resolvePostAuthDestination(fromLocationState(location.state)), { replace: true });
      } else if (result.status === 'missing_requirements') {
        await signUp!.prepareEmailAddressVerification({ strategy: 'email_code' });
        setPhase('verifying');
        trackSignUpVerifyShown();
      } else {
        setError('Sign up incomplete.');
        trackSignUpError('email', 'client_incomplete', 'create');
      }
    } catch (err: unknown) {
      const error = err as { errors?: Array<{ message: string; code?: string }>; message?: string; status?: number };
      console.error('[SignUpForm] Sign-up error:', error);
      console.error('[SignUpForm] Error details:', {
        message: error?.message,
        errors: error?.errors,
        status: error?.status,
        code: error?.errors?.[0]?.code,
      });

      // Provide more specific error messages
      const errorMessage = error?.errors?.[0]?.message;
      const errorCode = clerkErrorCode(err);
      trackSignUpError('email', errorCode, 'create');

      if (isCaptchaError(err)) {
        setError(CAPTCHA_ERROR_MESSAGE);
      } else if (errorCode === 'form_identifier_exists' || errorMessage?.toLowerCase().includes('already exists')) {
        setError('An account with this email already exists. Please sign in instead.');
      } else if (errorCode === 'form_password_pwned') {
        setError('This password has been found in a data breach. Please choose a different password.');
      } else if (errorCode === 'form_password_length_too_short') {
        setError('Password is too short. Please choose a longer password.');
      } else if (errorMessage) {
        setError(errorMessage);
      } else {
        setError('An error occurred during sign up. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const result = await signUp!.attemptEmailAddressVerification({ code });
      if (result.status === 'complete') {
        await setActive!({ session: result.createdSessionId });
        navigate(resolvePostAuthDestination(fromLocationState(location.state)), { replace: true });
      } else {
        setError('Verification failed. Please try again.');
        trackSignUpError('email', 'client_incomplete', 'verify');
      }
    } catch (err: unknown) {
      const error = err as { errors?: Array<{ message: string }> };
      trackSignUpError('email', clerkErrorCode(err), 'verify');
      setError(error.errors?.[0]?.message || 'An error occurred during verification.');
    } finally {
      setLoading(false);
    }
  };

  // Protected OAuth handlers with rate limiting protection
  const handleOAuthSignUp = useCallback(async (strategy: 'oauth_google' | 'oauth_github' | 'oauth_discord') => {
    if (oauthLoading || loading) {
      return;
    }

    const method = signUpMethodFromStrategy(strategy);
    trackSignUpSubmit(method);

    if (!validateAgreement()) {
      trackSignUpError(method, 'client_terms_not_accepted', 'validate');
      return;
    }

    setOauthLoading(strategy);
    setError(null);

    try {
      const from = resolvePostAuthDestination(fromLocationState(location.state));

      const redirectUrl = new URL(`${window.location.origin}/sso-callback`);
      redirectUrl.searchParams.set('__clerk_strategy', strategy);
      redirectUrl.searchParams.set('__clerk_redirect_url', from);

      await signUp!.authenticateWithRedirect({
        strategy,
        redirectUrl: redirectUrl.toString(),
        redirectUrlComplete: from,
        unsafeMetadata: {
          legalAcceptedAt: Date.now(),
          legalVersion: LEGAL_VERSION,
        },
      });
    } catch (err: unknown) {
      const e = err as { errors?: Array<{ message: string }>; status?: number; message?: string };
      console.error(`[SignUpForm] ${strategy} error:`, err);
      trackSignUpError(method, clerkErrorCode(err) ?? (e.status === 429 ? 'client_rate_limited' : undefined), 'oauth');

      if (isCaptchaError(err)) {
        setError(CAPTCHA_ERROR_MESSAGE);
      } else if (e.status === 429 || e.message?.includes('rate') || e.message?.includes('Rate')) {
        setError('Too many sign-up attempts. Please wait a moment and try again.');
      } else {
        setError(e.errors?.[0]?.message || `Failed to sign up with ${strategy.replace('oauth_', '')}. Please try again.`);
      }

      setOauthLoading(null);
    }
  }, [signUp, location.state, oauthLoading, loading, agreed]);

  const isButtonDisabled = loading || !!oauthLoading;

  if (!isLoaded) {
    return (
      <div className="min-h-svh bg-background text-foreground font-sans flex items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className={cn("flex flex-col gap-2 sm:gap-6", className)} {...props}>
      <Card className="mx-0 sm:mx-0">
        <CardHeader className="text-center pb-2 sm:pb-6 px-3 sm:px-6 pt-4 sm:pt-6">
          <CardTitle className="text-lg sm:text-xl">Create an account</CardTitle>
          <CardDescription className="text-sm">
            {phase === 'initial' 
              ? 'Sign up with your Google, GitHub, or Discord account'
              : 'Enter the verification code sent to your email'
            }
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0 px-3 sm:px-6 pb-3 sm:pb-6">
          {phase === 'initial' ? (
            <form onSubmit={handleSignUp} noValidate>
              <div className="grid gap-3 sm:gap-6">
                <div className="flex flex-col gap-3 sm:gap-4">
                  <Button
                    variant="outline"
                    className="w-full"
                    type="button"
                    onClick={() => handleOAuthSignUp('oauth_google')}
                    disabled={isButtonDisabled}
                  >
                    {oauthLoading === 'oauth_google' ? (
                      <div className="flex items-center justify-center w-full">
                        <Spinner size="sm" className="mr-2" />
                        <span>Signing Up...</span>
                      </div>
                    ) : (
                      'Sign up with Google'
                    )}
                  </Button>
                  
                  <Button 
                    variant="outline" 
                    className="w-full" 
                    type="button"
                    onClick={() => handleOAuthSignUp('oauth_github')}
                    disabled={isButtonDisabled}
                  >
                    {oauthLoading === 'oauth_github' ? (
                      <div className="flex items-center justify-center w-full">
                        <Spinner size="sm" className="mr-2" />
                        <span>Signing Up...</span>
                      </div>
                    ) : (
                      'Sign up with GitHub'
                    )}
                  </Button>

                  <Button 
                    variant="outline" 
                    className="w-full" 
                    type="button"
                    onClick={() => handleOAuthSignUp('oauth_discord')}
                    disabled={isButtonDisabled}
                  >
                    {oauthLoading === 'oauth_discord' ? (
                      <div className="flex items-center justify-center w-full">
                        <Spinner size="sm" className="mr-2" />
                        <span>Signing Up...</span>
                      </div>
                    ) : (
                      'Sign up with Discord'
                    )}
                  </Button>
                </div>
                
                <div className="relative text-center text-sm after:absolute after:inset-0 after:top-1/2 after:z-0 after:flex after:items-center after:border-t after:border-border">
                  <span className="relative z-10 bg-card px-2 text-muted-foreground">
                    Or continue with
                  </span>
                </div>
                
                <div className="grid gap-3 sm:gap-6">
                  <div className="grid gap-2 sm:gap-3">
                    <Label htmlFor="email">Email</Label>
                    <Input
                      id="email"
                      type="email"
                      placeholder="m@example.com"
                      required
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (emailError) {
                          setEmailError(validateEmail(e.target.value));
                        }
                      }}
                      onBlur={() => {
                        if (!email) {
                          setEmailError(undefined);
                          return;
                        }
                        setEmailError(validateEmail(email));
                      }}
                      className={emailError ? 'border-destructive' : ''}
                    />
                    {emailError && (
                      <p className="text-destructive text-sm">{emailError}</p>
                    )}
                  </div>
                  <div className="grid gap-2 sm:gap-3">
                    <Label htmlFor="password">Password</Label>
                    <Input 
                      id="password" 
                      type="password" 
                      placeholder="Create a password"
                      required 
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (passwordError) {
                          setPasswordError(validatePassword(e.target.value));
                        }
                      }}
                      onBlur={() => {
                        if (!password) {
                          setPasswordError(undefined);
                          return;
                        }
                        setPasswordError(validatePassword(password));
                      }}
                      className={passwordError ? 'border-destructive' : ''}
                    />
                    {passwordError && (
                      <p className="text-destructive text-sm">{passwordError}</p>
                    )}
                  </div>
                  
                  <div ref={agreementRowRef} className="flex flex-col gap-1.5">
                    <div className="flex items-start gap-2.5">
                      <Checkbox
                        id="legal-agreement"
                        checked={agreed}
                        onCheckedChange={(checked) => {
                          const next = checked === true;
                          setAgreed(next);
                          if (next && agreedError) setAgreedError(undefined);
                        }}
                        aria-invalid={agreedError ? true : undefined}
                        className="mt-0.5"
                      />
                      <label
                        htmlFor="legal-agreement"
                        className="text-xs text-muted-foreground leading-relaxed cursor-pointer select-none"
                      >
                        I agree to the{' '}
                        <Link
                          to="/terms"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline underline-offset-2 hover:text-foreground"
                        >
                          Terms of Service
                        </Link>
                        {' '}and{' '}
                        <Link
                          to="/privacy"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline underline-offset-2 hover:text-foreground"
                        >
                          Privacy Policy
                        </Link>
                        .
                      </label>
                    </div>
                    {agreedError && (
                      <p className="text-destructive text-xs">{agreedError}</p>
                    )}
                  </div>

                  {error && <p role="alert" className="text-destructive text-sm">{error}</p>}

                  {/* No gap in this wrapper: Clerk keeps the captcha element at
                      zero height until a challenge has to be shown, for the
                      email path and the OAuth buttons alike. */}
                  <div className="flex flex-col">
                    <div {...CLERK_CAPTCHA_PROPS} className="w-full overflow-hidden rounded-md" />
                    <Button type="submit" className="w-full" disabled={isButtonDisabled}>
                      {loading ? (
                        <div className="flex items-center justify-center w-full">
                          <Spinner size="sm" className="mr-2" />
                          <span>Signing Up...</span>
                        </div>
                      ) : (
                        'Sign Up'
                      )}
                    </Button>
                  </div>
                </div>
                
                <div className="text-center text-sm">
                  Already have an account?{" "}
                  <Link to="/login" state={location.state} className="underline underline-offset-4">
                    Sign In
                  </Link>
                </div>
              </div>
            </form>
          ) : (
            <form onSubmit={handleVerify} noValidate>
              <div className="grid gap-3 sm:gap-6">
                <div className="grid gap-2 sm:gap-3">
                  <Label htmlFor="code">Verification Code</Label>
                  <Input
                    id="code"
                    type="text"
                    placeholder="Enter the code sent to your email"
                    required
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </div>
                
                {error && <p className="text-destructive text-sm">{error}</p>}
                
                <Button type="submit" className="w-full" disabled={loading}>
                  {loading ? (
                    <div className="flex items-center justify-center w-full">
                      <Spinner size="sm" className="mr-2" />
                      <span>Verifying...</span>
                    </div>
                  ) : (
                    'Verify'
                  )}
                </Button>
                
                <div className="text-center text-sm">
                  Already have an account?{" "}
                  <Link to="/login" state={location.state} className="underline underline-offset-4">
                    Sign In
                  </Link>
                </div>
              </div>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
