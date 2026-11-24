export const REPOSITORY_INSPECTION = "repository_inspection"
export const ALLOW_REPOSITORY_INSPECTION = "allow_repository_inspection"
export const USE_REPOSITORY_TOOLS = "use_repository_tools"
export const REPOSITORY_INSPECTION_OPERATIONS = ["read", "list", "search"] as const
export type RepositoryInspectionOperation = typeof REPOSITORY_INSPECTION_OPERATIONS[number]

export function repositoryInspectionPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 512 || /[\\\p{Cc}\p{Cf}]/u.test(value)) return undefined
  if (value === ".") return value
  const parts = value.split("/")
  if (parts.some(protectedPart)) return undefined
  return value
}

function protectedPart(part: string): boolean {
  return !part || part === "." || part === ".." || /^(?:\.git|\.ssh|\.stow|\.state|node_modules)$/i.test(part) || /^\.env/i.test(part)
}

export interface RepositoryPermissionSummary {
  id: string
  action: string
  resources: string[]
  sessionID?: string
  metadata?: Record<string, unknown>
}

export interface RepositoryInspectionUse {
  requestID: string
  path: string
  operation: RepositoryInspectionOperation
  authorizedAt: number
  acknowledgedAt?: number
}

export interface RepositoryInspectionGrant {
  bindingID: string
  sessionID: string
  grantedAt: number
  expiresAt: number
  uses: RepositoryInspectionUse[]
}

export function repositoryInspectionRequest(request: RepositoryPermissionSummary) {
  if (request.action !== REPOSITORY_INSPECTION || request.resources.length !== 1) return undefined
  const path = repositoryInspectionPath(request.resources[0])
  const operation = REPOSITORY_INSPECTION_OPERATIONS.find(item => item === request.metadata?.operation)
  return path && operation ? { path, operation } : undefined
}
