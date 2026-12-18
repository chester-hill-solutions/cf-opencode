import {
  invalidPublication as invalid, PUBLICATION_COMMIT as COMMIT, PUBLICATION_PULL_URL as PULL_URL,
  PUBLICATION_UUID as UUID, publicationInteger as integerField, publicationString as stringField,
  WorkspacePublicationError, type PublicationFailureReason, type PullRequest,
} from "./workspace-publication-contract"
import { parseWorkspaceCheckArgv } from "./workspace-check"

/**
 * Durable review evidence bound to one publication revision.
 *
 * The record is composed once from server-retained checks at the exact
 * commit and tree, then delivered to the pull request as one marked comment.
 * Retries update the same comment instead of forking evidence. A later head
 * keeps its own record; this evidence never claims results for a different
 * revision.
 */

export type ReviewEvidenceDelivery = "pending" | "delivered" | "failed"
export type ReviewEvidenceState = ReviewEvidenceDelivery | "disabled"
export type ReviewEvidenceFailureReason = PublicationFailureReason
export type ReviewEvidenceCheckStatus = "requested" | "exported" | "queued" | "claimed" | "completed"
export type ReviewEvidenceCheckOutcome =
  "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown"
export type ReviewEvidenceCleanup = "confirmed" | "reconciled" | "unconfirmed"

export interface ReviewEvidenceCapability {
  enabled: boolean
  login: string
}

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
  schemaVersion: 2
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
  failureReason: ReviewEvidenceFailureReason | null
  commentID: number | null
  commentURL: string | null
  attempts: number
  updatedAt: number
}

