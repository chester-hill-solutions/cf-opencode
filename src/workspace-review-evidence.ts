import {
  invalidPublication as invalid, PUBLICATION_COMMIT as COMMIT, PUBLICATION_PULL_URL as PULL_URL,
  PUBLICATION_UUID as UUID, publicationInteger as integerField, publicationString as stringField,
  type PullRequest,
} from "./workspace-publication-contract"
import { parseWorkspaceCheckArgv } from "./workspace-check"

/**
 * Durable review evidence bound to one publication revision.
 *
 * The record is composed once from server-retained checks at the exact
 * commit and tree, then delivered to the pull request as one marked comment.
 * Retries resend the same body, so a lost write updates one record instead
 * of forking evidence. A later head keeps its own record; this evidence
 * never claims results for a different revision.
 */

export type ReviewEvidenceDelivery = "pending" | "delivered" | "failed"
export type ReviewEvidenceCheckStatus = "requested" | "exported" | "queued" | "claimed" | "completed"
export type ReviewEvidenceCheckOutcome =
  "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown"
export type ReviewEvidenceCleanup = "confirmed" | "reconciled" | "unconfirmed"

export interface ReviewEvidenceCheck {
  requestID: string
  argv: string[]
  status: ReviewEvidenceCheckStatus
  outcome: ReviewEvidenceCheckOutcome | null
  exitCode: number | null
  finishedAt: number | null
  provenance: string | null
  cleanup: ReviewEvidenceCleanup | null
}

export interface ReviewEvidenceRecord {
  schemaVersion: 1
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  base: string
  commit: string
  tree: string
  pullRequest: PullRequest
  publishedAt: number
  checksState: "available" | "unavailable"
  checks: ReviewEvidenceCheck[]
  delivery: ReviewEvidenceDelivery
  commentID: number | null
  commentURL: string | null
  attempts: number
  updatedAt: number
}

export interface ReviewEvidenceSummary {
  state: ReviewEvidenceDelivery
  commit: string
  tree: string
  commentURL: string | null
}

export interface ReviewEvidenceComposition {
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  base: string
  commit: string
  tree: string
  pullRequest: PullRequest
  publishedAt: number
  checksState: "available" | "unavailable"
  checks: ReviewEvidenceCheck[]
  now: number
}

const STATUSES: readonly ReviewEvidenceCheckStatus[] = ["requested", "exported", "queued", "claimed", "completed"]
const OUTCOMES: readonly ReviewEvidenceCheckOutcome[] =
  ["passed", "failed", "timeout", "oom", "collector_error", "not_run", "cleanup_unknown"]
const CLEANUPS: readonly ReviewEvidenceCleanup[] = ["confirmed", "reconciled", "unconfirmed"]
const DELIVERIES: readonly ReviewEvidenceDelivery[] = ["pending", "delivered", "failed"]
const MAX_CHECKS = 64
const MAX_SHOWN_CHECKS = 20
const MAX_BODY = 12000
const MAX_ARGV_CELL = 240

/** One comment per publication revision; a retry finds and updates this record. */
export function reviewEvidenceMarker(requestID: string, commit: string): string {
  return `<!-- aboiteau-review-evidence:${stringField(requestID, UUID)}:${stringField(commit, COMMIT)} -->`
}

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) invalid()
  return record
}

function boundedString(value: unknown, max: number): string {
  const text = stringField(value)
  if (text.length > max) invalid()
  return text
}

function pullRequest(value: unknown): PullRequest {
  const body = fields(value, ["number", "url", "draft"])
  if (typeof body.draft !== "boolean") invalid()
  return { number: integerField(body.number, 1), url: stringField(body.url, PULL_URL), draft: body.draft }
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) invalid()
  return value as T
}

function nullableEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return value === null ? null : enumValue(value, allowed)
}

function nullableInteger(value: unknown, minimum: number, maximum: number): number | null {
  if (value === null) return null
  const parsed = integerField(value, minimum)
  if (parsed > maximum) invalid()
  return parsed
}

function evidenceCheck(value: unknown): ReviewEvidenceCheck {
  const body = fields(value, ["requestID", "argv", "status", "outcome", "exitCode", "finishedAt", "provenance", "cleanup"])
  let argv: string[]
  try { argv = parseWorkspaceCheckArgv(body.argv) } catch { invalid() }
  const provenance = body.provenance === null ? null : boundedString(body.provenance, 64)
  return {
    requestID: stringField(body.requestID, UUID),
    argv,
    status: enumValue(body.status, STATUSES),
    outcome: nullableEnum(body.outcome, OUTCOMES),
    exitCode: nullableInteger(body.exitCode, -2147483648, 2147483647),
    finishedAt: nullableInteger(body.finishedAt, 0, Number.MAX_SAFE_INTEGER),
    provenance,
    cleanup: nullableEnum(body.cleanup, CLEANUPS),
  }
}

const RECORD_KEYS = ["schemaVersion", "requestID", "repository", "branch", "baseBranch", "base", "commit",
  "tree", "pullRequest", "publishedAt", "checksState", "checks", "delivery", "commentID", "commentURL",
  "attempts", "updatedAt"] as const

