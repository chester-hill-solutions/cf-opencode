import { callJson, wasm } from "./runtime.js"
import { UNDEFINED_MARKER, callBoolJson, callDecodedJson } from "./stored-json.js"

/** Preserve own undefined detail keys across the JSON boundary; Blood echoes the marker back. */
function encodeRecordDetail(detail: unknown): unknown {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return detail
  const entries = Object.entries(detail)
  if (!entries.some(([, value]) => value === undefined)) return detail
  return Object.fromEntries(entries.map(([key, value]) => [
    key,
    value === undefined ? { [UNDEFINED_MARKER]: true } : value,
  ]))
}

export interface WorkspaceSourceCheckpointConstantsJson {
  sourceCheckpointPath: string
  sourceRestorePath: string
  patchLimit: number
  recoveryTerm: string
  restoreFailureVersion: number
  restoreFailures: string[]
  restoreFailureLabels: Record<string, string>
  restoreFailureNextSteps: Record<string, string>
  restoreFailureCodes: string[]
  restoreFailureCodeLabels: Record<string, string>
  checkpointErrors: string[]
  checkpointErrorLabels: Record<string, string>
  restoreSkipReasons: string[]
  restoreSkipCodes: string[]
  checkpointFailurePhases: string[]
  checkpointFailureReasons: string[]
  checkpointPhaseLabels: Record<string, string>
  checkpointReasonLabels: Record<string, string>
}

export type ParseSourceRestoreJson<T = unknown> =
  | { ok: true; error: ""; result: T }
  | { ok: false; error: string; result: null }

export const workspaceSourceCheckpointBackend = {
  workspaceSourceCheckpointConstants(): WorkspaceSourceCheckpointConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.workspace_source_checkpoint_constants(p, l, o, ol))
  },
  isSourceRestoreFailure(value: unknown): boolean {
    return callBoolJson(value ?? null, wasm.is_source_restore_failure)
  },
  isSourceCheckpointError(value: unknown): boolean {
    return callBoolJson(value ?? null, wasm.is_source_checkpoint_error)
  },
  sourceCheckpointErrorLabel(value: unknown): string | undefined {
    return callDecodedJson<string | undefined>(value ?? null, wasm.source_checkpoint_error_label)
  },
  workspaceSourceCheckpointFailureRecord<T>(input: {
    reason: string
    detail: unknown
    at: number
  }): T {
    return callDecodedJson<T>({
      reason: input.reason,
      detail: encodeRecordDetail(input.detail),
      at: input.at,
    }, (p, l, o, ol) => wasm.workspace_source_checkpoint_failure_record(p, l, o, ol))
  },
  parseSourceRestoreFailure<T = unknown>(value: unknown): T | undefined {
    return callDecodedJson<T | undefined>(value ?? null, wasm.parse_source_restore_failure)
  },
  shortCommit(value: string | undefined): string | undefined {
    return callDecodedJson<string | undefined>(value ?? null, wasm.short_commit)
  },
  sourceRestoreFailureDetail(failure: unknown): string | undefined {
    return callDecodedJson<string | undefined>(failure ?? null, wasm.source_restore_failure_detail)
  },
  sourceRestoreFailureMessage(value: unknown): string {
    return callDecodedJson<string>(value ?? null, wasm.source_restore_failure_message)
  },
  sourceRestoreFailureDisplay<T = unknown>(value: unknown): T | null {
    return callDecodedJson<T | null>(value ?? null, wasm.source_restore_failure_display)
  },
  parseSourceRestore<T = unknown>(value: unknown): ParseSourceRestoreJson<T> {
    return callDecodedJson<ParseSourceRestoreJson<T>>(value ?? null, wasm.parse_source_restore)
  },
  checkpointFailureDisplay<T = unknown>(failure: unknown): T | null {
    return callDecodedJson<T | null>(failure ?? null, wasm.checkpoint_failure_display)
  },
}
