import React, { useEffect, useState } from 'react';
import type { useSignUp } from '@clerk/clerk-react';
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { Label } from "@/components/ui/Label"
import { Spinner } from '../ui';
import { trackSignUpCodeResend, trackSignUpEmailChange, trackSignUpError, type SignUpSurface } from '@/lib/analytics';
import { clerkErrorCode } from '@/lib/clerk-errors';
import {
  RESEND_WAIT_SECONDS,
  cleanCode,
  emailCodeErrorMessage,
  formatWait,
  secondsLeft,
  waitAfterError,
} from '@/lib/email-code';

interface EmailCodeStepProps {
  signUp: NonNullable<ReturnType<typeof useSignUp>['signUp']>;
  surface: SignUpSurface;
  onComplete: (sessionId: string | null) => Promise<void>;
  onChangeEmail: () => void;
  children?: React.ReactNode;
}

/** The last step of an email sign-up. Shown right after a code was sent. */
export function EmailCodeStep({ signUp, surface, onComplete, onChangeEmail, children }: EmailCodeStepProps) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'verify' | 'send' | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [waitUntil, setWaitUntil] = useState(() => Date.now() + RESEND_WAIT_SECONDS * 1000);
  const wait = secondsLeft(waitUntil, now);
  const waiting = wait > 0;

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const startWait = (seconds: number) => {
    const start = Date.now();
    setNow(start);
    setWaitUntil(start + seconds * 1000);
  };

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setNotice(null);
    const entered = cleanCode(code);
    if (!entered) {
      setError('Enter the code from the mail.');
      return;
    }
    setError(null);
    setBusy('verify');
    try {
      // Already complete when the code was right but signing in failed after it.
      const result =
        signUp.status === 'complete'
          ? signUp
          : await signUp.attemptEmailAddressVerification({ code: entered });
      if (result.status === 'complete') {
        await onComplete(result.createdSessionId);
      } else {
        setError('Verification failed. Please try again.');
        trackSignUpError('email', 'client_incomplete', 'verify', surface);
      }
    } catch (err: unknown) {
      trackSignUpError('email', clerkErrorCode(err), 'verify', surface);
      setError(emailCodeErrorMessage(err, 'verify'));
    } finally {
      setBusy(null);
    }
  };

  const sendNewCode = async () => {
    if (busy || waiting) return;
    setError(null);
    setNotice(null);
    setBusy('send');
    trackSignUpCodeResend(surface);
    try {
      await signUp.prepareEmailAddressVerification({ strategy: 'email_code' });
      setCode('');
      setNotice('We sent a new code. Use the one from the newest mail.');
      startWait(RESEND_WAIT_SECONDS);
    } catch (err: unknown) {
      trackSignUpError('email', clerkErrorCode(err), 'verify', surface);
      setError(emailCodeErrorMessage(err, 'send'));
      startWait(waitAfterError(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <form onSubmit={verify} noValidate>
      <div className="grid gap-3 sm:gap-6">
        <div className="grid gap-2 sm:gap-3">
          <Label htmlFor="code">Verification Code</Label>
          <Input
            id="code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6-digit code"
            required
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            No mail after a minute? Look in your spam folder too.
          </p>
        </div>

        {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
        {notice && <p role="status" className="text-success text-sm">{notice}</p>}

        <div className="grid gap-2">
          <Button type="submit" className="w-full" disabled={!!busy}>
            {busy === 'verify' ? (
              <div className="flex items-center justify-center w-full">
                <Spinner size="sm" className="mr-2" />
                <span>Verifying...</span>
              </div>
            ) : (
              'Verify'
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="w-full tabular-nums"
            onClick={sendNewCode}
            disabled={!!busy || waiting}
          >
            {busy === 'send'
              ? 'Sending...'
              : waiting
                ? `Send a new code in ${formatWait(wait)}`
                : 'Send a new code'}
          </Button>
        </div>

        <div className="text-center text-sm">
          Wrong address?{" "}
          <button
            type="button"
            onClick={() => {
              trackSignUpEmailChange(surface);
              onChangeEmail();
            }}
            disabled={!!busy}
            className="cursor-pointer underline underline-offset-4"
          >
            Change it
          </button>
        </div>

        {children}
      </div>
    </form>
  );
}
