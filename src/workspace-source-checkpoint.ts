import { WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES, type WorkspacePatchRevision } from "./workspace-patch"

export const WORKSPACE_SOURCE_CHECKPOINT = "/workspace/review/source-checkpoint"
/** The same bounded patch is returned to the runtime to reconcile Git-owned entries. */
export const WORKSPACE_SOURCE_RESTORE = "/workspace/review/source-restore"
export const SOURCE_PATCH_LIMIT = WORKSPACE_PATCH_MAX_BYTES + WORKSPACE_PATCH_HEADER_MAX_BYTES

/** Canonical operator-facing name for the Git source recovery condition. */
export const SOURCE_RECOVERY_TERM = "Source recovery"

/** Every persisted reason a source reconcile can block recovery. */
export const SOURCE_RESTORE_FAILURES = ["unavailable", "conflict", "head_mismatch"] as const
export type SourceRestoreFailure = (typeof SOURCE_RESTORE_FAILURES)[number]

export function isSourceRestoreFailure(value: unknown): value is SourceRestoreFailure {
  return typeof value === "string" && (SOURCE_RESTORE_FAILURES as readonly string[]).includes(value)
}

/** One-line reason, without the canonical condition name. */
export const SOURCE_RESTORE_FAILURE_LABEL = {
  unavailable: "The source checkpoint or reconciliation is unavailable.",
  conflict: "The restored workspace conflicts with the source checkpoint.",
  head_mismatch: "The restored checkout is not at the source checkpoint commit.",
} satisfies Record<SourceRestoreFailure, string>

/** What an operator can do about each reason. */
export const SOURCE_RESTORE_FAILURE_NEXT_STEP = {
  unavailable: "Retry the recovery; if it keeps failing, download the source checkpoint and recover the workspace manually.",
  conflict: "Resolve the workspace conflict manually and retry, or start a new conversation.",
  head_mismatch: "Reset the checkout to the expected commit, or start a new conversation.",
} satisfies Record<SourceRestoreFailure, string>

/** Bounded cause codes stored beside a failure. */
export const SOURCE_RESTORE_FAILURE_CODES = [
  "network", "timeout", "invalid_proof", "tree_mismatch",
  "checkpoint_invalid", "checkpoint_missing", "checkpoint_unavailable", "checkpoint_corrupt",
] as const
export type SourceRestoreFailureCode = (typeof SOURCE_RESTORE_FAILURE_CODES)[number]

export const SOURCE_RESTORE_FAILURE_CODE_LABEL = {
  network: "The runtime could not be reached.",
  timeout: "The runtime did not answer in time.",
  invalid_proof: "The runtime returned an unreadable reconciliation result.",
  tree_mismatch: "The checkout tree does not match the source checkpoint.",
  checkpoint_invalid: "The saved source checkpoint is invalid.",
  checkpoint_missing: "The saved source checkpoint is missing.",
  checkpoint_unavailable: "The saved source checkpoint could not be read.",
  checkpoint_corrupt: "The saved source checkpoint failed verification.",
} satisfies Record<SourceRestoreFailureCode, string>

/** Bounded errors the source-checkpoint capture and download routes can return. */
export const SOURCE_CHECKPOINT_ERRORS = [
  "source_checkpoint_missing", "source_checkpoint_changed", "source_checkpoint_corrupt", "source_checkpoint_unavailable",
] as const
export type SourceCheckpointError = (typeof SOURCE_CHECKPOINT_ERRORS)[number]

export const SOURCE_CHECKPOINT_ERROR_LABEL = {
  source_checkpoint_missing: "The saved source checkpoint is missing. Capture a new checkpoint or start a new conversation.",
  source_checkpoint_changed: "The saved source checkpoint changed. Refresh Work and download it again.",
  source_checkpoint_corrupt: "The saved source checkpoint failed verification. Capture a new checkpoint or start a new conversation.",
  source_checkpoint_unavailable: "The saved source checkpoint could not be read. Retry; if it keeps failing, start a new conversation.",
} satisfies Record<SourceCheckpointError, string>

