import { createHash } from "node:crypto"
import { CHECK_UUID } from "./workspace-check-dispatch"
import { workspaceCheckRecord as fields, workspaceCheckString as string, workspaceCheckInteger as integer } from "./workspace-check"
import { parseWorkspaceProjectSetupProfile, WORKSPACE_PROJECT_SETUP_LIMITS, type WorkspaceProjectSetupPackage, type WorkspaceProjectSetupProfile } from "./workspace-project-setup"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"

export const WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT = "checks/project-setup"
export const WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT = "project-setup-receipts"
export const WORKSPACE_PROJECT_SETUP_INTENT_PATH = "/workspace/" + WORKSPACE_PROJECT_SETUP_INTENTS_SEGMENT
export const WORKSPACE_PROJECT_SETUP_REPORT_ACTOR_PATH = "/workspace/check-collector/" + WORKSPACE_PROJECT_SETUP_REPORTS_SEGMENT
export const WORKSPACE_PROJECT_SETUP_REPORT_MAX_BYTES = 16 * 1024
export const WORKSPACE_PROJECT_SETUP_TIMEOUT_MS = 120_000
const sourceMarker = "aboiteau-project-setup-v1"
const digest = /^[0-9a-f]{64}$/
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export interface WorkspaceProjectSetupInventory { count: number; sha256: string }
export interface WorkspaceProjectSetupApproval {
  schemaVersion: 1
  profile: WorkspaceProjectSetupProfile
  inputs: { manifestOID: string; lockfileOID: string }
  inventory: WorkspaceProjectSetupInventory
}

const outcomes = ["passed", "failed", "timeout", "collector_error", "not_run", "cleanup_unknown"] as const
const freshnessChoices = ["matched", "stale", "unknown"] as const
type Outcome = typeof outcomes[number]
type Freshness = typeof freshnessChoices[number]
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

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (typeof value !== "string" || !choices.includes(value as T)) return invalid()
  return value as T
}

function inventory(value: unknown): WorkspaceProjectSetupInventory {
  const entry = fields(value, ["count", "sha256"])
  const count = integer(entry.count, WORKSPACE_PROJECT_SETUP_LIMITS.packages)
  if (!count) return invalid()
  return { count, sha256: string(entry.sha256, digest) }
}

export function sameProjectSetupInventory(left: WorkspaceProjectSetupInventory | null, right: WorkspaceProjectSetupInventory): boolean {
  return left?.count === right.count && left.sha256 === right.sha256
}

export function workspaceProjectSetupInventory(packages: readonly WorkspaceProjectSetupPackage[]): WorkspaceProjectSetupInventory {
  const rows = packages.map(({ name, version }) => ({ name, version })).sort((a, b) => compareNames(a.name, b.name))
  if (new Set(rows.map(row => row.name)).size !== rows.length) return invalid()
  return inventory({ count: rows.length, sha256: sha256(rows) })
}

function compareNames(left: string, right: string): number { return left === right ? 0 : left < right ? -1 : 1 }

export function parseWorkspaceProjectSetupApproval(value: unknown): WorkspaceProjectSetupApproval {
  const record = fields(value, ["schemaVersion", "profile", "inputs", "inventory"])
  const profile = parseWorkspaceProjectSetupProfile(record.profile)
  const raw = fields(record.inputs, ["manifestOID", "lockfileOID"])
  const inputs = { manifestOID: string(raw.manifestOID, oid), lockfileOID: string(raw.lockfileOID, oid) }
  if (record.schemaVersion !== 1 || profile.registry !== "https://registry.npmjs.org" ||
    inputs.manifestOID.length !== profile.source.commit.length || inputs.lockfileOID.length !== profile.source.commit.length) return invalid()
  return { schemaVersion: 1, profile, inputs, inventory: inventory(record.inventory) }
}

export function workspaceProjectSetupApprovalSHA256(approval: WorkspaceProjectSetupApproval): string {
  return sha256(parseWorkspaceProjectSetupApproval(approval))
}

export function workspaceProjectSetupArgv(approvalSHA256: string): string[] {
  return [sourceMarker, string(approvalSHA256, digest)]
}

export function isWorkspaceProjectSetupArgv(argv: string[]): boolean { return argv[0] === sourceMarker }

function readFreshness(value: unknown): WorkspaceProjectSetupWorkReceipt["freshness"] {
  const entry = fields(value, ["before", "after"])
  return { before: choice(entry.before, freshnessChoices), after: choice(entry.after, freshnessChoices) }
}

