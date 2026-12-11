import { createHash } from "node:crypto"
import { parseWorkspaceCheckLocalReceipt, type WorkspaceCheckLocalReceipt } from "./workspace-check"
import { CHECK_UUID } from "./workspace-check-dispatch"
import {
  isWorkspaceOfflineSetup, WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256, WORKSPACE_OFFLINE_SETUP_BUN_VERSION,
  WORKSPACE_OFFLINE_SETUP_PROFILE, type WorkspaceOfflineSetupInputs,
} from "./workspace-offline-setup"

export const WORKSPACE_OFFLINE_SETUP_REPORTS_SEGMENT = "offline-setup-receipts"
export const WORKSPACE_OFFLINE_SETUP_REPORT_MAX_BYTES = 16 * 1024
export const WORKSPACE_OFFLINE_SETUP_REPORT_LIMIT = 10

export function workspaceOfflineSetupEvidence({ manifestSHA256, lockfileSHA256 }:
  Pick<WorkspaceOfflineSetupInputs, "manifestSHA256" | "lockfileSHA256">) {
  return {
    profile: WORKSPACE_OFFLINE_SETUP_PROFILE,
    tool: { name: "bun", version: WORKSPACE_OFFLINE_SETUP_BUN_VERSION },
    manifest: { path: "package.json", sha256: manifestSHA256 },
    lockfile: { path: "bun.lock", sha256: lockfileSHA256 },
    artifactSHA256: WORKSPACE_OFFLINE_SETUP_ARTIFACT_SHA256,
    policy: { network: "disabled", lifecycleHooks: "disabled", filesystem: "disposable" },
  } as const
}

export type WorkspaceOfflineSetupEvidence = ReturnType<typeof workspaceOfflineSetupEvidence>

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

const sha256 = /^[a-f0-9]{64}$/
function invalid(): never { throw new Error("Invalid offline setup report.") }

function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const body = value as Record<string, unknown>
  if (Object.keys(body).length !== names.length || names.some(name => !Object.hasOwn(body, name))) return invalid()
  return body
}

function identifier(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : invalid()
}

function fixedFields(value: unknown, expected: Readonly<Record<string, string>>) {
  const body = fields(value, Object.keys(expected))
  if (Object.entries(expected).some(([key, expectedValue]) => body[key] !== expectedValue)) invalid()
}

function fileDigest(value: unknown, path: string): string {
  const entry = fields(value, ["path", "sha256"])
  if (entry.path !== path) return invalid()
  return identifier(entry.sha256, sha256)
}

function parseEvidence(value: unknown): WorkspaceOfflineSetupEvidence {
  const setup = fields(value, ["profile", "tool", "manifest", "lockfile", "artifactSHA256", "policy"])
  const evidence = workspaceOfflineSetupEvidence({
    manifestSHA256: fileDigest(setup.manifest, "package.json"),
    lockfileSHA256: fileDigest(setup.lockfile, "bun.lock"),
  })
  if (setup.profile !== evidence.profile || setup.artifactSHA256 !== evidence.artifactSHA256) return invalid()
  fixedFields(setup.tool, evidence.tool)
  fixedFields(setup.policy, evidence.policy)
  return evidence
}

export function parseWorkspaceOfflineSetupReport(value: unknown): WorkspaceOfflineSetupReport {
  const report = fields(value, ["collectorID", "receipt", "setup"])
  const receipt = parseWorkspaceCheckLocalReceipt(report.receipt)
  if (!isWorkspaceOfflineSetup(receipt.request.argv) || receipt.machineExecution || "target" in receipt.request) return invalid()
  return { collectorID: identifier(report.collectorID, CHECK_UUID), receipt, setup: parseEvidence(report.setup) }
}

/** The parser normalizes field order before the collector and Worker compute this digest. */
export function workspaceOfflineSetupReportSHA256(report: WorkspaceOfflineSetupReport): string {
  return createHash("sha256").update(JSON.stringify(report)).digest("hex")
}

export function parseWorkspaceOfflineSetupReportAck(value: unknown): WorkspaceOfflineSetupReportAck {
  const ack = fields(value, ["requestID", "reportSHA256", "reportedAt"])
  const reportedAt = ack.reportedAt
  if (typeof reportedAt !== "number" || !Number.isSafeInteger(reportedAt) || reportedAt < 0) return invalid()
  return { requestID: identifier(ack.requestID, CHECK_UUID), reportSHA256: identifier(ack.reportSHA256, sha256), reportedAt }
}

export function parseWorkspaceOfflineSetupRecord(value: unknown): WorkspaceOfflineSetupRecord {
  const record = fields(value, ["schemaVersion", "report", "ack"])
  const report = parseWorkspaceOfflineSetupReport(record.report)
  const ack = parseWorkspaceOfflineSetupReportAck(record.ack)
  if (record.schemaVersion !== 1 || ack.requestID !== report.receipt.request.requestID ||
    ack.reportSHA256 !== workspaceOfflineSetupReportSHA256(report)) return invalid()
  return { schemaVersion: 1, report, ack }
}

function setupComparison(receipt: WorkspaceCheckLocalReceipt, head: { commit: string; tree: string } | null): WorkspaceOfflineSetupReview["comparison"] {
  if (!head) return "unknown"
  return receipt.request.commitOID === head.commit && receipt.treeOID === head.tree ? "matches" : "different"
}

function checkerComparison(receipt: WorkspaceCheckLocalReceipt, pin: WorkspaceOfflineSetupPin | undefined): WorkspaceOfflineSetupReview["checker"] {
  if (!pin) return "unknown"
  return receipt.request.imageID === pin.imageID && receipt.platform === pin.platform ? "matches" : "different"
}

export function workspaceOfflineSetupReview(
  record: WorkspaceOfflineSetupRecord, head: { commit: string; tree: string } | null, pin: WorkspaceOfflineSetupPin | undefined,
): WorkspaceOfflineSetupReview {
  const { receipt, setup } = record.report
  const { outcome, exitCode, cleanupConfirmed, freshness } = receipt
  const comparison = setupComparison(receipt, head)
  const checker = checkerComparison(receipt, pin)
  return {
    requestID: record.ack.requestID, commit: receipt.request.commitOID, tree: receipt.treeOID, imageID: receipt.request.imageID,
    platform: receipt.platform, reportedAt: record.ack.reportedAt, finishedAt: receipt.finishedAt,
    outcome, exitCode, cleanupConfirmed, freshness, provenance: "authenticated_collector", setup, comparison, checker,
    verified: comparison === "matches" && checker === "matches" && outcome === "passed" && exitCode === 0 && cleanupConfirmed &&
      freshness.before === "matched" && freshness.after === "matched",
  }
}
