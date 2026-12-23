// Where someone goes once they are signed in.
//
// The page they were headed for travels in the router's `state.from`. That is
// enough inside the app, and it survives a reload. It does not survive leaving
// for Google or for a page Clerk hosts, and the way back from those can end on
// "/" or on a fresh form. Two destinations are therefore also kept in this tab
// until a signed-in page has opened: the plan picked on the website, and the
// consent page an AI tool sent the visitor to.
import { isFromWebsite } from "./auth-redirect.ts"
import { chosenPlanFromNext } from "./plan-link.ts"

const CONSENT_PATH = /^\/authorize\/[A-Za-z0-9_-]{1,128}$/;

/**
 * Destinations that must never be interrupted by the onboarding wizard.
 *
 * The OAuth consent screen is the middle of a handshake with an external AI
 * tool that is sitting blocked on its callback. Dropping a five-step survey in
 * front of it strands both the agent and the user. The whole promise of
 * agent-native onboarding is sign up, approve, and you're back in your editor.
 * These users still see onboarding the next time they open the dashboard.
 *
 * Anchored patterns only: `from` is a router pathname, but this decides whether
 * to skip a gate, so it gets matched exactly rather than by prefix.
 */
const ONBOARDING_BYPASS_PATTERNS: RegExp[] = [
  CONSENT_PATH,
  // An agent-created account is claimed instead of onboarded.
  /^\/claim$/,
];

/** True for the consent page of an AI tool's connection, and nothing else. */
export function isConsentPath(path: string | undefined): boolean {
  return !!path && CONSENT_PATH.test(path);
}

// Auth handlers run before `useAuth().userId` updates, so they can't consult
// the per-user cache synchronously. Route every post-auth redirect through
// /onboarding; the page hydrates server state and forwards to `next` (or
// /checks) if the user is already onboarded.
export function resolvePostAuthDestination(from?: string | null): string {
  if (!from) return '/onboarding';
  const pathname = from.split(/[?#]/, 1)[0];
  if (ONBOARDING_BYPASS_PATTERNS.some((pattern) => pattern.test(pathname))) {
    return from;
  }
  return `/onboarding?next=${encodeURIComponent(from)}`;
}

/**
 * The page AuthGuard bounced a signed-out visitor away from, with its query
 * string. Keeping the query matters for links like
 * `/billing?tab=plans&plan=nano` from the pricing page: dropping it sends the
 * user back to a generic page after sign-in instead of the plan they picked.
 */
export function fromLocationState(state: unknown): string | undefined {
  const from = (state as { from?: { pathname?: string; search?: string } } | null)?.from;
  if (!from?.pathname) return undefined;
  return `${from.pathname}${from.search ?? ''}`;
}

const KEPT_KEY = "exit1_chosen_plan_link"
// Also how long the server keeps a tool's connection request open.
const KEPT_MAX_AGE_MS = 60 * 60 * 1000

/** Checked on the way in and again on the way out: storage can be edited. */
function isKept(path: string): boolean {
  return isConsentPath(path) || !!chosenPlanFromNext(path)
}

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function tabStorage(): TabStorage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/**
 * Keep a link to a plan or a consent page for this tab. Any other page leaves a
 * plan in place, but drops a consent page: the visitor has moved on, and must not
 * be asked to approve a tool after a later, unrelated sign-in.
 */
export function rememberDestination(path: string, storage = tabStorage(), now = Date.now()): void {
  if (!isKept(path)) {
    if (isConsentPath(recallDestination(storage, now))) forgetDestination(storage)
    return
  }
  try {
    storage?.setItem(KEPT_KEY, JSON.stringify({ path, at: now }))
  } catch {
    // Storage blocked or full: `state.from` still covers the usual way in.
  }
}

export function recallDestination(storage = tabStorage(), now = Date.now()): string | undefined {
  try {
    const saved = JSON.parse(storage?.getItem(KEPT_KEY) ?? "null")
    if (typeof saved?.path !== "string" || typeof saved.at !== "number") return undefined
    if (now - saved.at > KEPT_MAX_AGE_MS) return undefined
    return isKept(saved.path) ? saved.path : undefined
  } catch {
    return undefined
  }
}

export function forgetDestination(storage = tabStorage()): void {
  try {
    storage?.removeItem(KEPT_KEY)
  } catch {
    // Nothing was stored either.
  }
}

/**
 * True for a visitor who comes from the website straight to a sign-up or login
 * page. Whatever they pressed there replaces what this tab still kept.
 */
export function startsOver(location: { state: unknown; search: string }): boolean {
  return !fromLocationState(location.state) && isFromWebsite(new URLSearchParams(location.search))
}

/**
 * The page to go to after signing in: where the visitor was sent from, else the
 * plan or consent page kept in this tab. Read it while rendering, not after `setActive`:
 * by then another redirect may have opened that page and forgotten it.
 */
export function postAuthFrom(
  location: { state: unknown; search: string },
  storage = tabStorage(),
  now = Date.now(),
): string | undefined {
  if (startsOver(location)) return undefined
  return fromLocationState(location.state) ?? recallDestination(storage, now)
}
