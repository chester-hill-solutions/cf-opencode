/**
 * Publication receipt contract. Validation runs in
 * blood/backend/publication_contract.blood; this module keeps the public types,
 * error class and regular-expression constants.
 */
import { backend } from "./blood/backend"

export type PublicationFailureReason =
  "permission_denied" | "rate_limited" | "unavailable" | "invalid_reference" | "unknown"

export class WorkspacePublicationError extends Error {
  readonly code: "INVALID_PUBLICATION" | "GITHUB_UNAVAILABLE"
  readonly failure?: PublicationFailureReason
  readonly httpStatus?: number
  constructor(code: "INVALID_PUBLICATION" | "GITHUB_UNAVAILABLE", message: string,
    options: { failure?: PublicationFailureReason; status?: number } = {}) {
    super(message)
    this.code = code
    this.name = "WorkspacePublicationError"
    this.failure = options.failure
    this.httpStatus = options.status
  }
}

export type PublicationBlock = "WORKSPACE_BUSY" | "GITHUB_CREDENTIAL_UNAVAILABLE"

export type DraftRejectionStatus = 403 | 422

export function isDraftRejectionStatus(value: unknown): value is DraftRejectionStatus {
  return value === 403 || value === 422
}

export const DRAFT_REJECTION_RESOLVED = "The failed publication attempt ended. The pushed branch remains on GitHub. Refresh Review and approve the exact revision before starting another publication."

/** Share guidance across passive status and action refusals. Unknown blocks still prevent publishing. */
export function publicationBlockReason(blocked: unknown): string {
  return backend.publicationBlockReason(blocked)
}

export interface PullRequest {
  number: number
  url: string
  draft: boolean
}

export interface PublicationReceipt {
  schemaVersion: 1
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  commit: string
  pullRequest: PullRequest
  publishedAt: number
}

export const PUBLICATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const PUBLICATION_COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export const PUBLICATION_PULL_URL = /^https:\/\/github\.com\/\S+$/

export function invalidPublication(): never {
  throw new WorkspacePublicationError("INVALID_PUBLICATION", "Publication metadata is invalid.")
}

/** Map the exported pattern constants onto Blood's bounded pattern set. */
function patternCode(pattern: RegExp | undefined): number {
  if (pattern === undefined) return 0
  if (pattern === PUBLICATION_UUID) return 1
  if (pattern === PUBLICATION_COMMIT) return 2
  if (pattern === PUBLICATION_PULL_URL) return 3
  return -1
}

export function publicationString(value: unknown, pattern?: RegExp): string {
  const code = patternCode(pattern)
  if (code < 0) {
    // A caller-supplied RegExp outside the exported set keeps its original test.
    const text = backend.validatePublicationString(value, 0)
    if (text === undefined || pattern === undefined || !pattern.test(text)) invalidPublication()
    return text
  }
  const result = backend.validatePublicationString(value, code)
  if (result === undefined) invalidPublication()
  return result
}

export function publicationBoolean(value: unknown): boolean {
  const result = backend.validatePublicationBoolean(value)
  if (result < 0) invalidPublication()
  return result === 1
}

export function publicationInteger(value: unknown, minimum: number): number {
  const result = backend.validatePublicationInteger(value, minimum)
  if (Number.isNaN(result)) invalidPublication()
  return result
}

export function parsePublicationReceipt(value: unknown): PublicationReceipt {
  const result = backend.parsePublicationReceipt(value)
  if (!result.ok) invalidPublication()
  return {
    schemaVersion: 1,
    requestID: result.receipt.requestID,
    repository: result.receipt.repository,
    branch: result.receipt.branch,
    baseBranch: result.receipt.baseBranch,
    commit: result.receipt.commit,
    pullRequest: {
      number: result.receipt.pullRequest.number,
      url: result.receipt.pullRequest.url,
      draft: result.receipt.pullRequest.draft,
    },
    publishedAt: result.receipt.publishedAt,
  }
}
