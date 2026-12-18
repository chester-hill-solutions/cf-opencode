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

export type DraftRejectionStatus = 403 | 422

export function isDraftRejectionStatus(value: unknown): value is DraftRejectionStatus {
  return value === 403 || value === 422
}

export const DRAFT_REJECTION_RESOLVED = "The failed publication attempt ended. The pushed branch remains on GitHub. Refresh Review and approve the exact revision before starting another publication."

const publicationBlocks = {
  WORKSPACE_BUSY: "Wait for work and settlement to finish, then refresh Review before publishing.",
  GITHUB_CREDENTIAL_UNAVAILABLE: "GitHub publishing is unavailable for this agent. Ask your operator about GitHub access, then refresh Review.",
}
export type PublicationBlock = keyof typeof publicationBlocks

/** Share guidance across passive status and action refusals. Unknown blocks still prevent publishing. */
export function publicationBlockReason(blocked: unknown): string {
  if (typeof blocked === "string" && Object.hasOwn(publicationBlocks, blocked)) return publicationBlocks[blocked as PublicationBlock]
  return "Publishing is unavailable. Refresh Review to check the current status."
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

export function publicationString(value: unknown, pattern?: RegExp): string {
  if (typeof value !== "string" || (pattern !== undefined && !pattern.test(value))) invalidPublication()
  return value
}

export function publicationBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalidPublication()
  return value
}

export function publicationInteger(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) invalidPublication()
  return value
}

function pullRequestReceipt(value: unknown): PullRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidPublication()
  const body = value as Record<string, unknown>
  return { number: publicationInteger(body.number, 1), url: publicationString(body.url, PUBLICATION_PULL_URL), draft: publicationBoolean(body.draft) }
}

export function parsePublicationReceipt(value: unknown): PublicationReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidPublication()
  const body = value as Record<string, unknown>
  if (body.schemaVersion !== 1) invalidPublication()
  return {
    schemaVersion: 1,
    requestID: publicationString(body.requestID, PUBLICATION_UUID),
    repository: publicationString(body.repository),
    branch: publicationString(body.branch),
    baseBranch: publicationString(body.baseBranch),
    commit: publicationString(body.commit, PUBLICATION_COMMIT),
    pullRequest: pullRequestReceipt(body.pullRequest),
    publishedAt: publicationInteger(body.publishedAt, 0),
  }
}
