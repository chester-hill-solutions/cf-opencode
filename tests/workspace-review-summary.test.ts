import { describe, expect, test } from "bun:test"
import type { WorkspaceReviewCheck } from "../src/workspace-review"
import {
  formatWorkspaceReviewSummary, workspaceReviewSummaryFilename, type WorkspaceReviewSummaryInput,
} from "../src/workspace-review-summary"

const base = "a".repeat(40), commit = "b".repeat(40), tree = "c".repeat(40)
const input = (order: WorkspaceReviewSummaryInput["order"] = null, checks: readonly WorkspaceReviewCheck[] = []): WorkspaceReviewSummaryInput => ({
  binding: { schemaVersion: 1, bindingID: "11111111-1111-4111-8111-111111111111", repository: "https://github.com/example/project",
    baseBranch: "main", workingBranch: "aboiteau/check", status: "bound", baseCommit: base },
  revision: { base, commit, tree }, observedAt: Date.UTC(2026, 0, 2, 3, 4), order, checks,
})
const check = (overrides: Partial<WorkspaceReviewCheck> = {}): WorkspaceReviewCheck => ({
  requestID: "22222222-2222-4222-8222-222222222222", argv: ["bun", "test", "--run"], commit, tree,
  status: "completed", comparison: "matches",
  result: { outcome: "passed", exitCode: 0, finishedAt: Date.UTC(2026, 0, 2, 3), provenance: "local_operator", cleanup: "confirmed" },
  ...overrides,
})
const unsafeRanges = [[0, 8], [11, 31], [127, 159], [0x202a, 0x202e], [0x2066, 0x2069]] as const
const unsafeCodepoints = new Set([0x200e, 0x200f])
function unsafeCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0
  return unsafeCodepoints.has(code) || unsafeRanges.some(([min, max]) => code >= min && code <= max)
}

describe("workspace review plaintext summary", () => {
  test("includes exact revision, selected order, criteria and authoritative matching result", () => {
    const summary = formatWorkspaceReviewSummary(input({
      turnID: "turn-123", acceptedAt: Date.UTC(2026, 0, 1), order: {
        goal: "Review the selected commit", acceptanceCriteria: "Tests pass and cleanup is confirmed.",
      },
    }, [check()]))
    expect(summary).toContain("Repository: https://github.com/example/project")
    expect(summary).toContain(`Base commit: ${base}`)
    expect(summary).toContain(`Reviewed commit: ${commit}`)
    expect(summary).toContain(`Reviewed tree: ${tree}`)
    expect(summary).toContain("Selected Work turn: turn-123.")
    expect(summary).toContain("Goal:\n  Review the selected commit")
    expect(summary).toContain("Requested acceptance criteria:\n  Tests pass and cleanup is confirmed.")
    expect(summary).toContain('Command argv (JSON): ["bun","test","--run"]')
    expect(summary).toContain("Outcome: passed; provenance: local_operator; cleanup: confirmed")
  })

  test("distinguishes no selection and no criteria and labels absent current evidence", () => {
    const noSelection = formatWorkspaceReviewSummary(input())
    expect(noSelection).toContain("Selected Work turn: none.")
    expect(noSelection).toContain("Requested acceptance criteria: none recorded.")
    expect(noSelection).toContain("No current authoritative check result matches this exact commit and tree.")

    const selectedWithoutCriteria = formatWorkspaceReviewSummary(input({ turnID: "turn-456", acceptedAt: 1, order: { goal: "Inspect changes" } }))
    expect(selectedWithoutCriteria).toContain("Selected Work turn: turn-456.")
    expect(selectedWithoutCriteria).toContain("No acceptance criteria were requested.")
    const legacy = formatWorkspaceReviewSummary(input({ turnID: "turn-legacy", acceptedAt: 1 }))
    expect(legacy).toContain("No work order recorded for this turn.")
  })

  test("excludes older, unverified and incomplete checks and bounds shown rows with omission count", () => {
    const checks = [
      ...Array.from({ length: 10 }, (_, index) => check({ requestID: `${index}` })),
      check({ requestID: "old", commit: base }),
      check({ requestID: "unverified", result: null }),
      check({ requestID: "incomplete", status: "queued" }),
      { ...check({ requestID: "untrusted" }), result: { ...check({ requestID: "untrusted" }).result, provenance: "remote" } as unknown as NonNullable<WorkspaceReviewCheck["result"]> },
    ]
    const summary = formatWorkspaceReviewSummary(input(null, checks))
    expect(summary.match(/^Check request:/gm)).toHaveLength(8)
    expect(summary).toContain("Matching check results omitted by row or byte limits: 2.")
    expect(summary).toContain("Older, incomplete, mismatched, or unverified check records excluded: 4.")
    expect(summary).not.toContain("request old")
    expect(summary).not.toContain("request unverified")
    expect(summary).not.toContain("request incomplete")
    expect(summary).not.toContain("request untrusted")
  })

  test("removes controls and bidi formatting from requested text", () => {
    const summary = formatWorkspaceReviewSummary(input({ turnID: "turn\n\u202e987", acceptedAt: 1, order: {
      goal: "safe\u0000\nline\u2066", acceptanceCriteria: "No hidden\u202e reversal.",
    } }))
    const unsafe = Array.from(summary).some(unsafeCharacter)
    expect(unsafe).toBe(false)
    expect(summary).toContain("Selected Work turn: turn\\u000a\\u202e987.")
    expect(summary).toContain("Goal:\n  safe\\u0000\n  line\\u2066")
    expect(summary).toContain("No hidden\\u202e reversal.")
  })

  test("preserves full argv arrays while bounding oversized check rows with an omission count", () => {
    const huge = "\u0001".repeat(8189)
    const checks = Array.from({ length: 8 }, (_, index) => check({ requestID: `huge-${index}`, argv: ["bun", huge] }))
    const summary = formatWorkspaceReviewSummary(input(null, checks))
    expect(new TextEncoder().encode(summary).byteLength).toBeLessThanOrEqual(160 * 1024)
    expect(summary).toContain('Command argv (JSON): ["bun","\\u0001')
    expect(summary).toContain("Matching check results omitted by row or byte limits:")
  })

  test("creates a safe filename from the full commit ID", () => {
    expect(workspaceReviewSummaryFilename(commit)).toBe(`aboiteau-review-${commit.slice(0, 12)}.txt`)
    expect(() => workspaceReviewSummaryFilename("../../secrets")).toThrow()
  })
})
