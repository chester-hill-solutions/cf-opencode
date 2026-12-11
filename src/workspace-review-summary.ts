import { parseWorkspacePatchRevision, type WorkspacePatchRevision } from "./workspace-patch"
import type { WorkOrder } from "./work-order"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"
import type { WorkspaceReviewCheck } from "./workspace-review"
import { WORKSPACE_GITHUB_CI_RUN_LIMIT, workspaceGitHubCIRunURL, workspaceGitHubCIRunSchema, type WorkspaceGitHubCIReview } from "./workspace-github-ci"

export type WorkspaceReviewSummaryOrder = {
  turnID: string
  acceptedAt: number
  order?: Pick<WorkOrder, "goal" | "acceptanceCriteria">
}

export interface WorkspaceReviewSummaryInput {
  binding: WorkspaceRepositoryReceipt
  revision: WorkspacePatchRevision
  observedAt: number
  order: WorkspaceReviewSummaryOrder | null
  checks: readonly WorkspaceReviewCheck[]
  githubCI?: WorkspaceGitHubCIReview
}

const MAX_ROWS = 8
const MAX_BYTES = 160 * 1024
const MAX_ARGV_BYTES = 8 * 1024
const encoder = new TextEncoder()
const bidi = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu
const visibleCodepoint = (character: string) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`

function safeInline(value: unknown, limit = 512): string {
  if (typeof value !== "string") return "not recorded"
  const points = Array.from(value), shown = points.slice(0, limit).join("").replace(/[\p{Cc}\p{Cf}]/gu, visibleCodepoint)
  return shown + (points.length > limit ? ` … (${points.length - limit} characters omitted)` : "")
}

function safeBlock(label: string, value: unknown): string[] {
  if (typeof value !== "string") return [`${label}:`, "  not recorded"]
  const maximum = 2000
  const points = Array.from(value)
  const clipped = points.length > maximum ? points.slice(0, maximum).join("") : value
  const lines = clipped.replace(/\r\n?/gu, "\n").split("\n").map(line => `  ${line.replace(/[\p{Cc}\p{Cf}]/gu, visibleCodepoint)}`)
  if (points.length > maximum) lines.push(`  … (${points.length - maximum} characters omitted)`)
  return [`${label}:`, ...lines]
}

function instant(value: number): string {
  if (!Number.isSafeInteger(value)) return "not recorded"
  try { return new Date(value).toISOString() } catch { return "not recorded" }
}

function authoritative(check: WorkspaceReviewCheck, revision: WorkspacePatchRevision): boolean {
  const result = check.result
  return check.status === "completed" && check.comparison === "matches" && check.commit === revision.commit &&
    check.tree === revision.tree && result !== null && result.provenance === "local_operator"
}

function checkLines(check: WorkspaceReviewCheck): string[] | undefined {
  const result = check.result
  if (!result || !Array.isArray(check.argv) || check.argv.some(arg => typeof arg !== "string")) return undefined
  const argvBytes = check.argv.reduce((sum, arg) => sum + encoder.encode(arg).byteLength, 0)
  if (argvBytes > MAX_ARGV_BYTES) return undefined
  const command = JSON.stringify(check.argv).replace(bidi, visibleCodepoint)
  const exit = result.exitCode === null ? "not recorded" : String(result.exitCode)
  return [
    `Check request: ${safeInline(check.requestID, 128)}`,
    `  Outcome: ${safeInline(result.outcome, 40)}; provenance: ${safeInline(result.provenance, 40)}; cleanup: ${safeInline(result.cleanup, 40)}`,
    `  Revision: ${check.commit} / ${check.tree}`,
    `  Exit: ${exit}; finished: ${instant(result.finishedAt)}`,
    `  Command argv (JSON): ${command}`,
  ]
}

function orderLines(order: WorkspaceReviewSummaryOrder | null): string[] {
  if (!order) return ["Selected Work turn: none.", "Requested acceptance criteria: none recorded."]
  const details = order.order
  if (!details) return [`Selected Work turn: ${safeInline(order.turnID, 128)}.`, `Accepted at: ${instant(order.acceptedAt)}.`, "No work order recorded for this turn."]
  const criteria = details.acceptanceCriteria
  return [
    `Selected Work turn: ${safeInline(order.turnID, 128)}.`,
    `Accepted at: ${instant(order.acceptedAt)}.`,
    ...safeBlock("Goal", details.goal),
    ...(typeof criteria === "string" && criteria.trim() ? safeBlock("Requested acceptance criteria", criteria) : ["Requested acceptance criteria:", "  No acceptance criteria were requested."]),
  ]
}

function appendCheckResults(lines: string[], matching: readonly WorkspaceReviewCheck[]): number {
  if (matching.length === 0) {
    lines.push("No current authoritative check result matches this exact commit and tree. This revision is unverified by current check evidence.")
    return 0
  }
  const headerBytes = encoder.encode(lines.join("\n") + "\n").byteLength
  let usedBytes = headerBytes, shown = 0, omitted = 0
  for (const check of matching) {
    const row = checkLines(check)
    if (!row || shown >= MAX_ROWS) { omitted++; continue }
    const rowBytes = encoder.encode(row.join("\n") + "\n").byteLength
    if (usedBytes + rowBytes + 160 > MAX_BYTES) { omitted++; continue }
    lines.push(...row); usedBytes += rowBytes; shown++
  }
  if (shown === 0) lines.push("Matching results were present but omitted because their command evidence exceeded the output bounds.")
  return omitted
}

function githubCILines(input: WorkspaceReviewSummaryInput, repository: string): string[] {
  const ci = input.githubCI
  if (!ci) return []
  const title = ["", "GitHub Actions push runs"]
  if (ci.unavailable) return [...title, "Retained GitHub Actions evidence is unavailable."]
  const exact = ci.observations.find(observation => observation.commit === input.revision.commit && observation.tree === input.revision.tree)
  if (!exact) return [...title, "No GitHub Actions lookup is recorded for this exact commit."]
  const lines = [...title, `Provider observation: ${instant(exact.observedAt)}`]
  if (!exact.runs.length) return [...lines, "The GitHub lookup returned no push runs for this exact commit."]
  lines.push("GitHub associates these workflow runs with the commit. They are separate from workspace checks and task acceptance.")
  for (const value of exact.runs.slice(0, WORKSPACE_GITHUB_CI_RUN_LIMIT)) {
    const run = workspaceGitHubCIRunSchema.parse(value)
    lines.push(`  ${safeInline(run.name, 160)} (workflow ${run.workflowID}, run ${run.runID}, attempt ${run.attempt})`,
      `  status: ${run.status}; conclusion: ${run.conclusion ?? "pending"}; updated: ${instant(run.updatedAt)}`,
      `  ${workspaceGitHubCIRunURL(repository, run)}`)
  }
  if (exact.truncated) lines.push("Additional workflow runs may be present on GitHub.")
  return lines
}

/** Portable plaintext summary of one reviewed repository revision and its bounded evidence. */
export function formatWorkspaceReviewSummary(input: WorkspaceReviewSummaryInput): string {
  const binding = parseWorkspaceRepositoryReceipt(input.binding)
  const revision = parseWorkspacePatchRevision(input.revision.base, input.revision.commit, input.revision.tree)
  if (binding.baseCommit !== revision.base || !Array.isArray(input.checks)) throw new Error("Workspace review summary identity is invalid.")

  const matching = input.checks.filter(check => authoritative(check, revision))
  const lines = [
    "Aboiteau workspace review summary",
    `Repository: ${safeInline(binding.repository)}`,
    `Binding ID: ${safeInline(binding.bindingID, 80)}`,
    `Base branch: ${safeInline(binding.baseBranch, 160)}`,
    `Working branch: ${safeInline(binding.workingBranch, 160)}`,
    `Base commit: ${revision.base}`,
    `Reviewed commit: ${revision.commit}`,
    `Reviewed tree: ${revision.tree}`,
    `Observed at: ${instant(input.observedAt)}`,
    ...orderLines(input.order),
    ...githubCILines(input, binding.repository),
    "",
    "Matching completed check results",
  ]
  const omitted = appendCheckResults(lines, matching)
  if (omitted) lines.push(`Matching check results omitted by row or byte limits: ${omitted}.`)
  const excluded = input.checks.length - matching.length
  lines.push(`Older, incomplete, mismatched, or unverified check records excluded: ${excluded}.`)

  const result = lines.join("\n") + "\n"
  const bytes = new TextEncoder().encode(result)
  if (bytes.byteLength <= MAX_BYTES) return result
  throw new Error("Workspace review summary exceeded its output limit.")
}

export function workspaceReviewSummaryFilename(commit: string): string {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("A full commit ID is required for the review summary filename.")
  return `aboiteau-review-${commit.slice(0, 12)}.txt`
}
