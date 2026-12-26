import { parseWorkspaceRepositoryURL } from "./workspace-repository"

export const githubConnectionPath = "/api/agent/connections/github"
export const githubStartPath = githubConnectionPath + "/start"
export const githubCallbackPath = githubConnectionPath + "/callback"
export const githubCodePath = githubConnectionPath + "/code"
export type GithubConnection = {
  revision: string
  connection: { login: string; resource: string; expiresAt?: number } | null
  app?: { installURL: string }
  inspectionApprovals?: true
  /** Owner history and revoke stay visible while the operator has paused new inspection activity. */
  inspectionPaused?: true
}
export type GithubCodeConnection = {
  revision: string
  connection: { login: string; resource: string; verifiedAt: number } | null
  /** Owner opt-in for revision-bound PR evidence comments. Defaults off. */
  reviewEvidence: boolean
}

const revisionPattern = /^(?:initial|[a-f0-9-]{36})$/
const loginPattern = /^[a-z0-9][a-z0-9_-]{0,38}$/i

/** Canonical owner/name used by the connection metadata and exact-repository use checks. */
export function githubCodeResource(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  try {
    const url = parseWorkspaceRepositoryURL(value.startsWith("https://") ? value : "https://github.com/" + value)
    const resource = url.slice("https://github.com/".length)
    return resource.includes("/") ? resource : undefined
  } catch { return undefined }
}

function validCodeConnection(connection: unknown): connection is NonNullable<GithubCodeConnection["connection"]> {
  if (!connection || typeof connection !== "object" || Array.isArray(connection)) return false
  const value = connection as Record<string, unknown>
  if (Object.keys(value).length !== 3) return false
  const resource = githubCodeResource(value.resource)
  return typeof value.login === "string" && loginPattern.test(value.login) &&
    resource === value.resource && typeof value.verifiedAt === "number" &&
    Number.isSafeInteger(value.verifiedAt) && value.verifiedAt > 0
}

function storedReviewEvidence(record: Record<string, unknown>): boolean | null {
  const keys = Object.keys(record)
  const hasEvidence = Object.hasOwn(record, "reviewEvidence")
  if (![2, 3].includes(keys.length) || hasEvidence !== (keys.length === 3)) return null
  if (!hasEvidence) return false
  return typeof record.reviewEvidence === "boolean" ? record.reviewEvidence : null
}

/** Parse stored code-connection metadata; legacy records without opt-in load as off. */
export function parseGithubCodeConnection(value: unknown): GithubCodeConnection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const reviewEvidence = storedReviewEvidence(record)
  if (reviewEvidence === null || typeof record.revision !== "string" || !revisionPattern.test(record.revision)) return undefined
  if (record.connection === null) return { revision: record.revision, connection: null, reviewEvidence }
  if (!validCodeConnection(record.connection)) return undefined
  return { revision: record.revision, connection: { ...record.connection }, reviewEvidence }
}
