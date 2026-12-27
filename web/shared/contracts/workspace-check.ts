import { hasAsciiControl } from "./workspace-fields"
import { uuid, oid, digest, image } from "../../../src/workspace-fields"
import { CHECK_OUTCOMES, invalid, readLocalCheckRequest } from "../../../src/workspace-check-contract"
import type { WorkspaceCheckIntent, WorkspaceCheckRequest, WorkspaceCheckLocalReceipt, WorkspaceCheckMachineExecution, WorkspaceCheckLog } from "../../../src/workspace-check"
import type { WorkspaceRepositoryReceipt } from "../../../src/workspace-repository"
import { parseWorkspaceRepositoryReceipt } from "./workspace-repository"

export { DEFAULT_WORKSPACE_CHECK_ARGV } from "../../../src/workspace-check-contract"

const requestKeys = ["requestID", "expectedBindingID", "commitOID", "argv", "imageID", "timeoutMs"]
const requestMetadataKeys = ["schemaVersion", "mode", "binding", "status", "checksNotRun", "createdAt", "source", "worktreeChanges"]
function fields(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>
  const keys = [...required, ...optional.filter(key => Object.hasOwn(record, key))]
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) return invalid()
  return record
}
function identifier(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : invalid()
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : invalid()
}

export function parseWorkspaceCheckArgv(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) return invalid()
  let bytes = 0
  const argv = value.map(arg => {
    if (typeof arg !== "string" || arg.length > 2048 || hasAsciiControl(arg)) return invalid()
    const encoded = new TextEncoder().encode(arg)
    if (new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded) !== arg) return invalid()
    bytes += encoded.byteLength
    return arg
  })
  if (!argv[0] || argv[0].startsWith("-") || bytes > 8192) return invalid()
  return argv
}

export function parseWorkspaceCheckRequest(value: unknown): WorkspaceCheckRequest {
  const record = fields(value, requestKeys, ["target"])
  const argv = parseWorkspaceCheckArgv(record.argv)
  const timeoutMs = integer(record.timeoutMs, 120000)
  if (!timeoutMs) return invalid()
  return {
    requestID: identifier(record.requestID, uuid), expectedBindingID: identifier(record.expectedBindingID, uuid),
    commitOID: identifier(record.commitOID, oid), argv, imageID: identifier(record.imageID, image), timeoutMs,
    ...(Object.hasOwn(record, "target") ? { target: parseTarget(record.target) } : {}),
  }
}

function parseLocalCheckRequest(value: unknown) {
  return readLocalCheckRequest(value, parseWorkspaceCheckRequest)
}

function parseTarget(value: unknown): "bound_base" {
  return value === "bound_base" ? value : invalid()
}

/** Project an extended intent down to the strict immutable request identity. */
export function workspaceCheckRequestFrom(value: WorkspaceCheckRequest | Record<string, unknown>): WorkspaceCheckRequest {
  const request = Object.fromEntries(requestKeys.map(key => [key, value[key as keyof WorkspaceCheckRequest]]))
  if (Object.hasOwn(value, "target")) request.target = value.target
  if (Object.hasOwn(value, "stdinPath")) request.stdinPath = value.stdinPath
  return parseLocalCheckRequest(request)
}

function matchesCheckBinding(request: WorkspaceCheckRequest, binding: WorkspaceRepositoryReceipt): boolean {
  return binding.bindingID === request.expectedBindingID && (request.target !== "bound_base" || request.commitOID === binding.baseCommit)
}

function intentSource(record: Record<string, unknown>, commitOID: string) {
  let source: WorkspaceCheckIntent["source"] = null
  if (record.status === "exported") {
    const raw = fields(record.source, ["treeOID", "sourceSHA256"])
    source = { treeOID: identifier(raw.treeOID, oid), sourceSHA256: identifier(raw.sourceSHA256, digest) }
    if (source.treeOID.length !== commitOID.length) return invalid()
  } else if (record.source !== null) return invalid()
  return source
}

export function parseWorkspaceCheckIntent(value: unknown): WorkspaceCheckIntent {
  const record = fields(value, [...requestKeys, ...requestMetadataKeys], ["target"])
  const request = workspaceCheckRequestFrom(record)
  const binding = parseWorkspaceRepositoryReceipt(record.binding)
  if (record.schemaVersion !== 1 || record.mode !== "committed_only" || !matchesCheckBinding(request, binding) || record.checksNotRun !== true || record.worktreeChanges !== "unverified" || !["requested", "exported"].includes(String(record.status))) return invalid()
  const source = intentSource(record, request.commitOID)
  return { ...request, schemaVersion: 1, mode: "committed_only", binding, status: record.status === "requested" ? "requested" : "exported", checksNotRun: true, createdAt: integer(record.createdAt), source, worktreeChanges: "unverified" }
}

function log(value: unknown): WorkspaceCheckLog {
  const record = fields(value, ["sha256", "bytes", "capturedBytes", "truncated"])
  const bytes = integer(record.bytes), capturedBytes = integer(record.capturedBytes, 65536)
  if (capturedBytes > bytes || typeof record.truncated !== "boolean" || record.truncated !== (bytes > capturedBytes)) return invalid()
  return { sha256: identifier(record.sha256, digest), bytes, capturedBytes, truncated: record.truncated }
}

function validateLocalOutcome(record: Record<string, unknown>, request: WorkspaceCheckRequest,
  { outcome, exitCode, freshness }: Pick<WorkspaceCheckLocalReceipt, "outcome" | "exitCode" | "freshness">) {
  if (record.machineExecution !== undefined && (request.stdinPath !== undefined || outcome === "cancelled")) return invalid()
  if (outcome === "cancelled" && (exitCode !== null || freshness.before !== "matched")) return invalid()
}

