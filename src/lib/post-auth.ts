// Where someone goes once they are signed in.
//
// The page they were headed for travels in the router's `state.from`. That is
// enough inside the app, and it survives a reload. It does not survive leaving
// for Google or for a page Clerk hosts, and the way back from those can end on
// "/" or on a fresh form. The plan picked on the website is therefore also kept
// in this tab until a signed-in page has opened.
import { isFromWebsite } from "./auth-redirect.ts"
import { chosenPlanFromNext } from "./plan-link.ts"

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
  /^\/authorize\/[A-Za-z0-9_-]{1,128}$/,
  // An agent-created account is claimed instead of onboarded.
  /^\/claim$/,
];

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

const PLAN_KEY = "exit1_chosen_plan_link"
const PLAN_MAX_AGE_MS = 60 * 60 * 1000

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function tabStorage(): TabStorage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/** Keep a link to a plan for this tab. Any other page is ignored. */
export function rememberPlanLink(path: string, storage = tabStorage(), now = Date.now()): void {
  if (!chosenPlanFromNext(path)) return
  try {
    storage?.setItem(PLAN_KEY, JSON.stringify({ path, at: now }))
  } catch {
    // Storage blocked or full: `state.from` still covers the usual way in.
  }
}

export function recallPlanLink(storage = tabStorage(), now = Date.now()): string | undefined {
  try {
    const saved = JSON.parse(storage?.getItem(PLAN_KEY) ?? "null")
    if (typeof saved?.path !== "string" || typeof saved.at !== "number") return undefined
    if (now - saved.at > PLAN_MAX_AGE_MS) return undefined
    return chosenPlanFromNext(saved.path) ? saved.path : undefined
  } catch {
    return undefined
  }
}

export function forgetPlanLink(storage = tabStorage()): void {
  try {
    storage?.removeItem(PLAN_KEY)
  } catch {
    // Nothing was stored either.
  }
}

/**
 * True for a visitor who comes from the website straight to a sign-up or login
 * page. Whatever they pressed there replaces a plan they looked at before.
 */
export function startsOver(location: { state: unknown; search: string }): boolean {
  return !fromLocationState(location.state) && isFromWebsite(new URLSearchParams(location.search))
}

/**
 * The page to go to after signing in: where the visitor was sent from, else the
 * plan they picked in this tab. Read it while rendering, not after `setActive`:
 * by then another redirect may have opened that page and forgotten the plan.
 */
export function postAuthFrom(
  location: { state: unknown; search: string },
  storage = tabStorage(),
  now = Date.now(),
): string | undefined {
  if (startsOver(location)) return undefined
  return fromLocationState(location.state) ?? recallPlanLink(storage, now)
}