export interface ReviewEvidenceSummary {
  state: ReviewEvidenceState
  commit: string
  tree: string
  commentURL: string | null
  reason?: ReviewEvidenceFailureReason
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
const STATES: readonly ReviewEvidenceState[] = ["pending", "delivered", "failed", "disabled"]
export const REVIEW_EVIDENCE_FAILURE_REASONS = ["permission_denied", "rate_limited", "unavailable", "invalid_reference", "unknown"] as const
const FAILURES: readonly ReviewEvidenceFailureReason[] = REVIEW_EVIDENCE_FAILURE_REASONS
const MAX_CHECKS = 64
const MAX_SHOWN_CHECKS = 20
const MAX_BODY = 12000
const MAX_ARGV_CELL = 240
const MAX_ARG_CHARS = 2048
const MAX_ARGV_BYTES = 8192
const UTF8 = new TextEncoder()

/** One comment per publication request and commit; a retry updates this record. */
export function reviewEvidenceMarker(requestID: string, commit: string): string {
  return `<!-- aboiteau-review-evidence:${stringField(requestID, UUID)}:${stringField(commit, COMMIT)} -->`
}

/** Canonical exact-revision marker so a republished revision updates one comment. */
export function reviewEvidenceRevisionMarker(base: string, commit: string, tree: string): string {
  return `<!-- aboiteau-review-evidence-revision:${stringField(base, COMMIT)}:${stringField(commit, COMMIT)}:${stringField(tree, COMMIT)} -->`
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
  let argv: string[] | undefined
  try {
    argv = boundedReviewEvidenceArgv(parseWorkspaceCheckArgv(body.argv))
  } catch { argv = undefined }
  if (!argv) invalid()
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

const RECORD_KEYS_V1 = ["schemaVersion", "requestID", "repository", "branch", "baseBranch", "base", "commit",
  "tree", "pullRequest", "publishedAt", "checksState", "checks", "delivery", "commentID", "commentURL",
  "attempts", "updatedAt"] as const
const RECORD_KEYS_V2 = [...RECORD_KEYS_V1, "failureReason"] as const

function recordFields(value: unknown): { body: Record<string, unknown>; version: 1 | 2 } {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const body = value as Record<string, unknown>
  if (body.schemaVersion !== 1 && body.schemaVersion !== 2) invalid()
  const keys = body.schemaVersion === 1 ? RECORD_KEYS_V1 : RECORD_KEYS_V2
  if (Object.keys(body).length !== keys.length || keys.some((key) => !Object.hasOwn(body, key))) invalid()
  return { body, version: body.schemaVersion }
}

export function parseReviewEvidenceRecord(value: unknown): ReviewEvidenceRecord {
  const { body, version } = recordFields(value)
  if (!Array.isArray(body.checks) || body.checks.length > MAX_CHECKS) invalid()
  const attempts = integerField(body.attempts, 0)
  if (attempts > 10000) invalid()
  const checksState = enumValue(body.checksState, ["available", "unavailable"] as const)
  const delivery = enumValue(body.delivery, DELIVERIES)
  const failureReason = version === 1 ? null : nullableEnum(body.failureReason, FAILURES)
  if (failureReason !== null && delivery !== "failed") invalid()
  return {
    schemaVersion: 2,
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
    delivery,
    failureReason,
    commentID: body.commentID === null ? null : integerField(body.commentID, 1),
    commentURL: body.commentURL === null ? null : stringField(body.commentURL, PULL_URL),
    attempts,
    updatedAt: integerField(body.updatedAt, 0),
  }
}

const HIDDEN_CODE_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x200b, 0x200f],
  [0x202a, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff],
]
const URL_PATTERN = /\bhttps?:\/\/[^\s]+/gi
const QUOTED_DOUBLE_PATH = /"(?:(?:~\/|[A-Za-z]:[\\/]|\/(?![\s/]))[^"]*)"|'(?:(?:~\/|[A-Za-z]:[\\/]|\/(?![\s/]))[^']*)'/g
const UNC_PATH = /(?<![\\])\\\\[A-Za-z0-9._-]+\\[^"'\n]*|(?<![:/])\/\/[A-Za-z0-9._-]+\/[^\s"']*/g
const FLAG_PATH = /(^|[\s(=,])(-[A-Za-z]+)\/(?![\s/])[^\s"']*/g
const POSIX_FULL_PATH = /(^|[=\s])\/(?![\s/])[^"'\n]*/g
const WINDOWS_FULL_PATH = /(^|[=\s])[A-Za-z]:[\\/][^"'\n]*/g
const POSIX_HOME_PATH = /(?<![/])~[A-Za-z0-9._-]*\/[^\s"']*/g
const WINDOWS_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"']*/g
const POSIX_PATH = /(?<![\w./-])\/(?![\s/])[^\s"']*/g
const ASSIGNMENT = /\b([A-Za-z_][A-Za-z0-9_]{1,63})=(?:"[^"]*"|'[^']*'|\S+)/g
const AUTH_HEADER = /\b((?:Proxy-)?Authorization|X-Api-Key|X-Auth-Token|Api-Key)\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token|Digest|Negotiate|OAuth|Bot|ApiKey)\s+)?[A-Za-z0-9._~+/=-]{8,}["']?/gi
const AUTH_SCHEME = /\b(Bearer|Basic|Token|Digest|Negotiate|OAuth|Bot)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const SECRET_TOKEN = /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g
const LONG_OPAQUE = /\b[A-Za-z0-9+/=_-]{32,}\b/g

function stripHiddenCharacters(value: string): string {
  let cleaned = ""
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    cleaned += HIDDEN_CODE_RANGES.some(([minimum, maximum]) => code >= minimum && code <= maximum) ? " " : character
  }
  return cleaned
}

function redactedUrl(raw: string): string {
  try {
    const url = new URL(raw)
    const path = url.pathname && url.pathname !== "/" ? url.pathname : ""
    const hidden = url.username || url.password || url.search || url.hash
    return `${url.protocol}//${url.host}${path}${hidden ? "<redacted>" : ""}`
  } catch { return "<redacted>" }
}

/** Remove secrets, local paths, URL credentials and control characters before publication. */
export function redactReviewEvidenceText(value: string): string {
  let text = stripHiddenCharacters(value)
  text = text.replace(URL_PATTERN, (match) => redactedUrl(match))
  text = text.replace(QUOTED_DOUBLE_PATH, "<path>")
  text = text.replace(UNC_PATH, "<path>")
  text = text.replace(FLAG_PATH, "$1$2<path>")
  text = text.replace(POSIX_FULL_PATH, "$1<path>")
  text = text.replace(WINDOWS_FULL_PATH, "$1<path>")
  text = text.replace(POSIX_HOME_PATH, "<path>")
  text = text.replace(WINDOWS_PATH, "<path>").replace(POSIX_PATH, "<path>")
  text = text.replace(ASSIGNMENT, "$1=<redacted>")
  text = text.replace(AUTH_HEADER, "$1: <redacted>")
  text = text.replace(AUTH_SCHEME, "$1 <redacted>")
  text = text.replace(SECRET_TOKEN, "<redacted>")
  return text.replace(LONG_OPAQUE, "<redacted>").replaceAll(/\s+/g, " ").trim()
}

function redactedArgument(value: string): string {
  const redacted = redactReviewEvidenceText(value)
  return redacted.length ? redacted : "<redacted>"
}

function utf8Length(value: string): number {
  return UTF8.encode(value).length
}

function clipArgument(value: string, maxChars: number, maxBytes: number): string {
  if (value.length <= maxChars && utf8Length(value) <= maxBytes) return value
  let clipped = ""
  let chars = 0
  let bytes = 0
  for (const character of value) {
    const characterBytes = utf8Length(character)
    if (chars + character.length > maxChars || bytes + characterBytes > maxBytes) break
    clipped += character
    chars += character.length
    bytes += characterBytes
  }
  return clipped
}

/** Redact and deterministically bound argv within the retained-check parser limits. */
function boundedReviewEvidenceArgv(argv: readonly string[]): string[] | undefined {
  if (argv.length === 0 || argv.length > MAX_CHECKS) return undefined
  const bounded: string[] = []
  let usedBytes = 0
  for (const argument of argv) {
    const remaining = MAX_ARGV_BYTES - usedBytes
    if (remaining <= 0) break
    const clipped = clipArgument(redactedArgument(argument), MAX_ARG_CHARS, Math.min(MAX_ARG_CHARS, remaining))
    if (!clipped) continue
    if (bounded.length === 0 && clipped.startsWith("-")) return undefined
    bounded.push(clipped)
    usedBytes += utf8Length(clipped)
  }
  return bounded.length > 0 ? bounded : undefined
}

/** Compose the pending record once; parsing it keeps one validation path. */
export function composeReviewEvidence(input: ReviewEvidenceComposition): ReviewEvidenceRecord {
  const checks: ReviewEvidenceCheck[] = []
  for (const check of input.checks.slice(0, MAX_CHECKS)) {
    const argv = boundedReviewEvidenceArgv(check.argv)
    if (argv) checks.push({ ...check, argv })
  }
  return parseReviewEvidenceRecord({
    schemaVersion: 2,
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
    checks,
    delivery: "pending",
    failureReason: null,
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
    ...(record.delivery === "failed" && record.failureReason ? { reason: record.failureReason } : {}),
  }
}

const SUMMARY_KEYS = ["state", "commit", "tree", "commentURL"]
const SUMMARY_OPTIONAL_KEYS = [...SUMMARY_KEYS, "reason"]

function summaryFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid()
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !SUMMARY_OPTIONAL_KEYS.includes(key))) invalid()
  for (const key of SUMMARY_KEYS) if (!Object.hasOwn(record, key)) invalid()
  return record
}

function summaryCommentURL(record: Record<string, unknown>, state: ReviewEvidenceState): string | null {
  if (state === "delivered") return stringField(record.commentURL, PULL_URL)
  if (record.commentURL !== null) invalid()
  return null
}

function summaryReason(record: Record<string, unknown>, state: ReviewEvidenceState): ReviewEvidenceFailureReason | undefined {
  if (!Object.hasOwn(record, "reason")) return undefined
  if (state !== "failed") invalid()
  return enumValue(record.reason, FAILURES)
}

export function parseReviewEvidenceSummary(value: unknown): ReviewEvidenceSummary {
  const record = summaryFields(value)
  const state = enumValue(record.state, STATES)
  const commit = stringField(record.commit, COMMIT)
  const tree = stringField(record.tree, COMMIT)
  const commentURL = summaryCommentURL(record, state)
  const reason = summaryReason(record, state)
  return { state, commit, tree, commentURL, ...(reason ? { reason } : {}) }
}

export function classifyReviewEvidenceFailure(error: unknown): ReviewEvidenceFailureReason {
  if (error instanceof WorkspacePublicationError) {
    if (error.failure) return error.failure
    return error.code === "INVALID_PUBLICATION" ? "invalid_reference" : "unavailable"
  }
  return "unavailable"
}

export function reviewEvidenceFailureGuidance(reason: ReviewEvidenceFailureReason | null | undefined): string {
  switch (reason) {
    case "permission_denied":
      return "GitHub refused the evidence comment. Use a code and publish token with Issues: Read and write or Pull requests: Read and write for this repository, then retry."
    case "rate_limited":
      return "GitHub rate limit reached. Wait before retrying the review evidence."
    case "unavailable":
      return "GitHub was unavailable or timed out. Retry the review evidence; the same comment is updated."
    case "invalid_reference":
      return "The pull request or evidence comment could not be verified. Check the pull request before retrying."
    default:
      return "Review evidence could not be delivered. Check the pull request and retry."
  }
}

function neutralizeMention(value: string): string {
  return value.replaceAll("@", "@\u200b")
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max) + "..."
}

function mdText(value: string): string {
  return neutralizeMention(value.replaceAll(/\s+/g, " ").replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("|", "\\|")
    .replaceAll("<", "\\<").replaceAll(">", "\\>").replaceAll("[", "\\[").replaceAll("]", "\\]"))
}

function mdField(value: string, max = 300): string {
  return mdText(clip(redactReviewEvidenceText(value), max))
}

const SAFE_REPOSITORY = /^https:\/\/github\.com\/[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

function safeMdField(value: string, max = 300): string {
  return SAFE_REPOSITORY.test(value) ? mdText(clip(value, max)) : mdField(value, max)
}

function codeSpan(value: string, max = 200): string {
  return `\`${neutralizeMention(clip(redactReviewEvidenceText(value), max).replaceAll("|", "\\|").replaceAll("`", "'"))}\``
}

function hexSpan(value: string): string {
  return COMMIT.test(value) ? `\`${value}\`` : codeSpan(value)
}

function safeCodeSpan(value: string, max = 200): string {
  if (!SAFE_REF.test(value)) return codeSpan(value, max)
  return `\`${neutralizeMention(clip(value, max).replaceAll("|", "\\|").replaceAll("`", "'"))}\``
}

function codeCell(argv: string[]): string {
  const redacted = argv.map(redactedArgument).join(" ")
  const flat = neutralizeMention(redacted.replaceAll("|", "\\|").replaceAll("`", "'")).slice(0, MAX_ARGV_CELL)
  return `\`${flat}\``
}

function instant(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "not recorded" : new Date(value).toISOString()
}

function provenanceLabel(provenance: string | null): string {
  if (provenance === "local_operator") return "local checker"
  return provenance === null ? "unknown" : mdField(provenance, 64)
}

function checkRow(check: ReviewEvidenceCheck): string {
  const result = check.outcome ?? check.status
  const exit = check.exitCode === null ? "—" : String(check.exitCode)
  const cleanup = check.cleanup ?? "unrecorded"
  return `| ${codeCell(check.argv)} (${check.requestID.slice(0, 8)}) | ${result} | ${exit} | ${instant(check.finishedAt)} | ${provenanceLabel(check.provenance)} | ${cleanup} |`
}

function headerLines(record: ReviewEvidenceRecord): string[] {
  const { pullRequest: pull } = record
  return [
    reviewEvidenceMarker(record.requestID, record.commit),
    reviewEvidenceRevisionMarker(record.base, record.commit, record.tree),
    "",
    "## Aboiteau review evidence",
    "",
    "Bound to the exact revision below. Results do not carry over to a later head.",
    "",
    `- Repository: ${safeMdField(record.repository)}`,
    `- Branch: ${safeCodeSpan(record.branch)}`,
    `- Base: ${safeCodeSpan(record.baseBranch)} at ${hexSpan(record.base)}`,
    `- Head commit: ${hexSpan(record.commit)}`,
    `- Tree: ${hexSpan(record.tree)}`,
    `- Pull request: [#${pull.number}](${pull.url}) · [Files changed](${pull.url}/files)`,
    `- Publication request: \`${record.requestID}\``,
    `- Published: ${instant(record.publishedAt)}`,
  ]
}

function checksSection(record: ReviewEvidenceRecord, shownCount: number): string[] {
  if (record.checksState === "unavailable") {
    return ["Retained check records were unavailable when this evidence was composed. Treat this revision as unverified."]
  }
  if (record.checks.length === 0) {
    return ["No retained check matches this commit and tree. This revision is unverified by retained checks."]
  }
  const shown = record.checks.slice(0, Math.min(shownCount, MAX_SHOWN_CHECKS)).map(checkRow)
  const lines = ["| Check | Result | Exit | Recorded | Provenance | Cleanup |", "| --- | --- | --- | --- | --- | --- |", ...shown]
  if (record.checks.length > shown.length) lines.push("", `_${record.checks.length - shown.length} more retained checks are listed in Work._`)
  return lines
}

function footerLines(): string[] {
  return [
    "",
    "### Not verified",
    "",
    "- Working-tree edits: unverified",
    "- Baseline checks: not run by the workspace checker",
    "- Test/configuration change review: not evaluated",
    "- Acceptance criteria: not recorded",
    "",
    "Command arguments are redacted before publication. Local paths, credentials and secret-like values are removed.",
    "A later head does not inherit these results; each revision carries its own evidence.",
  ]
}

function renderComment(record: ReviewEvidenceRecord, shownCount: number): string {
  return [
    ...headerLines(record),
    "",
    "### Checks at this revision",
    "",
    ...checksSection(record, shownCount),
    ...footerLines(),
  ].join("\n")
}

/** Render the pull-request comment body for one bound revision without splitting marker or footer. */
export function formatReviewEvidenceComment(record: ReviewEvidenceRecord): string {
  let shown = Math.min(record.checks.length, MAX_SHOWN_CHECKS)
  let body = renderComment(record, shown)
  while (body.length > MAX_BODY && shown > 0) {
    shown -= 1
    body = renderComment(record, shown)
  }
  if (body.length <= MAX_BODY) return body
  return [
    reviewEvidenceMarker(record.requestID, record.commit),
    reviewEvidenceRevisionMarker(record.base, record.commit, record.tree),
    "",
    "## Aboiteau review evidence",
    "",
    "Bound to the exact revision below. Results do not carry over to a later head.",
    "",
    `- Head commit: \`${record.commit}\``,
    `- Tree: \`${record.tree}\``,
    `- Publication request: \`${record.requestID}\``,
    "",
    "This summary exceeded the comment size limit. Open Review in Work for the full retained checks.",
    ...footerLines(),
  ].join("\n")
}
