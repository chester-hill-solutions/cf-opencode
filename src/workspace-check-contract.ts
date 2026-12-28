export interface WorkspaceCheckRequest {
  requestID: string
  expectedBindingID: string
  commitOID: string
  argv: string[]
  imageID: string
  timeoutMs: number
  target?: "bound_base"
  /** Local Docker only: a bounded regular file from the verified snapshot. */
  stdinPath?: string
}

/** Requested execution is immutable. Server records never claim that it ran. */
export const DEFAULT_WORKSPACE_CHECK_ARGV = ["bun", "--no-env-file", "--no-install", "test"] as const

export const CHECK_OUTCOMES = ["passed", "failed", "timeout", "cancelled", "oom", "collector_error", "not_run", "cleanup_unknown"] as const

export class WorkspaceCheckValidationError extends Error {
  readonly code = "INVALID_WORKSPACE_CHECK"
  constructor() { super("Workspace check metadata is invalid or unsupported."); this.name = "WorkspaceCheckValidationError" }
}

export function invalid(): never { throw new WorkspaceCheckValidationError() }

export function localStdinPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 240 ||
    !value.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== "..")) return invalid()
  return value
}

/** Remote intents and grants keep their existing strict request shape. */
export function readLocalCheckRequest(value: unknown, parseWorkspaceCheckRequest: (input: unknown) => WorkspaceCheckRequest): WorkspaceCheckRequest {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "stdinPath")) return parseWorkspaceCheckRequest(value)
  const { stdinPath, ...request } = value as Record<string, unknown>
  return { ...parseWorkspaceCheckRequest(request), stdinPath: localStdinPath(stdinPath) }
}