export function isSourceCheckpointError(value: unknown): value is SourceCheckpointError {
  return typeof value === "string" && (SOURCE_CHECKPOINT_ERRORS as readonly string[]).includes(value)
}

/** Human explanation for a bounded source-checkpoint route error, or undefined. */
export function sourceCheckpointErrorLabel(value: unknown): string | undefined {
  return isSourceCheckpointError(value) ? SOURCE_CHECKPOINT_ERROR_LABEL[value] : undefined
}

export const SOURCE_RESTORE_FAILURE_VERSION = 1

/**
 * Durable detail for a blocked source reconcile. It is versioned on its own so
 * a later shape can be rejected without bumping ConversationState's version:
 * the state field is optional, and a legacy bare reason still parses.
 */
export interface SourceRestoreFailureRecord {
  schemaVersion: typeof SOURCE_RESTORE_FAILURE_VERSION
  reason: SourceRestoreFailure
  /** When it was recorded; 0 marks a legacy bare reason with no timestamp. */
  at: number
  /** Bounded cause: an HTTP status or one of SOURCE_RESTORE_FAILURE_CODES. */
  code?: number | SourceRestoreFailureCode
  /** Expected checkout commit from the source patch. */
  base?: string
  /** Checkout HEAD actually observed. */
  head?: string
}

/** A current record, or the bare reason older builds persisted. */
export type SourceRestoreFailureValue = SourceRestoreFailureRecord | SourceRestoreFailure

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

function failureCode(value: unknown): SourceRestoreFailureRecord["code"] {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 599) return value
  if (typeof value === "string" && (SOURCE_RESTORE_FAILURE_CODES as readonly string[]).includes(value)) return value as SourceRestoreFailureCode
  return undefined
}

function failureCommit(value: unknown): string | undefined {
  return typeof value === "string" && COMMIT.test(value) ? value : undefined
}

/** undefined when absent, false when present but unbounded. */
function optionalField<T>(value: unknown, parse: (value: unknown) => T | undefined): T | undefined | false {
  if (value === undefined) return undefined
  return parse(value) ?? false
}

function recordDetail(input: Record<string, unknown>): Pick<SourceRestoreFailureRecord, "code" | "base" | "head"> | undefined {
  const code = optionalField(input.code, failureCode)
  const base = optionalField(input.base, failureCommit)
  const head = optionalField(input.head, failureCommit)
  if (code === false || base === false || head === false) return undefined
  return {
    ...(code === undefined ? {} : { code }),
    ...(base === undefined ? {} : { base }),
    ...(head === undefined ? {} : { head }),
  }
}

function restoredAt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function failureHeader(input: Record<string, unknown>): Pick<SourceRestoreFailureRecord, "reason" | "at"> | undefined {
  if (input.schemaVersion !== SOURCE_RESTORE_FAILURE_VERSION || !isSourceRestoreFailure(input.reason) || !restoredAt(input.at)) {
    return undefined
  }
  return { reason: input.reason, at: input.at }
}

/** Durable record for one blocked reconcile, with the bounded cause that produced it. */
export function sourceRestoreFailureRecord(reason: SourceRestoreFailure,
  detail: Pick<SourceRestoreFailureRecord, "code" | "base" | "head"> = {},
  at = Date.now()): SourceRestoreFailureRecord {
  return { schemaVersion: SOURCE_RESTORE_FAILURE_VERSION, reason, at, ...detail }
}

/** Parse persisted state; a legacy enum becomes a record with no timestamp. */
export function parseSourceRestoreFailure(value: unknown): SourceRestoreFailureRecord | undefined {
  if (isSourceRestoreFailure(value)) return sourceRestoreFailureRecord(value, {}, 0)
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const header = failureHeader(input)
  if (!header) return undefined
  const detail = recordDetail(input)
  if (!detail) return undefined
  return sourceRestoreFailureRecord(header.reason, detail, header.at)
}

/** A short commit for display; the full ID stays in the record. */
export function shortCommit(value: string | undefined): string | undefined {
  return value && COMMIT.test(value) ? value.slice(0, 7) : undefined
}

