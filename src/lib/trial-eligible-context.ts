import { createContext, useContext } from "react"

/**
 * `trialEligible` from usePlan(), handed down by Layout. Shared prompts read it
 * from here instead of calling usePlan() themselves: they mount and unmount
 * often, and each late mount of Clerk's subscription hook can start a new
 * lookup. False outside Layout, so a prompt there never mentions a trial.
 */
export const TrialEligibleContext = createContext(false)

export function useTrialEligible(): boolean {
  return useContext(TrialEligibleContext)
}
