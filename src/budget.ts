/** Budget rules. The decision runs in blood/backend/budget.blood. */
import { baseBackend as backend } from "./blood/api-base"

/**
 * A daily cap of 0 (or less) disables enforcement. Spend equal to the cap
 * blocks the next turn, because the cap is a ceiling, not a target.
 */
export function budgetExceeded(spentUSD: number, budgetUSD: number): boolean {
  return backend.budgetExceeded(spentUSD, budgetUSD)
}

/**
 * When a blocked turn may try again: just after the next UTC midnight, when the
 * daily ledger is keyed to a new date. A minute of slack avoids retrying inside
 * the last second of the old day.
 */
export function nextBudgetReset(now: number): number {
  return backend.nextBudgetReset(now)
}
