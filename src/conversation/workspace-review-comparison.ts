import type { WorkspaceReview, WorkspaceReviewCheck, WorkspaceReviewHead } from "../workspace-review"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import type { WorkspaceCheckLocalReceipt, WorkspaceCheckMachineExecution } from "../workspace-check"

export interface RetainedReviewCheck {
  check: WorkspaceReviewCheck
  profile?: string
}

function comparableResult(receipt: WorkspaceCheckLocalReceipt): boolean {
  if (!receipt.cleanupConfirmed || receipt.freshness.before !== "matched" || receipt.freshness.after !== "matched") return false
  if (receipt.outcome === "passed") return receipt.exitCode === 0
  return receipt.outcome === "failed" && (receipt.exitCode ?? 0) > 0
}

function machineProfile(
  pinnedIdentity: string | null | undefined, machine: WorkspaceCheckMachineExecution | undefined,
): string | null | undefined {
  const measuredIdentity = machine?.machineIdentitySHA256 ?? null
  if (machine?.state === "not_started" || measuredIdentity !== (pinnedIdentity ?? null)) return undefined
  return measuredIdentity
}

/** The caller has already matched the receipt to its immutable request and source. */
export function comparisonProfile(execution: WorkspaceCheckExecution | undefined): string | undefined {
  if (execution?.status !== "completed" || !execution.receipt || !execution.attempt) return undefined
  const { receipt, attempt } = execution
  const machine = machineProfile(execution.machineIdentitySHA256, receipt.machineExecution)
  if (machine === undefined || !comparableResult(receipt)) return undefined
  return JSON.stringify([receipt.request.argv, receipt.request.imageID, receipt.request.timeoutMs, receipt.mode,
    receipt.provenance, receipt.platform, attempt.collectorID, machine])
}

function latestComparable(checks: RetainedReviewCheck[]): Map<string, WorkspaceReviewCheck> {
  const latest = new Map<string, WorkspaceReviewCheck>()
  for (const { check, profile } of checks) {
    if (!profile || !check.result) continue
    const previous = latest.get(profile)?.result
    if (!previous || previous.finishedAt < check.result.finishedAt) latest.set(profile, check)
  }
  return latest
}

/** Compare only retained base checks and checks on the exact observed head. */
export function compareRetainedChecks(
  rows: RetainedReviewCheck[], baseCommit: string, head: WorkspaceReviewHead | null,
): { baselineChecks: WorkspaceReview["coverage"]["baselineChecks"]; baselineComparisons: NonNullable<WorkspaceReview["baselineComparisons"]> } {
  const base = rows.filter(({ check }) => check.commit === baseCommit && check.tree !== null && check.result !== null)
  const baselineChecks = base.length ? "recorded" : "not_run"
  if (!head || head.commit === baseCommit) return { baselineChecks, baselineComparisons: [] }
  const baseByProfile = latestComparable(base)
  const currentByProfile = latestComparable(rows.filter(({ check }) => check.comparison === "matches"))
  const baselineComparisons = Array.from(currentByProfile).flatMap(([profile, current]) => {
    const baseline = baseByProfile.get(profile)
    return baseline ? [{ baseRequestID: baseline.requestID, headRequestID: current.requestID }] : []
  })
  return { baselineChecks, baselineComparisons }
}
