import { backend } from "./blood/backend"
import type { WorkspaceRepositoryReceipt } from "./workspace-repository"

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

function invalid(): never { throw new WorkspaceCheckValidationError() }

function unwrap<T>(result: { ok: boolean; value: T | null }): T {
  if (!result.ok || result.value === null) throw new WorkspaceCheckValidationError()
  return result.value
}

function namedPattern(pattern: RegExp): string | undefined {
  switch (pattern.source) {
    case "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$": return "uuid"
    case "^(?:[0-9a-f]{40}|[0-9a-f]{64})$": return "oid"
    case "^[0-9a-f]{64}$": return "digest"
    case "^sha256:[0-9a-f]{64}$": return "image"
    default: return undefined
  }
}

/** Exact-key record validation; returns the caller's record once Blood accepts it. */
export function workspaceCheckRecord(
  value: unknown,
  required: string[],
  optional: string[] = [],
): Record<string, unknown> {
  unwrap(backend.workspaceCheckRecord<Record<string, unknown>>(value, required, optional))
  return value as Record<string, unknown>
}

export function workspaceCheckString(value: unknown, pattern: RegExp): string {
  const named = namedPattern(pattern)
  if (named !== undefined) return unwrap(backend.workspaceCheckString(value, named))
  if (typeof value === "string" && pattern.test(value)) return value
  throw new WorkspaceCheckValidationError()
}

export function workspaceCheckInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  return unwrap(backend.workspaceCheckInteger(value, max))
}

export function parseWorkspaceCheckArgv(value: unknown): string[] {
  return unwrap(backend.parseWorkspaceCheckArgv<string[]>(value))
}

export function parseWorkspaceCheckRequest(value: unknown): WorkspaceCheckRequest {
  if (value && typeof value === "object" && Object.hasOwn(value, "stdinPath")) return invalid()
  return unwrap(backend.parseWorkspaceCheckRequest<WorkspaceCheckRequest>(value))
}

function localStdinPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 240 ||
    !value.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== "..")) return invalid()
  return value
}

/** Remote intents and grants keep their existing strict request shape. */
export function parseLocalCheckRequest(value: unknown): WorkspaceCheckRequest {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "stdinPath")) return parseWorkspaceCheckRequest(value)
  const { stdinPath, ...request } = value as Record<string, unknown>
  return { ...parseWorkspaceCheckRequest(request), stdinPath: localStdinPath(stdinPath) }
}

/** Project an extended intent down to the strict immutable request identity. */
export function workspaceCheckRequestFrom(value: WorkspaceCheckRequest | Record<string, unknown>): WorkspaceCheckRequest {
  const request = unwrap(backend.workspaceCheckRequestFrom<WorkspaceCheckRequest>(value))
  if (Object.hasOwn(value, "stdinPath")) request.stdinPath = localStdinPath(value.stdinPath)
  return request
}

export function parseWorkspaceCheckIntent(value: unknown): WorkspaceCheckIntent {
  return unwrap(backend.parseWorkspaceCheckIntent<WorkspaceCheckIntent>(value))
}

export function sameWorkspaceCheckRequest(left: WorkspaceCheckRequest, right: WorkspaceCheckRequest): boolean {
  const same = unwrap(backend.sameWorkspaceCheckRequest(left, right))
  const stdin = (request: WorkspaceCheckRequest) => Object.hasOwn(request, "stdinPath") ? localStdinPath(request.stdinPath) : undefined
  return stdin(left) === stdin(right) && same
}

export async function workspaceCheckRequestSHA256(value: WorkspaceCheckRequest): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(workspaceCheckRequestFrom(value)))
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("")
}

export function parseWorkspaceCheckLocalReceipt(value: unknown): WorkspaceCheckLocalReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>
  const request = record.request
  const hasStdin = !!request && typeof request === "object" && Object.hasOwn(request, "stdinPath")
  const cancelled = record.outcome === "cancelled"
  if (!hasStdin && !cancelled) return unwrap(backend.parseWorkspaceCheckLocalReceipt<WorkspaceCheckLocalReceipt>(value))
  return parseDockerReceipt(record, cancelled)
}

function parseDockerReceipt(record: Record<string, unknown>, cancelled: boolean): WorkspaceCheckLocalReceipt {
  if (record.machineExecution !== undefined) return invalid()

  // Docker-only extensions: validate the common receipt with Blood's non-passing
  // rules, then enforce cancellation's stricter invariants before returning it.
  const { stdinPath, ...common } = parseLocalCheckRequest(record.request)
  const receipt = unwrap(backend.parseWorkspaceCheckLocalReceipt<WorkspaceCheckLocalReceipt>({
    ...record, request: common, outcome: cancelled ? "failed" : record.outcome,
  }))
  if (cancelled) {
    if (receipt.exitCode !== null || receipt.freshness.before !== "matched") return invalid()
    receipt.outcome = "cancelled"
  }
  if (stdinPath !== undefined) receipt.request.stdinPath = stdinPath
  return receipt
}
