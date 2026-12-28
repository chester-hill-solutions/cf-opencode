import { workspacePreflightBackend as backend } from "./blood/api-workspace-preflight"
import type { HARNESS_FEEDBACK_REPORT_PATH } from "./harness-feedback-contract"

/** Bound worker configuration for the reporting tool; null when inspection cannot evaluate it. */
export interface WorkspacePreflightFeedback {
  reporting: "available" | "unavailable"
  reason: "enabled" | "not_opted_in" | "configuration_incomplete"
  supervisor: {
    path: typeof HARNESS_FEEDBACK_REPORT_PATH
    receipts: { created: "issue.url"; unconfirmed: "reference" }
  } | null
  optIn: {
    variable: "HARNESS_FEEDBACK_REPORTERS"
    conversationKey: string
    missing: string[]
  } | null
}

export interface WorkspacePreflight {
  schemaVersion: 1
  mode: "read_only"
  status: "blocked" | "needs_verification"
  repository: { kind: "git" | "none" | "unavailable"; head: string | null; branch: string | null; dirty: boolean | null }
  tools: Array<{ name: string; available: boolean }>
  project: { packageManager: "bun" | "npm" | "pnpm" | "yarn" | null; manifests: string[]; scripts: string[]; guidance: string[]; dependencies: "present" | "missing" | "unknown" }
  suggestions: Array<{ purpose: "setup" | "check"; argv: string[]; requiresApproval: true }>
  findings: Array<{ code: string; severity: "blocker" | "warning" | "info"; message: string }>
  verification: { setup: "not_run"; checks: "not_run" }
  feedback: WorkspacePreflightFeedback | null
}

/** Validation and projection run in blood/backend/workspace_preflight.blood. */
export function parseWorkspacePreflight(value: unknown): WorkspacePreflight {
  const result = backend.parseWorkspacePreflight<WorkspacePreflight>(value)
  if (!result.ok || result.value === null) throw new Error(result.error)
  return result.value
}
