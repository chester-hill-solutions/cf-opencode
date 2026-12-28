import { createHash } from "node:crypto"
import { workBackend as backend } from "./blood/api-work"
import { WorkspaceCheckValidationError } from "./workspace-check"
import { WorkspaceRepositoryValidationError, type WorkspaceRepositoryReceipt } from "./workspace-repository"
import type { WorkspaceProjectSetupPackage, WorkspaceProjectSetupProfile } from "./workspace-project-setup"

export const WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT = "checks/project-setup"
export const WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT = "project-setup-receipts"
export const WORKSPACE_PROJECT_SETUP_INTENT_PATH = "/workspace/" + WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT
export const WORKSPACE_PROJECT_SETUP_REPORT_ACTOR_PATH = "/workspace/check-collector/" + WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT
export const WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES = 16 * 1024
export const WORKSPACE_PROJECT_SETUP_TIMEOUT_MS = 120_000

export interface WorkspaceProjectSetupInventory { count: number; sha256: string }
export interface WorkspaceProjectSetupApproval {
  schemaVersion: 1
  profile: WorkspaceProjectSetupProfile
  inputs: { manifestOID: string; lockfileOID: string }
  inventory: WorkspaceProjectSetupInventory
}

type Outcome = "passed" | "failed" | "timeout" | "collector_error" | "not_run" | "cleanup_unknown"
type Freshness = "matched" | "stale" | "unknown"
type Comparison = "matches" | "different" | "unknown"

export interface WorkspaceProjectSetupWorkReceipt {
  requestID: string; approvalSHA256: string; binding: WorkspaceRepositoryReceipt
  commitOID: string; treeOID: string; sourceSHA256: string
  startedAt: number; finishedAt: number; outcome: Outcome; exitCode: number | null; cleanupConfirmed: boolean
  freshness: { before: Freshness; after: Freshness }; inventory: WorkspaceProjectSetupInventory | null
}

export interface WorkspaceProjectSetupReport {
  schemaVersion: 2
  collectorID: string
  approval: WorkspaceProjectSetupApproval
  receipt: WorkspaceProjectSetupWorkReceipt
}

export interface WorkspaceProjectSetupReview {
  requestID: string; commit: string; tree: string; imageID: string; platform: "linux/amd64"
  reportedAt: number; finishedAt: number; outcome: Outcome; exitCode: number | null; cleanupConfirmed: boolean
  freshness: WorkspaceProjectSetupWorkReceipt["freshness"]; provenance: "authenticated_collector"
  profile: {
    repository: string; registry: string; tool: { name: "bun"; version: "1.4.5" }
    manifestSHA256: string; lockfileSHA256: string; cache: WorkspaceProjectSetupProfile["cache"]; inventory: WorkspaceProjectSetupInventory
  }
  comparison: Comparison; approval: Comparison; verified: boolean
}

const invalid = (): never => { throw new Error("Invalid Work project setup evidence.") }
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

function failure(error: string): never {
  if (error === "Workspace check metadata is invalid or unsupported.") throw new WorkspaceCheckValidationError()
  if (error === "Workspace repository metadata is invalid or unsupported.") throw new WorkspaceRepositoryValidationError()
  throw new Error(error)
}

function unwrap<T>(result: { ok: boolean; error?: string; value?: T | null }): T {
  if (!result.ok || result.value === null || result.value === undefined) failure(result.error ?? "Invalid Work project setup evidence.")
  return result.value as T
}

export function sameProjectSetupInventory(left: WorkspaceProjectSetupInventory | null, right: WorkspaceProjectSetupInventory): boolean {
  return backend.sameProjectSetupInventory(left, right)
}

export function workspaceProjectSetupInventory(packages: readonly WorkspaceProjectSetupPackage[]): WorkspaceProjectSetupInventory {
  const rows = packages.map(({ name, version }) => ({ name, version }))
  const result = unwrap(backend.workspaceProjectSetupInventory<{ count: number; rows: Array<{ name: string; version: string }> }>(rows))
  return { count: result.count, sha256: sha256(result.rows) }
}

export function parseWorkspaceProjectSetupApproval(value: unknown): WorkspaceProjectSetupApproval {
  return unwrap(backend.parseWorkspaceProjectSetupApproval<WorkspaceProjectSetupApproval>(value))
}

export function workspaceProjectSetupApprovalSHA256(approval: WorkspaceProjectSetupApproval): string {
  const canonical = unwrap(backend.workspaceProjectSetupApprovalSha256Input(approval))
  return createHash("sha256").update(canonical).digest("hex")
}

export function workspaceProjectSetupArgv(approvalSHA256: string): string[] {
  return unwrap(backend.workspaceProjectSetupArgv<string[]>(approvalSHA256))
}

export function isWorkspaceProjectSetupArgv(argv: string[]): boolean {
  return backend.isWorkspaceProjectSetupArgv(argv)
}

export function parseWorkspaceProjectSetupWorkReceipt(value: unknown): WorkspaceProjectSetupWorkReceipt {
  return unwrap(backend.parseWorkspaceProjectSetupWorkReceipt<WorkspaceProjectSetupWorkReceipt>(value))
}

export function parseWorkspaceProjectSetupReport(value: unknown): WorkspaceProjectSetupReport {
  const report = unwrap(backend.parseWorkspaceProjectSetupReport<WorkspaceProjectSetupReport>(value))
  if (report.receipt.approvalSHA256 !== workspaceProjectSetupApprovalSHA256(report.approval)) return invalid()
  return report
}

export function workspaceProjectSetupReportSHA256(report: WorkspaceProjectSetupReport): string {
  return sha256(parseWorkspaceProjectSetupReport(report))
}

export function workspaceProjectSetupReview(report: WorkspaceProjectSetupReport, reportedAt: number,
  head: { commit: string; tree: string } | null, currentApprovalSHA256: string | undefined): WorkspaceProjectSetupReview {
  return unwrap(backend.workspaceProjectSetupReview<WorkspaceProjectSetupReview>({
    report,
    reportedAt,
    head: head ?? null,
    currentApprovalSHA256: currentApprovalSHA256 ?? null,
  }))
}
