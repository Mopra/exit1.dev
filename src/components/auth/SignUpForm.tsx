import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useSignUp } from '@clerk/clerk-react';
import { useNavigate, Link, useLocation } from 'react-router-dom';
import { cn } from "@/lib/utils"
import { emailFormatError } from '@/lib/email-format';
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
import { EmailCodeStep } from './EmailCodeStep';
import { TermsLinks, TermsPrompt } from './TermsPrompt';
import { db } from '../../firebase';
import { doc, getDoc } from 'firebase/firestore';
import { isConsentPath, postAuthFrom, resolvePostAuthDestination } from '@/lib/post-auth';
import {
  signUpMethodFromStrategy,
  trackSignUpError,
  trackSignUpProviderReturn,
  trackSignUpSubmit,
  trackSignUpTermsAgreed,
  trackSignUpTimeLimit,
  trackSignUpVerifyShown,
} from '@/lib/analytics';
import { awaitsEmailCode } from '@/lib/email-code';
import { LOOKUP_LIMIT_MS, createSignUpAttempts, withLimit } from '@/lib/sign-up-attempts';
import { usePageRestored } from '@/hooks/usePageRestored';
import { CAPTCHA_ERROR_MESSAGE, CLERK_CAPTCHA_PROPS, clerkErrorCode, isCaptchaError, isCaptchaShown } from '@/lib/clerk-errors';

type Phase = 'initial' | 'verifying';

const OAUTH_OPTIONS = [
  { strategy: 'oauth_google', label: 'Google' },
  { strategy: 'oauth_github', label: 'GitHub' },
  { strategy: 'oauth_discord', label: 'Discord' },
] as const;

type OAuthStrategy = (typeof OAUTH_OPTIONS)[number]['strategy'];
type SignUpButton = OAuthStrategy | 'email';

// Bumped whenever Terms or Privacy are materially revised — represents the
// "Last updated" date of the most recently changed of the two. Stored on
// each Clerk user via unsafeMetadata at sign-up so we have a per-user
// audit trail of which version they accepted.
const LEGAL_VERSION = '2026-05-02';

