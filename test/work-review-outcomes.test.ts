import { describe, expect, it } from "vitest"
import type { WorkspaceReview, WorkspaceReviewCheck } from "../src/workspace-review"
import { reviewCheckGroups } from "../web/workspace/work-review-outcomes"

function check(requestID: string, commit: string, tree: string | null, comparison: WorkspaceReviewCheck["comparison"]): WorkspaceReviewCheck {
  return { requestID, argv: ["bun", "test"], commit, tree, comparison, status: "completed",
    result: { outcome: "passed", exitCode: 0, finishedAt: 100, provenance: "local_operator", cleanup: "confirmed" } }
}

function review(checks: WorkspaceReviewCheck[], changes: Partial<WorkspaceReview> = {}): WorkspaceReview {
  return {
    repository: { bindingID: "binding", repository: "owner/repo", baseBranch: "main", workingBranch: "feature", baseCommit: "base", status: "bound" },
    head: { commit: "head", tree: "tree-head", observedAt: 100 }, checks,
    coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" },
    ...changes,
  }
}

describe("Review retained check presentation model", () => {
  it("keeps baseline, exact head, and stale checks separate and compares only server pairs", () => {
    const baseline = check("base-check", "base", "tree-base", "different")
    const head = check("head-check", "head", "tree-head", "matches")
    const stale = check("old-check", "old", "tree-old", "different")
    const grouped = reviewCheckGroups(review([baseline, head, stale], {
      baselineComparisons: [{ baseRequestID: "base-check", headRequestID: "head-check" }],
    }))

    expect(grouped.baseline).toEqual([baseline])
    expect(grouped.observedHead).toEqual([head])
    expect(grouped.stale).toEqual([stale])
    expect(grouped.comparisons).toEqual([{ base: baseline, head }])
    expect(reviewCheckGroups(review([baseline, head])).comparisons).toEqual([])
    expect(reviewCheckGroups(review([baseline, head], {
      baselineComparisons: [{ baseRequestID: "missing", headRequestID: "head-check" }],
    })).comparisons).toEqual([])
    const inconclusive = { ...head, result: head.result && { ...head.result, outcome: "timeout" as const } }
    expect(reviewCheckGroups(review([baseline, inconclusive], {
      baselineComparisons: [{ baseRequestID: "base-check", headRequestID: "head-check" }],
    })).comparisons).toEqual([])
  })

  it("shows an exact base=head check once as evidence for both", () => {
    const matching = check("same-check", "base", "tree-base", "matches")
    const grouped = reviewCheckGroups(review([matching], {
      head: { commit: "base", tree: "tree-base", observedAt: 200 },
      baselineComparisons: [{ baseRequestID: "same-check", headRequestID: "same-check" }],
    }))

    expect(grouped.baselineAndHead).toEqual([matching])
    expect(grouped.baseline).toEqual([])
    expect(grouped.observedHead).toEqual([])
    expect(grouped.comparisons).toEqual([])
  })

  it("keeps baseline checks visible while the observed head is unavailable", () => {
    const baseline = check("base-check", "base", "tree-base", "unknown")
    const other = check("other-check", "old", null, "unknown")
    const grouped = reviewCheckGroups(review([baseline, other], { head: null }))

    expect(grouped.baseline).toEqual([baseline])
    expect(grouped.unverified).toEqual([other])
    expect(grouped.observedHead).toEqual([])
    expect(grouped.comparisons).toEqual([])
  })
})
