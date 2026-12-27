/**
 * Repository inspection request parsing. Path safety and the permission
 * summary check run in blood/backend/repository_inspection.blood.
 */
import { policyBackend as backend } from "./blood/api-policy.js"

export const REPOSITORY_INSPECTION = "repository_inspection"
export const ALLOW_REPOSITORY_INSPECTION = "allow_repository_inspection"
export const USE_REPOSITORY_TOOLS = "use_repository_tools"
export const REPOSITORY_INSPECTION_OPERATIONS = ["read", "list", "search"] as const
export type RepositoryInspectionOperation = typeof REPOSITORY_INSPECTION_OPERATIONS[number]

export function repositoryInspectionPath(value: unknown): string | undefined {
  return backend.repositoryInspectionPath(value)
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

function inspectionOperation(value: string): RepositoryInspectionOperation | undefined {
  return value === "read" || value === "list" || value === "search" ? value : undefined
}

export function repositoryInspectionRequest(request: RepositoryPermissionSummary) {
  const result = backend.repositoryInspectionRequest(request)
  if (!result.ok) return undefined
  const operation = inspectionOperation(result.operation)
  return operation === undefined ? undefined : { path: result.path, operation }
}
