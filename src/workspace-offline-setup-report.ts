import { createHash } from "node:crypto"
import { workBackend as backend } from "./blood/api-work"
import { WorkspaceCheckValidationError, type WorkspaceCheckLocalReceipt } from "./workspace-check"
import {
  WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256, WORKSPACE_OFFLINE_SETUP_BUN_VERSION,
  WORKSPACE_OFFLINE_SETUP_PROFILE, type WorkspaceOfflineSetupInputs,
} from "./workspace-offline-setup"

export const WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT = "offline-setup-receipts"
export const WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES = 16 * 1024
export const WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT = 10

export type WorkspaceOfflineSetupEvidence = {
  readonly profile: typeof WORKSPACE_OFFLINE_SETUP_PROFILE
  readonly tool: { readonly name: "bun"; readonly version: typeof WORKSPACE_OFFLINE_SETUP_BUN_VERSION }
  readonly manifest: { readonly path: "package.json"; readonly sha256: string }
  readonly lockfile: { readonly path: "bun.lock"; readonly sha256: string }
  readonly artifactSHA256: typeof WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256
  readonly policy: { readonly network: "disabled"; readonly lifecycleHooks: "disabled"; readonly filesystem: "disposable" }
}

export function workspaceOfflineSetupEvidence({ manifestSHA256, lockfileSHA256 }:
  Pick<WorkspaceOfflineSetupInputs, "manifestSHA256" | "lockfileSHA256">): WorkspaceOfflineSetupEvidence {
  return unwrap(backend.workspaceOfflineSetupEvidence<WorkspaceOfflineSetupEvidence>({ manifestSHA256, lockfileSHA256 }))
}

export interface WorkspaceOfflineSetupReport {
  collectorID: string
  receipt: WorkspaceCheckLocalReceipt
  setup: WorkspaceOfflineSetupEvidence
}

export interface WorkspaceOfflineSetupReportAck {
  requestID: string
  reportSHA256: string
  reportedAt: number
}

export interface WorkspaceOfflineSetupRecord {
  schemaVersion: 1
  report: WorkspaceOfflineSetupReport
  ack: WorkspaceOfflineSetupReportAck
}

export interface WorkspaceOfflineSetupPin {
  imageID: string
  platform: string
}

export interface WorkspaceOfflineSetupReview {
  requestID: string
  commit: string
  tree: string
  imageID: string
  platform: string
  reportedAt: number
  finishedAt: number
  outcome: WorkspaceCheckLocalReceipt["outcome"]
  exitCode: WorkspaceCheckLocalReceipt["exitCode"]
  cleanupConfirmed: boolean
  freshness: WorkspaceCheckLocalReceipt["freshness"]
  provenance: "authenticated_collector"
  setup: WorkspaceOfflineSetupEvidence
  comparison: "matches" | "different" | "unknown"
  checker: "matches" | "different" | "unknown"
  verified: boolean
}

const invalid = (): never => { throw new Error("Invalid offline setup report.") }

function unwrap<T>(result: { ok: boolean; error?: string; value?: T | null }): T {
  if (!result.ok || result.value === null || result.value === undefined) {
    const error = result.error ?? "Invalid offline setup report."
    if (error === "Workspace check metadata is invalid or unsupported.") throw new WorkspaceCheckValidationError()
    throw new Error(error)
  }
  return result.value
}

export function parseWorkspaceOfflineSetupReport(value: unknown): WorkspaceOfflineSetupReport {
  return unwrap(backend.parseWorkspaceOfflineSetupReport<WorkspaceOfflineSetupReport>(value))
}

/** The parser normalizes field order before the collector and Worker compute this digest. */
export function workspaceOfflineSetupReportSHA256(report: WorkspaceOfflineSetupReport): string {
  return createHash("sha256").update(JSON.stringify(report)).digest("hex")
}

export function parseWorkspaceOfflineSetupReportAck(value: unknown): WorkspaceOfflineSetupReportAck {
  return unwrap(backend.parseWorkspaceOfflineSetupReportAck<WorkspaceOfflineSetupReportAck>(value))
}

export function parseWorkspaceOfflineSetupRecord(value: unknown): WorkspaceOfflineSetupRecord {
  const record = unwrap(backend.parseWorkspaceOfflineSetupRecord<WorkspaceOfflineSetupRecord>(value))
  if (record.ack.reportSHA256 !== workspaceOfflineSetupReportSHA256(record.report)) return invalid()
  return record
}

export function workspaceOfflineSetupReview(
  record: WorkspaceOfflineSetupRecord, head: { commit: string; tree: string } | null, pin: WorkspaceOfflineSetupPin | undefined,
): WorkspaceOfflineSetupReview {
  return unwrap(backend.workspaceOfflineSetupReview<WorkspaceOfflineSetupReview>({
    record,
    head: head ?? null,
    pin: pin ?? null,
  }))
}
