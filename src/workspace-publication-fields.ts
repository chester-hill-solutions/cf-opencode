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

export { uuid as PUBLICATION_UUID } from "./workspace-fields"
export const PUBLICATION_COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export const PUBLICATION_PULL_URL = /^https:\/\/github\.com\/\S+$/

export function invalidPublication(): never {
  throw new WorkspacePublicationError("INVALID_PUBLICATION", "Publication metadata is invalid.")
}