function receiptPlatform(record: Record<string, unknown>) {
  if (record.schemaVersion !== 1 || record.mode !== "committed_only" || record.provenance !== "local_operator" || record.worktreeChanges !== "unverified" || record.baselineChecks !== "not_run" || record.testOrConfigChanges !== "not_evaluated" || typeof record.platform !== "string" || !/^[a-z0-9_]+\/[a-z0-9_]+$/.test(record.platform)) return invalid()
  return record.platform
}

export function parseWorkspaceCheckLocalReceipt(value: unknown): WorkspaceCheckLocalReceipt {
  const record = receiptFields(value)
  const request = parseLocalCheckRequest(record.request), binding = parseWorkspaceRepositoryReceipt(record.binding)
  const outcome = parseOutcome(record.outcome), freshness = parseFreshness(record.freshness)
  const startedAt = integer(record.startedAt), finishedAt = integer(record.finishedAt), exitCode = parseExitCode(record.exitCode)
  const platform = receiptPlatform(record)
  if (!matchesCheckBinding(request, binding) || typeof record.cleanupConfirmed !== "boolean" || finishedAt < startedAt) return invalid()
  validateLocalOutcome(record, request, { outcome, exitCode, freshness })
  if (outcome === "passed" && exitCode !== 0) return invalid()
  if (!record.cleanupConfirmed && outcome !== "cleanup_unknown") return invalid()
  const treeOID = identifier(record.treeOID, oid)
  if (treeOID.length !== request.commitOID.length) return invalid()
  const machineExecution = optionalMachineExecution(record.machineExecution, { startedAt, finishedAt, outcome, freshness, cleanupConfirmed: record.cleanupConfirmed })
  return { schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding, treeOID, sourceSHA256: identifier(record.sourceSHA256, digest), platform, startedAt, finishedAt, outcome, exitCode, cleanupConfirmed: record.cleanupConfirmed, freshness, worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: parseLogs(record.logs), ...(machineExecution ? { machineExecution } : {}) }
}

const receiptKeys = ["schemaVersion", "mode", "provenance", "request", "binding", "treeOID", "sourceSHA256", "platform", "startedAt", "finishedAt", "outcome", "exitCode", "cleanupConfirmed", "freshness", "worktreeChanges", "baselineChecks", "testOrConfigChanges", "logs"]
function receiptFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !receiptKeys.includes(key) && key !== "machineExecution") || receiptKeys.some(key => !Object.hasOwn(record, key))) return invalid()
  return record
}
function parseOutcome(value: unknown): WorkspaceCheckLocalReceipt["outcome"] {
  const outcome = CHECK_OUTCOMES.find(candidate => candidate === value)
  return outcome ?? invalid()
}
function parseFreshness(value: unknown): WorkspaceCheckLocalReceipt["freshness"] {
  const fresh = fields(value, ["before", "after"])
  const state = (item: unknown) => item === "matched" || item === "stale" || item === "unknown" ? item : invalid()
  return { before: state(fresh.before), after: state(fresh.after) }
}
function parseExitCode(value: unknown): number | null { return value === null ? null : integer(value, 255) }
function parseLogs(value: unknown): WorkspaceCheckLocalReceipt["logs"] {
  const logs = fields(value, ["stdout", "stderr"])
  return { stdout: log(logs.stdout), stderr: log(logs.stderr) }
}
function optionalMachineExecution(value: unknown, receipt: { startedAt: number; finishedAt: number; outcome: WorkspaceCheckLocalReceipt["outcome"]; freshness: WorkspaceCheckLocalReceipt["freshness"]; cleanupConfirmed: boolean }): WorkspaceCheckMachineExecution | undefined {
  return value === undefined ? undefined : parseMachineExecution(value, receipt)
}

function parseMachineExecution(value: unknown, receipt: { startedAt: number; finishedAt: number; outcome: WorkspaceCheckLocalReceipt["outcome"]; freshness: WorkspaceCheckLocalReceipt["freshness"]; cleanupConfirmed: boolean }): WorkspaceCheckMachineExecution {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>
  const machineIdentitySHA256 = identifier(record.machineIdentitySHA256, digest)
  if (record.state === "not_started") return parseNotStarted(record, machineIdentitySHA256, receipt)
  if (record.state !== "measured" || Object.keys(record).length !== 5) return invalid()
  const startedAt = integer(record.startedAt), stoppedAt = integer(record.stoppedAt)
  validateMeasuredInterval(startedAt, stoppedAt, receipt)
  return { state: "measured", startedAt, stoppedAt, machineIdentitySHA256, receiptSHA256: identifier(record.receiptSHA256, digest) }
}
function parseNotStarted(record: Record<string, unknown>, machineIdentitySHA256: string,
  receipt: { outcome: WorkspaceCheckLocalReceipt["outcome"]; freshness: WorkspaceCheckLocalReceipt["freshness"]; cleanupConfirmed: boolean }): WorkspaceCheckMachineExecution {
  if (Object.keys(record).length !== 2 || receipt.outcome !== "not_run" || !receipt.cleanupConfirmed || receipt.freshness.before === "matched") return invalid()
  return { state: "not_started", machineIdentitySHA256 }
}
function validateMeasuredInterval(startedAt: number, stoppedAt: number, receipt: { startedAt: number; finishedAt: number; outcome: WorkspaceCheckLocalReceipt["outcome"]; cleanupConfirmed: boolean }): void {
  if (stoppedAt < startedAt || startedAt < receipt.startedAt - 1000 || stoppedAt > receipt.finishedAt + 1000 ||
    !receipt.cleanupConfirmed || receipt.outcome === "not_run" || receipt.outcome === "cleanup_unknown") invalid()
}
