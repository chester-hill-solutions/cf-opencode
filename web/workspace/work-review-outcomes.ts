import type { WorkspaceReview, WorkspaceReviewCheck } from "../../src/workspace-review"

export interface ReviewCheckGroups {
  baselineAndHead: WorkspaceReviewCheck[]
  baseline: WorkspaceReviewCheck[]
  observedHead: WorkspaceReviewCheck[]
  stale: WorkspaceReviewCheck[]
  unverified: WorkspaceReviewCheck[]
  comparisons: Array<{ base: WorkspaceReviewCheck; head: WorkspaceReviewCheck }>
}

type CheckGroupName = "baselineAndHead" | "baseline" | "observedHead" | "stale" | "unverified"

function isBaseline(check: WorkspaceReviewCheck, baseCommit: string | null | undefined): boolean {
  return Boolean(baseCommit && check.commit === baseCommit && check.tree !== null)
}

function isObservedHead(check: WorkspaceReviewCheck, head: WorkspaceReview["head"]): boolean {
  return Boolean(head && check.comparison === "matches" && check.commit === head.commit && check.tree === head.tree)
}

function checkGroup(
  check: WorkspaceReviewCheck,
  baseCommit: string | null | undefined,
  head: WorkspaceReview["head"],
  sameRevision: boolean,
): CheckGroupName {
  const baseline = isBaseline(check, baseCommit)
  const observedHead = isObservedHead(check, head)
  if (sameRevision && baseline && observedHead) return "baselineAndHead"
  if (baseline) return "baseline"
  if (observedHead) return "observedHead"
  if (head && check.comparison === "different") return "stale"
  return "unverified"
}

function confirmedOutcome(check: WorkspaceReviewCheck): boolean {
  return check.status === "completed" && Boolean(check.result && (check.result.outcome === "passed" || check.result.outcome === "failed"))
}

function comparablePair(
  pair: { baseRequestID: string; headRequestID: string },
  byID: Map<string, WorkspaceReviewCheck>,
  baseCommit: string,
  observedHead: NonNullable<WorkspaceReview["head"]>,
): ReviewCheckGroups["comparisons"][number] | undefined {
  const base = byID.get(pair.baseRequestID)
  const head = byID.get(pair.headRequestID)
  if (!base || !head) return undefined
  if (!isBaseline(base, baseCommit) || !isObservedHead(head, observedHead)) return undefined
  if (!confirmedOutcome(base) || !confirmedOutcome(head)) return undefined
  return { base, head }
}

function pairedComparisons(review: WorkspaceReview, sameRevision: boolean): ReviewCheckGroups["comparisons"] {
  const baseCommit = review.repository?.baseCommit
  if (!baseCommit || !review.head || sameRevision) return []
  const byID = new Map(review.checks.map((check) => [check.requestID, check]))
  const comparisons: ReviewCheckGroups["comparisons"] = []
  for (const pair of review.baselineComparisons ?? []) {
    const comparison = comparablePair(pair, byID, baseCommit, review.head)
    if (comparison) comparisons.push(comparison)
  }
  return comparisons
}

/** Build distinct evidence groups; only server supplied pairs count as comparable. */
export function reviewCheckGroups(review: WorkspaceReview): ReviewCheckGroups {
  const groups: ReviewCheckGroups = { baselineAndHead: [], baseline: [], observedHead: [], stale: [], unverified: [], comparisons: [] }
  const baseCommit = review.repository?.baseCommit
  const head = review.head
  const sameRevision = Boolean(baseCommit && head && head.commit === baseCommit)
  for (const check of review.checks) {
    groups[checkGroup(check, baseCommit, head, sameRevision)].push(check)
  }
  groups.comparisons = pairedComparisons(review, sameRevision)
  return groups
}
