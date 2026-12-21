import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "./workspace-repository"

/** Requested execution is immutable. Server records never claim that it ran. */
export const DEFAULT_WORKSPACE_CHECK_ARGV = ["bun", "--no-env-file", "--no-install", "test"] as const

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

export interface WorkspaceCheckIntent extends WorkspaceCheckRequest {
  schemaVersion: 1
  mode: "committed_only"
  binding: WorkspaceRepositoryReceipt
  status: "requested" | "exported"
  checksNotRun: true
  createdAt: number
  source: { treeOID: string; sourceSHA256: string } | null
  worktreeChanges: "unverified"
}

export interface WorkspaceCheckLog {
  sha256: string
  bytes: number
  capturedBytes: number
  truncated: boolean
}

/** Optional attestation emitted only by the pinned offline QEMU collector. */
export type WorkspaceCheckMachineExecution =
  | { state: "not_started"; machineIdentitySHA256: string }
  | { state: "measured"; startedAt: number; stoppedAt: number; machineIdentitySHA256: string; receiptSHA256: string }

export const CHECK_OUTCOMES = ["passed", "failed", "timeout", "cancelled", "oom", "collector_error", "not_run", "cleanup_unknown"] as const

export interface WorkspaceCheckLocalReceipt {
  schemaVersion: 1
  mode: "committed_only"
  provenance: "local_operator"
  request: WorkspaceCheckRequest
  binding: WorkspaceRepositoryReceipt
  treeOID: string
  sourceSHA256: string
  platform: string
  startedAt: number
  finishedAt: number
  outcome: typeof CHECK_OUTCOMES[number]
  exitCode: number | null
  cleanupConfirmed: boolean
  freshness: { before: "matched" | "stale" | "unknown"; after: "matched" | "stale" | "unknown" }
  worktreeChanges: "unverified"
  baselineChecks: "not_run"
  testOrConfigChanges: "not_evaluated"
  logs: { stdout: WorkspaceCheckLog; stderr: WorkspaceCheckLog }
  /** Absent on legacy and non-QEMU receipts; absence is not evidence of zero execution. */
  machineExecution?: WorkspaceCheckMachineExecution
}

/** Safe receipt-backed Work summary. Never includes argv, paths, raw logs, or digests. */
export interface WorkspaceCheckReceiptObservation {
  request: { requestID: string; bindingID: string; commitOID: string; target?: "bound_base" }
  outcome: WorkspaceCheckLocalReceipt["outcome"]
  exitCode: number | null
  cleanup: "confirmed" | "unknown"
  streams: Record<"stdout" | "stderr", { bytes: number; capturedBytes: number; truncated: boolean }>
  argv: "withheld"
  output: "redacted"
}

/** A reconciled claimed attempt has cleanup proof but no receipt or result. */
export interface WorkspaceCheckUnknownObservation extends Pick<WorkspaceCheckReceiptObservation, "request" | "argv" | "output"> {
  outcome: "unknown"
  exitCode: null
  cleanup: "confirmed"
  streams: null
}

/** Discriminated safe Work observation; receipt projections keep their shape. */
export type WorkspaceCheckObservation = WorkspaceCheckReceiptObservation | WorkspaceCheckUnknownObservation

function observedRequest({ requestID, expectedBindingID, commitOID, target }: WorkspaceCheckRequest) {
  return { requestID, bindingID: expectedBindingID, commitOID, ...(target ? { target } : {}) }
}

/** Project an untrusted receipt to an explicit, allowlisted Work observation. */
export function workspaceCheckObservation(value: unknown): WorkspaceCheckReceiptObservation {
  const receipt = parseWorkspaceCheckLocalReceipt(value)
  return {
    request: observedRequest(receipt.request),
    outcome: receipt.outcome,
    exitCode: receipt.exitCode,
    cleanup: receipt.cleanupConfirmed ? "confirmed" : "unknown",
    streams: {
      stdout: { bytes: receipt.logs.stdout.bytes, capturedBytes: receipt.logs.stdout.capturedBytes, truncated: receipt.logs.stdout.truncated },
      stderr: { bytes: receipt.logs.stderr.bytes, capturedBytes: receipt.logs.stderr.capturedBytes, truncated: receipt.logs.stderr.truncated },
    },
    argv: "withheld",
    output: "redacted",
  }
}

/** Project only a validated, exported intent; this is not a receipt or execution claim. */
export function workspaceCheckUnknownObservation(value: unknown): WorkspaceCheckUnknownObservation {
  const intent = parseWorkspaceCheckIntent(value)
  if (intent.status !== "exported" || !intent.source) return invalid()
  return {
    request: observedRequest(intent),
    outcome: "unknown",
    exitCode: null,
    cleanup: "confirmed",
    streams: null,
    argv: "withheld",
    output: "redacted",
  }
}

export class WorkspaceCheckValidationError extends Error {
  readonly code = "INVALID_WORKSPACE_CHECK"
  constructor() { super("Workspace check metadata is invalid or unsupported."); this.name = "WorkspaceCheckValidationError" }
}

