/**
 * Trusted checker observations in receipt order. No caller-supplied result
 * may authorize execution or publication. A newer failed result cannot hide
 * behind an older pass, even on the same commit. Two attempts, each with at
 * most one evidence refresh on unchanged bytes.
 */
export { reviewObjectiveIntegration, type ObjectiveCandidate, type ObjectiveCheck } from "./blood/api-objective-integration"
