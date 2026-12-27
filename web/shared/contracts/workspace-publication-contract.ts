import {
  type PublicationReceipt, type PullRequest, type PublicationBlock, invalidPublication,
  PUBLICATION_UUID, PUBLICATION_COMMIT, PUBLICATION_PULL_URL,
} from "../../../src/workspace-publication-fields"

export { isDraftRejectionStatus, DRAFT_REJECTION_RESOLVED, PUBLICATION_UUID } from "../../../src/workspace-publication-fields"

const publicationBlocks = {
  WORKSPACE_BUSY: "Wait for work and settlement to finish, then refresh Review before publishing.",
  GITHUB_CREDENTIAL_UNAVAILABLE: "GitHub publishing is unavailable for this agent. Ask your operator about GitHub access, then refresh Review.",
}

/** Share guidance across passive status and action refusals. Unknown blocks still prevent publishing. */
export function publicationBlockReason(blocked: unknown): string {
  if (typeof blocked === "string" && Object.hasOwn(publicationBlocks, blocked)) return publicationBlocks[blocked as PublicationBlock]
  return "Publishing is unavailable. Refresh Review to check the current status."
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