const requestKeys = ["requestID", "expectedBindingID", "commitOID", "argv", "imageID", "timeoutMs"]
const requestMetadataKeys = ["schemaVersion", "mode", "binding", "status", "checksNotRun", "createdAt", "source", "worktreeChanges"]
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digest = /^[0-9a-f]{64}$/
function invalid(): never { throw new WorkspaceCheckValidationError() }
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

export { fields as workspaceCheckRecord, identifier as workspaceCheckString, integer as workspaceCheckInteger }

export function parseWorkspaceCheckArgv(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) return invalid()
  let bytes = 0
  const argv = value.map(arg => {
    if (typeof arg !== "string" || arg.length > 2048 || /[\u0000-\u001f\u007f]/.test(arg)) return invalid()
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
    commitOID: identifier(record.commitOID, oid), argv, imageID: identifier(record.imageID, /^sha256:[0-9a-f]{64}$/), timeoutMs,
    ...(Object.hasOwn(record, "target") ? { target: parseTarget(record.target) } : {}),
  }
}

/** Remote intents and grants keep their existing strict request shape. */
export function parseLocalCheckRequest(value: unknown): WorkspaceCheckRequest {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "stdinPath")) return parseWorkspaceCheckRequest(value)
  const { stdinPath, ...request } = value as Record<string, unknown>
  if (typeof stdinPath !== "string" || stdinPath.length > 240 ||
    !stdinPath.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== "..")) return invalid()
  return { ...parseWorkspaceCheckRequest(request), stdinPath }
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

export function parseWorkspaceCheckIntent(value: unknown): WorkspaceCheckIntent {
  const record = fields(value, [...requestKeys, ...requestMetadataKeys], ["target"])
  const request = workspaceCheckRequestFrom(record)
  const binding = parseWorkspaceRepositoryReceipt(record.binding)
  if (record.schemaVersion !== 1 || record.mode !== "committed_only" || !matchesCheckBinding(request, binding) || record.checksNotRun !== true || record.worktreeChanges !== "unverified" || !["requested", "exported"].includes(String(record.status))) return invalid()
  let source: WorkspaceCheckIntent["source"] = null
  if (record.status === "exported") {
    const raw = fields(record.source, ["treeOID", "sourceSHA256"])
    source = { treeOID: identifier(raw.treeOID, oid), sourceSHA256: identifier(raw.sourceSHA256, digest) }
    if (source.treeOID.length !== request.commitOID.length) return invalid()
  } else if (record.source !== null) return invalid()
  return { ...request, schemaVersion: 1, mode: "committed_only", binding, status: record.status === "requested" ? "requested" : "exported", checksNotRun: true, createdAt: integer(record.createdAt), source, worktreeChanges: "unverified" }
}

export function sameWorkspaceCheckRequest(left: WorkspaceCheckRequest, right: WorkspaceCheckRequest): boolean {
  return JSON.stringify(workspaceCheckRequestFrom(left)) === JSON.stringify(workspaceCheckRequestFrom(right))
}

export async function workspaceCheckRequestSHA256(value: WorkspaceCheckRequest): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(workspaceCheckRequestFrom(value)))
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("")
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

export function parseWorkspaceCheckLocalReceipt(value: unknown): WorkspaceCheckLocalReceipt {
  const record = receiptFields(value)
  const request = parseLocalCheckRequest(record.request), binding = parseWorkspaceRepositoryReceipt(record.binding)
  const outcome = parseOutcome(record.outcome), freshness = parseFreshness(record.freshness)
  const startedAt = integer(record.startedAt), finishedAt = integer(record.finishedAt), exitCode = parseExitCode(record.exitCode)
  if (record.schemaVersion !== 1 || record.mode !== "committed_only" || record.provenance !== "local_operator" || !matchesCheckBinding(request, binding) || !outcome || record.worktreeChanges !== "unverified" || record.baselineChecks !== "not_run" || record.testOrConfigChanges !== "not_evaluated" || typeof record.cleanupConfirmed !== "boolean" || finishedAt < startedAt || typeof record.platform !== "string" || !/^[a-z0-9_]+\/[a-z0-9_]+$/.test(record.platform)) return invalid()
  validateLocalOutcome(record, request, { outcome, exitCode, freshness })
  if (outcome === "passed" && (exitCode !== 0 || !record.cleanupConfirmed)) return invalid()
  if (!record.cleanupConfirmed && outcome !== "cleanup_unknown") return invalid()
  const treeOID = identifier(record.treeOID, oid)
  if (treeOID.length !== request.commitOID.length) return invalid()
  const machineExecution = optionalMachineExecution(record.machineExecution, { startedAt, finishedAt, outcome, freshness, cleanupConfirmed: record.cleanupConfirmed })
  return { schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request, binding, treeOID, sourceSHA256: identifier(record.sourceSHA256, digest), platform: record.platform, startedAt, finishedAt, outcome, exitCode, cleanupConfirmed: record.cleanupConfirmed, freshness, worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: parseLogs(record.logs), ...(machineExecution ? { machineExecution } : {}) }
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