/** Loaded anew by the back button, for browsers that do not restore the page. */
const loadedByBackButton = () =>
  (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'back_forward';

// The form can mount more than once in a page load. One return counts once.
let providerReturnCounted = false;

export function SignUpForm({
  className,
  ...props
}: React.ComponentProps<"div">) {
  const navigate = useNavigate();
  const location = useLocation();
  const from = postAuthFrom(location);
  const destination = resolvePostAuthDestination(from);
  const connecting = isConsentPath(from);
  const { isLoaded, signUp, setActive } = useSignUp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [changingEmail, setChangingEmail] = useState(false);
  const [phase, setPhase] = useState<Phase>('initial');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [oauthLoading, setOauthLoading] = useState<OAuthStrategy | null>(null);
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [passwordError, setPasswordError] = useState<string | undefined>(undefined);
  const [agreed, setAgreed] = useState(false);
  // The button that was pressed without the tick. The terms prompt takes its place.
  const [termsPromptFor, setTermsPromptFor] = useState<SignUpButton | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const resumedRef = useRef(false);
  const [attempts] = useState(() => createSignUpAttempts());

  // A late answer must not send a code for a form that is no longer there.
  useEffect(() => () => void attempts.drop(), [attempts]);

  // The back button from Google, GitHub or Discord.
  usePageRestored(() => {
    if (!oauthLoading) return;
    trackSignUpProviderReturn(signUpMethodFromStrategy(oauthLoading));
    setOauthLoading(null);
  });

  // What a reload or the way back from Google left behind. A phone often drops
  // this page while the person reads the mail, and the code is still good then.
  useEffect(() => {
    if (!isLoaded || resumedRef.current) return;
    resumedRef.current = true;
    const provider = signUp.verifications.externalAccount;
    const providerFailed = new URLSearchParams(location.search).get('sso') === 'failed';
    if (!providerReturnCounted && (providerFailed || (provider.status === 'unverified' && loadedByBackButton()))) {
      providerReturnCounted = true;
      trackSignUpProviderReturn(signUpMethodFromStrategy(provider.strategy ?? ''));
    }
    if (awaitsEmailCode(signUp)) {
      setEmail(signUp.emailAddress ?? '');
      setPhase('verifying');
    } else if (providerFailed) {
      setError(
        provider.error?.longMessage ||
          'That sign-up was not finished. Try again, or use your email address.',
      );
    }
  }, [isLoaded, signUp, location.search]);
  const cancelledRef = useRef<SignUpButton | null>(null);

  // After a cancel the pressed button is back, and so is the keyboard focus.
  useEffect(() => {
    if (termsPromptFor || !cancelledRef.current) return;
    formRef.current?.querySelector<HTMLElement>(`[data-sign-up="${cancelledRef.current}"]`)?.focus();
    cancelledRef.current = null;
  }, [termsPromptFor]);

  const cancelTermsPrompt = () => {
    cancelledRef.current = termsPromptFor;
    setTermsPromptFor(null);
  };

  const handleFormKeyDown = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if (!termsPromptFor) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelTermsPrompt();
    } else if (e.key === 'Enter' && termsPromptFor === 'email' && e.target instanceof HTMLInputElement) {
      // The submit button is away while the prompt is open. Enter in a field is
      // not consent, so it only leads back to the prompt.
      e.preventDefault();
      formRef.current?.querySelector<HTMLElement>('[role="group"]')?.focus();
    }
  };

  const validatePassword = (value: string): string | undefined => {
    if (!value) return 'Password is required';
    return undefined;
  };

  // Changed details after the time limit: the sign-up that is still out was for
  // the old ones.
  const dropLateSignUp = () => {
    if (!loading && attempts.drop()) setError(null);
  };

  const signUpWithEmail = async (termsAccepted: boolean) => {
    if (loading || oauthLoading) return;
    setError(null);
    trackSignUpSubmit('email');

    if (!termsAccepted) {
      trackSignUpError('email', 'client_terms_not_accepted', 'validate');
    }

    const emailErr = emailFormatError(email);
    const passwordErr = validatePassword(password);
    setEmailError(emailErr);
    setPasswordError(passwordErr);

    if (emailErr || passwordErr) {
      setTermsPromptFor(null);
      if (termsAccepted) {
        trackSignUpError('email', emailErr ? 'client_invalid_email' : 'client_missing_password', 'validate');
      }
      return;
    }

    if (!termsAccepted) {
      setTermsPromptFor('email');
      return;
    }

    setTermsPromptFor(null);
    setLoading(true);
    const outcome = await attempts.press(createAccount);
    setLoading(false);
    if (outcome === 'late') {
      const captchaShown = isCaptchaShown();
      trackSignUpTimeLimit(captchaShown);
      setError(
        captchaShown
          ? 'Finish the check below. Your sign-up then goes on by itself.'
          : 'This is taking longer than usual. Wait a little, or press Sign Up again. If nothing happens, reload the page.',
      );
    }
  };

  // May end long after the form stopped waiting for it. True once an account exists.
  const createAccount = async (isDropped: () => boolean): Promise<boolean> => {
    let accountExists = false;
    try {
      // Check migration table to see if user already exists in dev instance
      const normalizedEmail = email.toLowerCase().trim();
      
      try {
        const migrationDocRef = doc(db, 'userMigrations', normalizedEmail);
        const migrationDoc = await withLimit(getDoc(migrationDocRef), LOOKUP_LIMIT_MS);
        
        if (migrationDoc.exists()) {
          const migrationData = migrationDoc.data();
          if (migrationData.instance === 'dev' && !migrationData.migrated) {
            if (isDropped()) return false;
            // User exists in dev instance - block sign-up
            setError('An account with this email already exists. Please sign in instead.');
            trackSignUpError('email', 'client_dev_instance_account', 'create');
            return false;
          }
          // If migrated, allow sign-up (though this shouldn't happen normally)
        }
      } catch (firestoreError) {
        // If Firestore check fails, log but continue with sign-up
        // This allows new users to sign up even if migration table is unavailable
        console.warn('[SignUpForm] Migration table check failed:', firestoreError);
      }
      
      if (isDropped()) return false;
      const address = email.trim();
      const result = await signUp!.create({
        emailAddress: address,
        password,
        unsafeMetadata: {
          legalAcceptedAt: Date.now(),
          legalVersion: LEGAL_VERSION,
        },
      });

      if (result.status === 'complete') {
        accountExists = true;
        await setActive!({ session: result.createdSessionId });
        navigate(destination, { replace: true });
        return true;
      }
      if (isDropped()) return false;
      if (result.status === 'missing_requirements') {
        await signUp!.prepareEmailAddressVerification({ strategy: 'email_code' });
        if (isDropped()) return false;
        setError(null);
        setEmail(address);
        setTermsPromptFor(null);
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
      if (isDropped()) return accountExists;

      if (isCaptchaError(err)) {
        setError(CAPTCHA_ERROR_MESSAGE);
      } else if (errorCode === 'form_identifier_exists' || errorMessage?.toLowerCase().includes('already exists')) {
        setError('An account with this email already exists. Please sign in instead. You may have signed up with Google, GitHub or Discord.');
      } else if (errorCode === 'form_password_pwned') {
        setError('This password has been found in a data breach. Please choose a different password.');
      } else if (errorCode === 'form_password_length_too_short') {
        setError('Password is too short. Please choose a longer password.');
      } else if (errorMessage) {
        setError(errorMessage);
      } else {
        setError('An error occurred during sign up. Please try again.');
      }
    }
    return accountExists;
  };

  const finishSignUp = async (sessionId: string | null) => {
    await setActive!({ session: sessionId });
    navigate(destination, { replace: true });
  };

  const handleSignUp = (e: React.FormEvent) => {
    e.preventDefault();
    void signUpWithEmail(agreed);
  };

  // Protected OAuth handlers with rate limiting protection
  const handleOAuthSignUp = useCallback(async (strategy: OAuthStrategy, termsAccepted: boolean) => {
    if (oauthLoading || loading) {
      return;
    }

    const method = signUpMethodFromStrategy(strategy);
    trackSignUpSubmit(method);

    if (!termsAccepted) {
      trackSignUpError(method, 'client_terms_not_accepted', 'validate');
      setError(null);
      setTermsPromptFor(strategy);
      return;
    }

    setTermsPromptFor(null);
    attempts.drop();
    setOauthLoading(strategy);
    setError(null);

    try {
      const from = destination;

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
  }, [signUp, destination, oauthLoading, loading, attempts]);

  // Ticks the box and goes on with the method that was pressed, in the same
  // click, so the browser still sees the redirect as the person's own action.
  const agreeAndContinue = (button: SignUpButton) => {
    trackSignUpTermsAgreed(button === 'email' ? 'email' : signUpMethodFromStrategy(button));
    setAgreed(true);
    if (button === 'email') {
      void signUpWithEmail(true);
    } else {
      void handleOAuthSignUp(button, true);
    }
  };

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
          <CardTitle className="text-lg sm:text-xl">
            {phase !== 'initial'
              ? 'Check your email'
              : connecting
                ? 'Create a free account to connect your AI tool'
                : 'Create an account'}
          </CardTitle>
          <CardDescription className="text-sm wrap-anywhere">
            {phase === 'initial'
              ? 'Sign up with your Google, GitHub, or Discord account'
              : `We sent a code to ${email.trim()}`}
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0 px-3 sm:px-6 pb-3 sm:pb-6">
          {phase === 'initial' ? (
            <form ref={formRef} onSubmit={handleSignUp} onKeyDown={handleFormKeyDown} noValidate>
              <div className="grid gap-3 sm:gap-6">
                <div className="flex flex-col gap-3 sm:gap-4">
                  {OAUTH_OPTIONS.map(({ strategy, label }) =>
                    termsPromptFor === strategy ? (
                      <TermsPrompt
                        key={strategy}
                        methodLabel={label}
                        onAgree={() => agreeAndContinue(strategy)}
                        onCancel={cancelTermsPrompt}
                      />
                    ) : (
                      <Button
                        key={strategy}
                        variant="outline"
                        className="w-full"
                        type="button"
                        data-sign-up={strategy}
                        onClick={() => handleOAuthSignUp(strategy, agreed)}
                        disabled={isButtonDisabled}
                      >
                        {oauthLoading === strategy ? (
                          <div className="flex items-center justify-center w-full">
                            <Spinner size="sm" className="mr-2" />
                            <span>Signing Up...</span>
                          </div>
                        ) : (
                          `Sign up with ${label}`
                        )}
                      </Button>
                    )
                  )}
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
                      autoFocus={changingEmail}
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        dropLateSignUp();
                        if (emailError) {
                          setEmailError(emailFormatError(e.target.value));
                        }
                      }}
                      onBlur={() => {
                        if (!email) {
                          setEmailError(undefined);
                          return;
                        }
                        setEmailError(emailFormatError(email));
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
                        dropLateSignUp();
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
                  
                  <div className="flex items-start gap-2.5">
                    <Checkbox
                      id="legal-agreement"
                      checked={agreed}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        setAgreed(next);
                        if (next) setTermsPromptFor(null);
                      }}
                      className="mt-0.5"
                    />
                    <label
                      htmlFor="legal-agreement"
                      className="text-xs text-muted-foreground leading-relaxed cursor-pointer select-none"
                    >
                      I agree to the <TermsLinks />.
                    </label>
                  </div>

                  {error && <p role="alert" className="text-destructive text-sm">{error}</p>}

                  {/* No gap in this wrapper: Clerk keeps the captcha element at
                      zero height until a challenge has to be shown, for the
                      email path and the OAuth buttons alike. */}
                  <div className="flex flex-col">
                    <div {...CLERK_CAPTCHA_PROPS} className="w-full overflow-hidden rounded-md" />
                    {termsPromptFor === 'email' ? (
                      <TermsPrompt
                        methodLabel="email"
                        onAgree={() => agreeAndContinue('email')}
                        onCancel={cancelTermsPrompt}
                      />
                    ) : (
                      <Button type="submit" className="w-full" data-sign-up="email" disabled={isButtonDisabled}>
                        {loading ? (
                          <div className="flex items-center justify-center w-full">
                            <Spinner size="sm" className="mr-2" />
                            <span>Signing Up...</span>
                          </div>
                        ) : (
                          'Sign Up'
                        )}
                      </Button>
                    )}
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
            <EmailCodeStep
              signUp={signUp}
              surface="sign_up"
              onComplete={finishSignUp}
              onChangeEmail={() => {
                setChangingEmail(true);
                setPhase('initial');
              }}
            >
              <div className="text-center text-sm">
                Already have an account?{" "}
                <Link to="/login" state={location.state} className="underline underline-offset-4">
                  Sign In
                </Link>
              </div>
            </EmailCodeStep>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