/** One bounded explanation of a failure: cause code, or expected/actual commits. */
export function sourceRestoreFailureDetail(failure: SourceRestoreFailureRecord): string | undefined {
  const code = typeof failure.code === "number" ? `The runtime answered HTTP ${failure.code}.`
    : failure.code ? SOURCE_RESTORE_FAILURE_CODE_LABEL[failure.code] : undefined
  const base = shortCommit(failure.base)
  const head = shortCommit(failure.head)
  if (failure.reason === "head_mismatch" && base && head) {
    return base === head
      ? `The checkout is at ${head}.${code ? ` ${code}` : ""}`
      : `Expected commit ${base}; the checkout is at ${head}.`
  }
  return code
}

/**
 * Operator-facing error for a blocked reconcile: the canonical condition, the
 * human reason, its next step, and the bounded detail when one is known. The
 * stored enum is never interpolated.
 */
export function sourceRestoreFailureMessage(value: SourceRestoreFailureValue): string {
  const failure = parseSourceRestoreFailure(value)
  if (!failure) return `${SOURCE_RECOVERY_TERM} is blocked.`
  const detail = sourceRestoreFailureDetail(failure)
  return `${SOURCE_RECOVERY_TERM} is blocked. ${SOURCE_RESTORE_FAILURE_LABEL[failure.reason]} ${SOURCE_RESTORE_FAILURE_NEXT_STEP[failure.reason]}${detail ? ` ${detail}` : ""}`
}

export interface SourceRestoreFailureDisplay {
  /** Human reason; the caller shows SOURCE_RECOVERY_TERM beside it. */
  label: string
  nextStep: string
  detail?: string
  at: number
  base?: string
  head?: string
}

/** Display projection shared by Work and the CLI; null when the value is unreadable. */
export function sourceRestoreFailureDisplay(value: unknown): SourceRestoreFailureDisplay | null {
  const failure = parseSourceRestoreFailure(value)
  if (!failure) return null
  const detail = sourceRestoreFailureDetail(failure)
  return {
    label: SOURCE_RESTORE_FAILURE_LABEL[failure.reason],
    nextStep: SOURCE_RESTORE_FAILURE_NEXT_STEP[failure.reason],
    ...(detail ? { detail } : {}),
    at: failure.at,
    ...(failure.base ? { base: failure.base } : {}),
    ...(failure.head ? { head: failure.head } : {}),
  }
}

/** Non-clean reconcile outcomes and the checks that produce them. */
export const SOURCE_RESTORE_SKIP_REASONS = ["head_mismatch"] as const
export type SourceRestoreSkipReason = (typeof SOURCE_RESTORE_SKIP_REASONS)[number]
export const SOURCE_RESTORE_SKIP_CODES = ["tree_mismatch"] as const satisfies readonly SourceRestoreFailureCode[]
export type SourceRestoreSkipCode = (typeof SOURCE_RESTORE_SKIP_CODES)[number]

/** Outcome of reconciling Git-owned entries after the Stow side is restored. */
export interface SourceRestoreResult {
  status: "reconciled" | "skipped"
  reason?: SourceRestoreSkipReason
  /** Skipped: the checkout commit the source patch expects. */
  base?: string
  /** Skipped: the checkout HEAD that was observed. */
  head?: string
  /** Skipped: which check failed when both commits are the same. */
  code?: SourceRestoreSkipCode
  created: number
  updated: number
  removed: number
  unchanged: number
}

function invalidSourceRestore(): Error {
  return new Error("Invalid source restore result.")
}

function restoreCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

type SourceRestoreCounts = Pick<SourceRestoreResult, "created" | "updated" | "removed" | "unchanged">

function restoreCounts(input: Record<string, unknown>): SourceRestoreCounts {
  const created = restoreCount(input.created)
  const updated = restoreCount(input.updated)
  const removed = restoreCount(input.removed)
  const unchanged = restoreCount(input.unchanged)
  if (created === undefined || updated === undefined || removed === undefined || unchanged === undefined) {
    throw invalidSourceRestore()
  }
  return { created, updated, removed, unchanged }
}

function optionalCommit(value: unknown): string | undefined | false {
  if (value === undefined) return undefined
  return failureCommit(value) ?? false
}