export function parseReviewEvidenceRecord(value: unknown): ReviewEvidenceRecord {
  const body = fields(value, RECORD_KEYS)
  if (body.schemaVersion !== 1) invalid()
  if (!Array.isArray(body.checks) || body.checks.length > MAX_CHECKS) invalid()
  const attempts = integerField(body.attempts, 0)
  if (attempts > 10000) invalid()
  const checksState = enumValue(body.checksState, ["available", "unavailable"] as const)
  return {
    schemaVersion: 1,
    requestID: stringField(body.requestID, UUID),
    repository: boundedString(body.repository, 512),
    branch: boundedString(body.branch, 512),
    baseBranch: boundedString(body.baseBranch, 512),
    base: stringField(body.base, COMMIT),
    commit: stringField(body.commit, COMMIT),
    tree: stringField(body.tree, COMMIT),
    pullRequest: pullRequest(body.pullRequest),
    publishedAt: integerField(body.publishedAt, 0),
    checksState,
    checks: body.checks.map(evidenceCheck),
    delivery: enumValue(body.delivery, DELIVERIES),
    commentID: body.commentID === null ? null : integerField(body.commentID, 1),
    commentURL: body.commentURL === null ? null : stringField(body.commentURL, PULL_URL),
    attempts,
    updatedAt: integerField(body.updatedAt, 0),
  }
}

/** Compose the pending record once; parsing it keeps one validation path. */
export function composeReviewEvidence(input: ReviewEvidenceComposition): ReviewEvidenceRecord {
  return parseReviewEvidenceRecord({
    schemaVersion: 1,
    requestID: input.requestID,
    repository: input.repository,
    branch: input.branch,
    baseBranch: input.baseBranch,
    base: input.base,
    commit: input.commit,
    tree: input.tree,
    pullRequest: input.pullRequest,
    publishedAt: input.publishedAt,
    checksState: input.checksState,
    checks: input.checks.slice(0, MAX_CHECKS),
    delivery: "pending",
    commentID: null,
    commentURL: null,
    attempts: 0,
    updatedAt: input.now,
  })
}

export function summarizeReviewEvidence(record: ReviewEvidenceRecord): ReviewEvidenceSummary {
  return {
    state: record.delivery,
    commit: record.commit,
    tree: record.tree,
    commentURL: record.delivery === "delivered" ? record.commentURL : null,
  }
}

function mdText(value: string): string {
  return value.replaceAll(/\s+/g, " ").replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("|", "\\|")
    .replaceAll("<", "\\<").replaceAll(">", "\\>").replaceAll("[", "\\[").replaceAll("]", "\\]")
}

function codeCell(value: string): string {
  const flat = value.replaceAll(/\s+/g, " ").replaceAll("`", "'").replaceAll("|", "\\|").slice(0, MAX_ARGV_CELL)
  return `\`${flat}\``
}

function codeSpan(value: string): string {
  return `\`${value.replaceAll(/\s+/g, " ").replaceAll("`", "'")}\``
}

function instant(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "not recorded" : new Date(value).toISOString()
}

function provenanceLabel(provenance: string | null): string {
  if (provenance === "local_operator") return "local checker"
  return provenance === null ? "unknown" : mdText(provenance)
}

function checkRow(check: ReviewEvidenceCheck): string {
  const result = check.outcome ?? check.status
  const exit = check.exitCode === null ? "—" : String(check.exitCode)
  const cleanup = check.cleanup ?? "unrecorded"
  return `| ${codeCell(check.argv.join(" "))} (${check.requestID.slice(0, 8)}) | ${result} | ${exit} | ${instant(check.finishedAt)} | ${provenanceLabel(check.provenance)} | ${cleanup} |`
}

function checksSection(record: ReviewEvidenceRecord): string[] {
  if (record.checksState === "unavailable") {
    return ["Retained check records were unavailable when this evidence was composed. Treat this revision as unverified."]
  }
  if (record.checks.length === 0) {
    return ["No retained check matches this commit and tree. This revision is unverified by retained checks."]
  }
  const shown = record.checks.slice(0, MAX_SHOWN_CHECKS).map(checkRow)
  const lines = ["| Check | Result | Exit | Recorded | Provenance | Cleanup |", "| --- | --- | --- | --- | --- | --- |", ...shown]
  if (record.checks.length > shown.length) lines.push("", `_${record.checks.length - shown.length} more retained checks are listed in Work._`)
  return lines
}

/** Render the pull-request comment body for one bound revision. */
export function formatReviewEvidenceComment(record: ReviewEvidenceRecord): string {
  const { pullRequest: pull } = record
  const lines = [
    reviewEvidenceMarker(record.requestID, record.commit),
    "",
    "## Aboiteau review evidence",
    "",
    "Bound to the exact revision below. Results do not carry over to a later head.",
    "",
    `- Repository: ${record.repository}`,
    `- Base: ${codeSpan(record.baseBranch)} at ${codeSpan(record.base)}`,
    `- Head commit: \`${record.commit}\``,
    `- Tree: \`${record.tree}\``,
    `- Pull request: [#${pull.number}](${pull.url}) · [Files changed](${pull.url}/files)`,
    `- Publication request: \`${record.requestID}\``,
    `- Published: ${instant(record.publishedAt)}`,
    "",
    "### Checks at this revision",
    "",
    ...checksSection(record),
    "",
    "### Not verified",
    "",
    "- Working-tree edits: unverified",
    "- Baseline checks: not run by the workspace checker",
    "- Test/configuration change review: not evaluated",
    "- Acceptance criteria: not recorded",
    "",
    "A later head does not inherit these results; each revision carries its own evidence.",
  ]
  const body = lines.join("\n")
  return body.length <= MAX_BODY ? body : body.slice(0, MAX_BODY)
}
