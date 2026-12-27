import type { CheckpointFailurePhase, CheckpointFailureReason, SourceCheckpointError, SourceRestoreFailureDisplay, SourceRestoreFailureRecord, SourceRestoreFailure, SourceRestoreFailureCode } from "../../../src/workspace-source-checkpoint"
import { WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES } from "./workspace-patch"

export const WORKSPACE_SOURCE_CHECKPOINT = "/workspace/review/source-checkpoint"
export const SOURCE_PATCH_LIMIT = WORKSPACE_PATCH_MAX_BYTES + WORKSPACE_PATCH_HEADER_MAX_BYTES

/** Canonical operator-facing name for the Git source recovery condition. */
export const SOURCE_RECOVERY_TERM = "Source recovery"

/** Every persisted reason a source reconcile can block recovery. */
export const SOURCE_RESTORE_FAILURES = ["unavailable", "conflict", "head_mismatch"] as const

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

export { sha256Hex as sourceCheckpointSHA256 } from "../../../src/sha256"
