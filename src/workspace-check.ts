import { workspaceCheckContract as backend } from "./blood/api-workspace-checks"
import type { WorkspaceRepositoryReceipt } from "./workspace-repository"
import { sha256Hex } from "./sha256"
import { uuid, oid, digest, image } from "./workspace-fields"
import { type WorkspaceCheckRequest, CHECK_OUTCOMES, WorkspaceCheckValidationError, invalid, localStdinPath, readLocalCheckRequest } from "./workspace-check-contract"

export { type WorkspaceCheckRequest, CHECK_OUTCOMES, WorkspaceCheckValidationError, DEFAULT_WORKSPACE_CHECK_ARGV } from "./workspace-check-contract"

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

function unwrap<T>(result: { ok: boolean; value: T | null }): T {
  if (!result.ok || result.value === null) throw new WorkspaceCheckValidationError()
  return result.value
}

function namedPattern(pattern: RegExp): string | undefined {
  switch (pattern.source) {
    case uuid.source: return "uuid"
    case oid.source: return "oid"
    case digest.source: return "digest"
    case image.source: return "image"
    default: return undefined
  }
}

/** Exact-key record validation; returns the caller's record once Blood accepts it. */
export function workspaceCheckRecord(
  value: unknown,
  required: string[],
  optional: string[] = [],
): Record<string, unknown> {
  unwrap(backend.workspaceCheckRecord(value, required, optional))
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
  return unwrap(backend.parseWorkspaceCheckArgv(value))
}

export function parseWorkspaceCheckRequest(value: unknown): WorkspaceCheckRequest {
  if (value && typeof value === "object" && Object.hasOwn(value, "stdinPath")) return invalid()
  return unwrap(backend.parseWorkspaceCheckRequest(value))
}

export function parseLocalCheckRequest(value: unknown): WorkspaceCheckRequest {
  return readLocalCheckRequest(value, parseWorkspaceCheckRequest)
}

/** Project an extended intent down to the strict immutable request identity. */
export function workspaceCheckRequestFrom(value: WorkspaceCheckRequest | Record<string, unknown>): WorkspaceCheckRequest {
  const request: WorkspaceCheckRequest = unwrap(backend.workspaceCheckRequestFrom(value))
  if (Object.hasOwn(value, "stdinPath")) request.stdinPath = localStdinPath(value.stdinPath)
  return request
}

export function parseWorkspaceCheckIntent(value: unknown): WorkspaceCheckIntent {
  return unwrap(backend.parseWorkspaceCheckIntent(value))
}

export function sameWorkspaceCheckRequest(left: WorkspaceCheckRequest, right: WorkspaceCheckRequest): boolean {
  const same = unwrap(backend.sameWorkspaceCheckRequest(left, right))
  const stdin = (request: WorkspaceCheckRequest) => Object.hasOwn(request, "stdinPath") ? localStdinPath(request.stdinPath) : undefined
  return stdin(left) === stdin(right) && same
}

export async function workspaceCheckRequestSHA256(value: WorkspaceCheckRequest): Promise<string> {
  return sha256Hex(JSON.stringify(workspaceCheckRequestFrom(value)))
}

export function parseWorkspaceCheckLocalReceipt(value: unknown): WorkspaceCheckLocalReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const record = value as Record<string, unknown>
  const request = record.request
  const hasStdin = !!request && typeof request === "object" && Object.hasOwn(request, "stdinPath")
  if (!hasStdin) return unwrap(backend.parseWorkspaceCheckLocalReceipt(value))
  if (record.machineExecution !== undefined) return invalid()

  // Only the local Docker runner accepts a committed file as stdin.
  const { stdinPath, ...common } = parseLocalCheckRequest(record.request)
  const receipt: WorkspaceCheckLocalReceipt = unwrap(backend.parseWorkspaceCheckLocalReceipt({
    ...record, request: common,
  }))
  if (stdinPath !== undefined) receipt.request.stdinPath = stdinPath
  return receipt
}