function treeCode(value: unknown): SourceRestoreSkipCode | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string" && (SOURCE_RESTORE_SKIP_CODES as readonly string[]).includes(value)) return value as SourceRestoreSkipCode
  throw invalidSourceRestore()
}

function skippedDetail(input: Record<string, unknown>): Pick<SourceRestoreResult, "base" | "head" | "code"> {
  const base = optionalCommit(input.base)
  const head = optionalCommit(input.head)
  const code = treeCode(input.code)
  if (base === false || head === false) throw invalidSourceRestore()
  return {
    ...(base === undefined ? {} : { base }),
    ...(head === undefined ? {} : { head }),
    ...(code === undefined ? {} : { code }),
  }
}

function reconciledProof(input: Record<string, unknown>, counts: SourceRestoreCounts): SourceRestoreResult {
  if (input.reason !== undefined || input.base !== undefined || input.head !== undefined || input.code !== undefined) {
    throw invalidSourceRestore()
  }
  return { status: "reconciled", ...counts }
}

function skippedProof(input: Record<string, unknown>, counts: SourceRestoreCounts): SourceRestoreResult {
  if (input.status !== "skipped" || input.reason !== "head_mismatch") throw invalidSourceRestore()
  return { status: "skipped", reason: "head_mismatch", ...counts, ...skippedDetail(input) }
}

export function parseSourceRestore(value: unknown): SourceRestoreResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidSourceRestore()
  const input = value as Record<string, unknown>
  const counts = restoreCounts(input)
  if (input.status === "reconciled") return reconciledProof(input, counts)
  return skippedProof(input, counts)
}

export interface SourceCheckpointReceipt extends WorkspacePatchRevision {
  bindingID: string
  capturedAt: number
  sha256: string
  bytes: number
}

export interface StoredSourceCheckpoint extends SourceCheckpointReceipt {
  key: string
  encrypted: boolean
}

export const CHECKPOINT_FAILURE_PHASES = ["source", "prepare", "workspace", "state", "publish"] as const
export type CheckpointFailurePhase = (typeof CHECKPOINT_FAILURE_PHASES)[number]
export const CHECKPOINT_FAILURE_REASONS = ["timeout", "unavailable", "size_limit", "quota"] as const
export type CheckpointFailureReason = (typeof CHECKPOINT_FAILURE_REASONS)[number]

export type CheckpointFailure = { at: number; phase: CheckpointFailurePhase; reason: CheckpointFailureReason }

export interface SourceCheckpointStatus {
  source: SourceCheckpointReceipt | null
  workspaceCheckpointAt: number | null
  checkpointPending: boolean
  activityAfterCapture: boolean | null
  sourceFailure: CheckpointFailure | null
  /** Legacy bare reason derived from sourceRestoreFailureRecord, kept for existing consumers. */
  sourceRestoreFailure: SourceRestoreFailure | null
  /** Versioned detail; null when no failure is recorded or it is unreadable. */
  sourceRestoreFailureRecord: SourceRestoreFailureRecord | null
  workspaceFailure: CheckpointFailure | null
}

/** Checkpoint capture/restore labels, shared by Work and the CLI. */
export const CHECKPOINT_PHASE_LABEL = {
  source: "Source capture",
  prepare: "Workspace preparation",
  workspace: "Workspace capture",
  state: "Conversation state",
  publish: "Publication",
} satisfies Record<CheckpointFailurePhase, string>

export const CHECKPOINT_REASON_LABEL = {
  timeout: "timed out",
  unavailable: "unavailable",
  size_limit: "exceeded the size limit",
  quota: "refused by the tenant storage quota",
} satisfies Record<CheckpointFailureReason, string>

export interface CheckpointFailureDisplay {
  phase: string
  reason: string
  at: number
}

export function checkpointFailureDisplay(failure: CheckpointFailure | null | undefined): CheckpointFailureDisplay | null {
  if (!failure) return null
  return { phase: CHECKPOINT_PHASE_LABEL[failure.phase], reason: CHECKPOINT_REASON_LABEL[failure.reason], at: failure.at }
}

export async function sourceCheckpointSHA256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
}