function readExecution(value: Record<string, unknown>) {
  const startedAt = integer(value.startedAt), finishedAt = integer(value.finishedAt)
  const outcome = choice(value.outcome, outcomes), exitCode = value.exitCode === null ? null : integer(value.exitCode, 255)
  const packages = value.inventory === null ? null : inventory(value.inventory)
  const cleanup = value.cleanupConfirmed, freshness = readFreshness(value.freshness)
  if (startedAt > finishedAt || typeof cleanup !== "boolean" || cleanup === (outcome === "cleanup_unknown")) return invalid()
  if (outcome === "passed" ? exitCode !== 0 || !packages || freshness.before !== "matched" : packages !== null) return invalid()
  return { startedAt, finishedAt, outcome, exitCode, cleanupConfirmed: cleanup, freshness, inventory: packages }
}

export function parseWorkspaceProjectSetupWorkReceipt(value: unknown): WorkspaceProjectSetupWorkReceipt {
  const record = fields(value, ["requestID", "approvalSHA256", "binding", "commitOID", "treeOID", "sourceSHA256", "startedAt", "finishedAt",
    "outcome", "exitCode", "cleanupConfirmed", "freshness", "inventory"])
  const commitOID = string(record.commitOID, oid), treeOID = string(record.treeOID, oid)
  if (commitOID.length !== treeOID.length) return invalid()
  return { requestID: string(record.requestID, CHECK_UUID), approvalSHA256: string(record.approvalSHA256, digest),
    binding: parseWorkspaceRepositoryReceipt(record.binding), commitOID, treeOID, sourceSHA256: string(record.sourceSHA256, digest), ...readExecution(record) }
}

export function parseWorkspaceProjectSetupReport(value: unknown): WorkspaceProjectSetupReport {
  const record = fields(value, ["schemaVersion", "collectorID", "approval", "receipt"])
  const approval = parseWorkspaceProjectSetupApproval(record.approval), receipt = parseWorkspaceProjectSetupWorkReceipt(record.receipt)
  const { repository, commit, tree } = approval.profile.source
  if (record.schemaVersion !== 2 || receipt.approvalSHA256 !== workspaceProjectSetupApprovalSHA256(approval) ||
    receipt.binding.repository !== repository || receipt.commitOID !== commit || receipt.treeOID !== tree ||
    (receipt.outcome === "passed" && !sameProjectSetupInventory(receipt.inventory, approval.inventory))) return invalid()
  return { schemaVersion: 2, collectorID: string(record.collectorID, CHECK_UUID), approval, receipt }
}

export function workspaceProjectSetupReportSHA256(report: WorkspaceProjectSetupReport): string {
  return sha256(parseWorkspaceProjectSetupReport(report))
}

export function workspaceProjectSetupReview(report: WorkspaceProjectSetupReport, reportedAt: number,
  head: { commit: string; tree: string } | null, currentApprovalSHA256: string | undefined): WorkspaceProjectSetupReview {
  const { approval, receipt } = report, { profile, inventory } = approval
  const { commitOID: commit, treeOID: tree, outcome, exitCode, cleanupConfirmed, freshness } = receipt
  const comparison = revisionComparison(head, commit, tree)
  const approved = approvalComparison(receipt.approvalSHA256, currentApprovalSHA256)
  return { requestID: receipt.requestID, commit, tree, imageID: profile.checker.imageID, platform: profile.checker.platform, reportedAt,
    finishedAt: receipt.finishedAt, outcome, exitCode, cleanupConfirmed, freshness, provenance: "authenticated_collector", comparison,
    approval: approved, verified: comparison === "matches" && approved === "matches" && outcome === "passed" && exitCode === 0 && cleanupConfirmed &&
      freshness.before === "matched" && freshness.after === "matched",
    profile: { repository: profile.source.repository, registry: profile.registry, tool: { name: "bun", version: profile.checker.bunVersion },
      manifestSHA256: profile.source.manifestSHA256, lockfileSHA256: profile.source.lockfileSHA256, cache: profile.cache, inventory } }
}

function revisionComparison(head: { commit: string; tree: string } | null, commit: string, tree: string): Comparison {
  if (!head) return "unknown"
  return commit === head.commit && tree === head.tree ? "matches" : "different"
}

function approvalComparison(expected: string, current: string | undefined): Comparison {
  if (!current) return "unknown"
  return expected === current ? "matches" : "different"
}
