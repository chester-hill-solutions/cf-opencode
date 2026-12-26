import { expect, test } from "bun:test"
import { formatSlackWorkspaceReview, slackWorkspaceReview } from "../src/slack-workspace-review"
import type { SlackWorkspaceReview } from "../src/workspace-review"

const bindingID = "11111111-1111-4111-8111-111111111111"
const requestID = "22222222-2222-4222-8222-222222222222"
const commit = "a".repeat(40)
const tree = "b".repeat(40)
const base = "c".repeat(40)
const repository = { bindingID, repository: "https://github.com/owner/repo", baseBranch: "main",
  workingBranch: "aboiteau/task", baseCommit: base, status: "bound" } as const

function reviewFixture(): SlackWorkspaceReview {
  return {
    review: {
      repository,
      head: { commit, tree, observedAt: 1 },
      checks: [
        { requestID, argv: ["example-private-argument"], commit, tree, status: "completed", comparison: "matches", result: { outcome: "passed", exitCode: 0, finishedAt: 2, provenance: "local_operator", cleanup: "confirmed" } },
        { requestID: "33333333-3333-4333-8333-333333333333", argv: ["old"], commit: "d".repeat(40), tree: "e".repeat(40), status: "completed", comparison: "different", result: { outcome: "failed", exitCode: 1, finishedAt: 1, provenance: "local_operator", cleanup: "confirmed" } },
        { requestID: "44444444-4444-4444-8444-444444444444", argv: ["unknown"], commit, tree: null, status: "completed", comparison: "unknown", result: null },
      ],
      coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" },
    },
    publication: { pending: null, publication: null, stale: null },
  }
}

test("!review reports exact current evidence and clearly marks local coverage gaps", () => {
  const text = formatSlackWorkspaceReview(reviewFixture())
  expect(text).toContain(`Observed commit \`${commit}\` · tree \`${tree}\``)
  expect(text).toContain("1 current, 1 historical, 1 unverified")
  expect(text).toContain("local checker")
  expect(text).toContain("Working-tree edits are unverified")
  expect(text).toContain("No retained baseline results.")
  expect(text).toContain("Publication requires a separate `!publish` request")
  expect(text).not.toContain("example-private-argument")
  expect(text).not.toContain("failed")
})

test("!review reports retained baseline coverage without a warm head", () => {
  const summary = reviewFixture()
  summary.review.head = null
  summary.review.coverage.baselineChecks = "recorded"
  const text = formatSlackWorkspaceReview(summary)
  expect(text).toContain("Current revision checks are unverified.")
  expect(text).toContain("Recorded checks for the base commit.")
  expect(text).not.toContain("No retained baseline results.")
})

test("!review renders only a repository-scoped retained PR link and frozen pending revisions", () => {
  const summary = reviewFixture()
  summary.publication = {
    pending: { requestID, revision: { bindingID, base, commit, tree, remoteHead: null } },
    stale: { requestID: "55555555-5555-4555-8555-555555555555", revision: { bindingID, base, commit: "6".repeat(40), tree: "7".repeat(40), remoteHead: "8".repeat(40) } },
    publication: { schemaVersion: 1, requestID, repository: "https://github.com/owner/repo", branch: "aboiteau/task", baseBranch: "main", commit, pullRequest: { number: 27, url: "https://github.com/owner/repo/pull/27", draft: true }, publishedAt: 1 },
  }
  const text = formatSlackWorkspaceReview(summary)
  expect(text).toContain(`Pending publication \`${requestID}\` · frozen commit \`${commit}\`, tree \`${tree}\`.`)
  expect(text).toContain("!publish retry")
  expect(text).toContain("frozen commit")
  expect(text).toContain("<https://github.com/owner/repo/pull/27|Draft PR #27>")

  const receipt = summary.publication.publication
  if (!receipt) throw new Error("Expected a retained publication")
  receipt.pullRequest.url = "https://github.com/other/repo/pull/27"
  expect(formatSlackWorkspaceReview(summary)).not.toContain("<https://github.com/other/repo/pull/27")
})

test("!review handles unbound and pending setup without implying checks ran", () => {
  const summary = reviewFixture()
  summary.review.repository = null
  expect(formatSlackWorkspaceReview(summary)).toContain("No repository is bound")
  summary.review.repository = { ...repository, baseCommit: null, status: "pending" }
  summary.review.head = null
  summary.review.checks = []
  const text = formatSlackWorkspaceReview(summary)
  expect(text).toContain("Repository setup is pending")
  expect(text).not.toContain("Checks for the observed revision")
})

test("!review accepts no arguments, catches unavailable state, and never starts work", async () => {
  let reads = 0
  const callback = async () => { reads++; return reviewFixture() }
  const reply = await slackWorkspaceReview("", callback)
  expect(reply).toContain("Workspace review")
  expect(reads).toBe(1)
  expect(await slackWorkspaceReview("publish", callback)).toContain("with no arguments")
  await expect(slackWorkspaceReview("", async () => { throw new Error("private diagnostic") })).resolves.toContain("unavailable right now")
  expect(await slackWorkspaceReview("", undefined)).toContain("unavailable here")
  expect(reads).toBe(1)
})

test("!review distinguishes disabled and failed evidence with permission guidance", () => {
    const disabled = reviewFixture()
    disabled.publication = {
      pending: null, stale: null,
      publication: { schemaVersion: 1, requestID, repository: "https://github.com/owner/repo", branch: "aboiteau/task", baseBranch: "main", commit, pullRequest: { number: 27, url: "https://github.com/owner/repo/pull/27", draft: true }, publishedAt: 1 },
      evidence: { state: "disabled", commit, tree, commentURL: null },
    }
    expect(formatSlackWorkspaceReview(disabled)).toContain("Review evidence comments are off for this agent's GitHub connection.")
    const failed = reviewFixture()
    failed.publication = {
      pending: null, stale: null,
      publication: { schemaVersion: 1, requestID, repository: "https://github.com/owner/repo", branch: "aboiteau/task", baseBranch: "main", commit, pullRequest: { number: 27, url: "https://github.com/owner/repo/pull/27", draft: true }, publishedAt: 1 },
      evidence: { state: "failed", commit, tree, commentURL: null, reason: "permission_denied" },
    }
    const text = formatSlackWorkspaceReview(failed)
    expect(text).toContain("Review evidence for this commit was not delivered.")
    expect(text).toContain("Issues: Read and write or Pull requests: Read and write")
    expect(text).toContain("Retry publication to deliver it.")
  })

test("!review remains bounded when many current check receipts exist", () => {
  const summary = reviewFixture()
  summary.review.checks = Array.from({ length: 80 }, (_, index) => ({
    requestID: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`, argv: ["hidden"], commit, tree,
    status: "completed" as const, comparison: "matches" as const,
    result: { outcome: "passed", exitCode: 0, finishedAt: index, provenance: "local_operator", cleanup: "confirmed" },
  }))
  const text = formatSlackWorkspaceReview(summary)
  expect(text.length).toBeLessThanOrEqual(3800)
  expect(text).toContain("74 more current checks are available in Work")
})
