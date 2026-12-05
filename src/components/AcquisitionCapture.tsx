import * as React from "react";
import { useAuth, useUser } from "@clerk/clerk-react";
import { httpsCallable } from "firebase/functions";

import { useAuthReady } from "@/AuthReadyProvider";
import { functions } from "@/firebase";
import { captureTouch, readAcquisition } from "@/lib/acquisition";

const RECORDED_PREFIX = "exit1_acq_recorded:";
// Same window as the GA4 sign_up event (useSignUpAnalytics in Onboarding.tsx).
const NEW_ACCOUNT_WINDOW_MS = 60 * 60 * 1000;

/**
 * Signup attribution. On every page load it records the touch (cookies on
 * .exit1.dev plus the website CTA placement). Once a brand new account has a
 * Firebase session it sends the first and last touch to recordAcquisition,
 * which stores them on the user doc. One call per account: a localStorage flag
 * stops repeats, and the callable itself never overwrites.
 */
export function AcquisitionCapture() {
  const { isSignedIn, userId } = useAuth();
  const { user } = useUser();
  const authReady = useAuthReady();
  const sent = React.useRef(false);

  React.useEffect(() => {
    captureTouch();
  }, []);

  React.useEffect(() => {
    if (!authReady || !isSignedIn || !userId || !user || sent.current) return;
    const createdAt = user.createdAt?.getTime();
    if (!createdAt || Date.now() - createdAt > NEW_ACCOUNT_WINDOW_MS) return;
    const flag = `${RECORDED_PREFIX}${userId}`;
    try {
      if (localStorage.getItem(flag)) return;
    } catch {
      // Storage unavailable: the callable is write-once, so a repeat is harmless.
    }
    sent.current = true;

    void httpsCallable(functions, "recordAcquisition")(readAcquisition())
      .then(() => {
        try {
          localStorage.setItem(flag, "1");
        } catch {
          // See above.
        }
      })
      .catch(() => {
        // Attribution is best effort. No flag is set, so the next page load
        // inside the new-account window tries again.
      });
  }, [authReady, isSignedIn, userId, user]);

  return null;
}
