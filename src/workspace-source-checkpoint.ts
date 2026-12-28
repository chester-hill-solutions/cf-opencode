import { workspaceSourceCheckpointBackend as backend } from "./blood/api-workspace-source-checkpoint"
import type { WorkspacePatchRevision } from "./workspace-patch"

const CONSTANTS = backend.workspaceSourceCheckpointConstants()

export const WORKSPACE_SOURCE_CHECKPOINT = CONSTANTS.sourceCheckpointPath as "/workspace/review/source-checkpoint"
/** The same bounded patch is returned to the runtime to reconcile Git-owned entries. */
export const WORKSPACE_SOURCE_RESTORE = CONSTANTS.sourceRestorePath as "/workspace/review/source-restore"
export const SOURCE_PATCH_LIMIT = CONSTANTS.patchLimit

/** Canonical operator-facing name for the Git source recovery condition. */
export const SOURCE_RECOVERY_TERM = CONSTANTS.recoveryTerm as "Source recovery"

/** Every persisted reason a source reconcile can block recovery. */
export const SOURCE_RESTORE_FAILURES = ["unavailable", "conflict", "head_mismatch"] as const
export type SourceRestoreFailure = (typeof SOURCE_RESTORE_FAILURES)[number]

export function isSourceRestoreFailure(value: unknown): value is SourceRestoreFailure {
  return backend.isSourceRestoreFailure(value)
}

/** One-line reason, without the canonical condition name. */
export const SOURCE_RESTORE_FAILURE_LABEL: Record<SourceRestoreFailure, string> =
  CONSTANTS.restoreFailureLabels as Record<SourceRestoreFailure, string>

/** What an operator can do about each reason. */
export const SOURCE_RESTORE_FAILURE_NEXT_STEP: Record<SourceRestoreFailure, string> =
  CONSTANTS.restoreFailureNextSteps as Record<SourceRestoreFailure, string>

/** Bounded cause codes stored beside a failure. */
export const SOURCE_RESTORE_FAILURE_CODES = [
  "network", "timeout", "invalid_proof", "tree_mismatch",
  "checkpoint_invalid", "checkpoint_missing", "checkpoint_unavailable", "checkpoint_corrupt",
] as const
export type SourceRestoreFailureCode = (typeof SOURCE_RESTORE_FAILURE_CODES)[number]

export const SOURCE_RESTORE_FAILURE_CODE_LABEL: Record<SourceRestoreFailureCode, string> =
  CONSTANTS.restoreFailureCodeLabels as Record<SourceRestoreFailureCode, string>

/** Bounded errors the source-checkpoint capture and download routes can return. */
export const SOURCE_CHECKPOINT_ERRORS = [
  "source_checkpoint_missing", "source_checkpoint_changed", "source_checkpoint_corrupt", "source_checkpoint_unavailable",
] as const
export type SourceCheckpointError = (typeof SOURCE_CHECKPOINT_ERRORS)[number]

export const SOURCE_CHECKPOINT_ERROR_LABEL: Record<SourceCheckpointError, string> =
  CONSTANTS.checkpointErrorLabels as Record<SourceCheckpointError, string>

export function isSourceCheckpointError(value: unknown): value is SourceCheckpointError {
  return backend.isSourceCheckpointError(value)
}

/** Human explanation for a bounded source-checkpoint route error, or undefined. */
export function sourceCheckpointErrorLabel(value: unknown): string | undefined {
  return backend.sourceCheckpointErrorLabel(value)
}

export const SOURCE_RESTORE_FAILURE_VERSION = CONSTANTS.restoreFailureVersion as 1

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

/** Durable record for one blocked reconcile, with the bounded cause that produced it. */
export function sourceRestoreFailureRecord(reason: SourceRestoreFailure,
  detail: Pick<SourceRestoreFailureRecord, "code" | "base" | "head"> = {},
  at = Date.now()): SourceRestoreFailureRecord {
  return backend.workspaceSourceCheckpointFailureRecord<SourceRestoreFailureRecord>({ reason, detail, at })
}

/** Parse persisted state; a legacy enum becomes a record with no timestamp. */
export function parseSourceRestoreFailure(value: unknown): SourceRestoreFailureRecord | undefined {
  return backend.parseSourceRestoreFailure<SourceRestoreFailureRecord>(value)
}

/** A short commit for display; the full ID stays in the record. */
export function shortCommit(value: string | undefined): string | undefined {
  return backend.shortCommit(value)
}

/** One bounded explanation of a failure: cause code, or expected/actual commits. */
export function sourceRestoreFailureDetail(failure: SourceRestoreFailureRecord): string | undefined {
  return backend.sourceRestoreFailureDetail(failure)
}

/**
 * Operator-facing error for a blocked reconcile: the canonical condition, the
 * human reason, its next step, and the bounded detail when one is known. The
 * stored enum is never interpolated.
 */
export function sourceRestoreFailureMessage(value: SourceRestoreFailureValue): string {
  return backend.sourceRestoreFailureMessage(value)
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
  return backend.sourceRestoreFailureDisplay<SourceRestoreFailureDisplay>(value)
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

export function parseSourceRestore(value: unknown): SourceRestoreResult {
  const parsed = backend.parseSourceRestore<SourceRestoreResult>(value)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.result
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
export const CHECKPOINT_PHASE_LABEL: Record<CheckpointFailurePhase, string> =
  CONSTANTS.checkpointPhaseLabels as Record<CheckpointFailurePhase, string>

export const CHECKPOINT_REASON_LABEL: Record<CheckpointFailureReason, string> =
  { ...CONSTANTS.checkpointReasonLabels, quota: "refused by the tenant storage quota" } as Record<CheckpointFailureReason, string>

export interface CheckpointFailureDisplay {
  phase: string
  reason: string
  at: number
}

export function checkpointFailureDisplay(failure: CheckpointFailure | null | undefined): CheckpointFailureDisplay | null {
  if (failure?.reason === "quota") {
    return { phase: CHECKPOINT_PHASE_LABEL[failure.phase], reason: CHECKPOINT_REASON_LABEL.quota, at: failure.at }
  }
  const display = backend.checkpointFailureDisplay<CheckpointFailureDisplay>(failure)
  // A truthy string/array passed outside the type contract reads String/Array.prototype.at.
  const raw: unknown = failure
  if (display && failure && (typeof raw === "string" || Array.isArray(raw))) {
    return { ...display, at: failure.at }
  }
  return display
}

export async function sourceCheckpointSHA256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
}
