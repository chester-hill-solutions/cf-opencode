import { callJson, jsonForBlood, wasm } from "./runtime.js"
import { callBoolJson, callStoredTextJson } from "./stored-json.js"

export interface CheckpointsConstantsJson {
  retryMs: number
  retryLimit: number
  keep: number
  archiveTimeoutMs: number
}

export interface CheckpointsPrefixJson {
  prefix: string
  legacyKey: string
}

export interface CheckpointsArchiveKeysJson {
  workspace: string
  state: string
}

export interface CheckpointsArchiveRequestJson {
  url: string
  timeoutMs: number
}

export interface CheckpointsArchivePlanJson {
  matching: boolean
  workspaceRequest: CheckpointsArchiveRequestJson
  stateRequest: CheckpointsArchiveRequestJson
}

export interface CheckpointsGateJson {
  action: string
  error: string
}

export type CheckpointsLatestModeJson =
  | { kind: "manifest"; workspaceKey: string | null; stateKey: string | null; recordedKey: null }
  | { kind: "recorded"; workspaceKey: null; stateKey: null; recordedKey: string }
  | { kind: "legacy"; workspaceKey: null; stateKey: null; recordedKey: null }

export interface CheckpointsLatestMissingFailureJson {
  ok: false
  event: "checkpoint.manifest.missing"
  reasonCode: "workspace_archive_missing" | "state_archive_missing"
  error: string
}

export type CheckpointsLatestMissingJson =
  | { ok: true; event: ""; reasonCode: ""; error: "" }
  | CheckpointsLatestMissingFailureJson

export type CheckpointsOkErrorJson =
  | { ok: true; error: "" }
  | { ok: false; error: string }

export interface CheckpointsLegacySelectionJson {
  key: string
  numeric: boolean
}

export interface CheckpointsSplitPartJson {
  kind: "workspace" | "state"
  key: string
  size: number
  encrypted: boolean
}

export type CheckpointsSplitVerifyStartJson =
  | { ok: true; error: ""; parts: CheckpointsSplitPartJson[] }
  | { ok: false; error: string; parts: [] }

export type CheckpointsSplitChunkJson =
  | { bytes: number; tooLarge: false; error: "" }
  | { bytes: number | null; tooLarge: true; error: string }

export interface CheckpointsPrunePlanJson {
  deleteKeys: string[]
  count: number
  event: "checkpoint.pruned"
}

export type CheckpointsUploadGateJson =
  | { ok: false; error: string; mode: ""; fixedLength: 0 }
  | {
      ok: true
      error: ""
      mode: "encrypted-stream" | "encrypted-buffer" | "plain-stream" | "plain-buffer"
      fixedLength: number
    }

export interface CheckpointsArchiveMetadataJson {
  customMetadata: { encrypted: "1" | "0"; keyId?: string }
}

export type CheckpointsUploadHeadJson =
  | { action: "ok"; error: "" }
  | { action: "throw" | "delete-throw"; error: string }

export interface CheckpointsRequirePartLookupJson {
  needHead: boolean
  key: string
}

export type CheckpointsRequirePartMissJson =
  | { ok: true; event: ""; reasonCode: ""; patch: null; error: "" }
  | {
      ok: false
      event: "checkpoint.missing"
      reasonCode: "workspace_archive_missing" | "state_archive_missing"
      patch: {
        checkpointFingerprint?: undefined
        checkpointKey?: undefined
        checkpointStateFingerprint?: undefined
      }
      error: string
    }

export type CheckpointsLegacyResponseJson =
  | { action: "skip"; existingKey: string | null; error: "" }
  | { action: "error"; existingKey: null; error: string }
  | { action: "upload"; existingKey: null; error: "" }

export interface CheckpointsLegacyPatchJson {
  checkpointSize: number
  checkpointKey: string
  checkpointManifest?: undefined
  checkpointEncrypted: boolean
  checkpointFingerprint?: string
}

export type CheckpointsStatePartJson =
  | {
      action: "skipped-no-archive"
      error: string
      fingerprint: string | null
      patch: { checkpointStateFingerprint?: undefined }
    }
  | {
      action: "existing" | "absent" | "error" | "upload"
      error: string
      fingerprint: string | null
      patch: null
    }

export type CheckpointsWorkspacePartJson =
  | { action: "no-current"; error: string; patch: { checkpointFingerprint?: undefined } }
  | { action: "reuse" | "error" | "upload"; error: string; patch: null }

export interface CheckpointsArchiveModeJson {
  mode: "split" | "legacy"
}

export interface CheckpointsPartJson {
  key: string
  size: number
  encrypted: boolean
}

export interface CheckpointsManifestJson {
  workspace: CheckpointsPartJson
  createdAt: number
  state?: CheckpointsPartJson
  fingerprint?: string
  stateFingerprint?: string
}

export interface CheckpointsPublishPatchJson {
  checkpointManifest: CheckpointsManifestJson
  checkpointKey: string
  checkpointSize: number
  checkpointEncrypted: boolean
  checkpointFingerprint?: string
  checkpointStateFingerprint?: string
}

export interface CheckpointsPublishSplitJson {
  manifest: CheckpointsManifestJson
  patch: CheckpointsPublishPatchJson
  bytes: number
}

export interface CheckpointsRetryGateJson {
  action: "noop" | "abandon" | "capture"
  attempts: number
}

export interface CheckpointsRetryClearPatchJson {
  checkpointPending?: undefined
  checkpointAttempts?: undefined
  checkpointRetryAt?: undefined
  workspaceCheckpointFailure?: undefined
}

export type CheckpointsRetryPatchJson =
  | CheckpointsRetryClearPatchJson
  | { checkpointAttempts: number }

export interface CheckpointsTelemetryInputJson {
  event:
    | "checkpoint.abandoned"
    | "checkpoint.recovered"
    | "checkpoint.retry"
    | "checkpoint.saved"
    | "checkpoint.skipped"
    | "checkpoint.failed"
  attempt?: number
  result?: "blocked" | "succeeded" | "skipped" | "failed"
  reasonCode?: string
  durationMs?: number
  bytes?: number
}

export type CheckpointsEffectJson =
  | { kind: "patch"; patch: CheckpointsRetryPatchJson }
  | { kind: "retry-cancel" }
  | { kind: "telemetry"; input: CheckpointsTelemetryInputJson }
  | { kind: "count"; name: string }
  | { kind: "deliver-error"; message: string }

export interface CheckpointsRetryPlanJson {
  effects: CheckpointsEffectJson[]
  result: boolean
}

export interface CheckpointsCaptureSuccessJson {
  outcome: "saved" | "skipped"
  spanBytes: number | null
  effects: CheckpointsEffectJson[]
  result: boolean
}

export interface CheckpointsFailureJson {
  at: number
  phase: "source" | "prepare" | "workspace" | "state" | "publish"
  reason: "timeout" | "unavailable" | "size_limit"
}

export interface CheckpointsFailurePatchJson {
  checkpointPending: true
  checkpointRetryAt: number
  workspaceCheckpointFailure: CheckpointsFailureJson
}

export interface CheckpointsRetryTimingJson {
  at: number
  reason: string
}

function callStoredJson<T>(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return callStoredTextJson<T>(jsonForBlood(input), invoke)
}

export const checkpointsBackend = {
  checkpointsConstants(): CheckpointsConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.checkpoints_constants(p, l, o, ol))
  },
  checkpointsPrefix(input: { conversationID: string }): CheckpointsPrefixJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_prefix(p, l, o, ol))
  },
  checkpointsArchiveKeys(input: { prefix: string; startedAt: number }): CheckpointsArchiveKeysJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_archive_keys(p, l, o, ol))
  },
  checkpointsArchivePlan(input: {
    encrypted: boolean
    checkpointEncrypted: boolean | null
    workspaceFingerprint: string | null
    stateFingerprint: string | null
  }): CheckpointsArchivePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_archive_plan(p, l, o, ol))
  },
  checkpointsSourceQuiescent(input: { state: unknown }): boolean {
    return callBoolJson(input, wasm.checkpoints_source_quiescent)
  },
  checkpointsCryptoKeyGate(input: {
    configured: boolean
    masterPresent: boolean
    allowPlaintext: string
  }): CheckpointsGateJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_crypto_key_gate(p, l, o, ol))
  },
  checkpointsLatestMode(input: { state: unknown }): CheckpointsLatestModeJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_latest_mode(p, l, o, ol))
  },
  checkpointsLatestMissing(input: {
    kind: "workspace" | "state"
    key: string
    present: false
  }): CheckpointsLatestMissingFailureJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_latest_missing(p, l, o, ol)) as CheckpointsLatestMissingFailureJson
  },
  checkpointsLatestRecorded(input: { key: string; present: boolean }): CheckpointsOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_latest_recorded(p, l, o, ol))
  },
  checkpointsLegacySelection(input: {
    conversationID: string
    prefix: string
    keys: string[]
  }): CheckpointsLegacySelectionJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_legacy_selection(p, l, o, ol))
  },
  checkpointsSplitVerifyStart(input: {
    manifest: unknown
    prefix: string
    requireEncrypted: boolean
    masterPresent: boolean
    allowPlaintext: string
  }): CheckpointsSplitVerifyStartJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_split_verify_start(p, l, o, ol))
  },
  checkpointsSplitObject(input: {
    present: boolean
    size: number
    metadataEncrypted: string | null
    expectedSize: number
    encrypted: boolean
  }): CheckpointsOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_split_object(p, l, o, ol))
  },
  checkpointsSplitChunk(input: { bytes: number; chunkBytes: number }): CheckpointsSplitChunkJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_split_chunk(p, l, o, ol))
  },
  checkpointsSplitEnd(input: { bytes: number }): CheckpointsOkErrorJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_split_end(p, l, o, ol))
  },
  checkpointsPrunePlan(input: {
    prefix: string
    keys: string[]
    state: unknown
  }): CheckpointsPrunePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_prune_plan(p, l, o, ol))
  },
  checkpointsUploadGate(input: {
    hasBody: boolean
    encrypted: boolean
    contentLength: string | null
  }): CheckpointsUploadGateJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_upload_gate(p, l, o, ol))
  },
  checkpointsArchiveMetadata(input: {
    encrypted: boolean
    keyId?: string | null
  }): CheckpointsArchiveMetadataJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_archive_metadata(p, l, o, ol))
  },
  checkpointsUploadHead(input: {
    present: boolean
    storedSize: number
    bytes: number
  }): CheckpointsUploadHeadJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_upload_head(p, l, o, ol))
  },
  checkpointsRequirePartLookup(input: {
    kind: "workspace" | "state"
    partKey: string | null
  }): CheckpointsRequirePartLookupJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_require_part_lookup(p, l, o, ol))
  },
  checkpointsRequirePartMiss(input: {
    kind: "workspace" | "state"
    headPresent: boolean
  }): CheckpointsRequirePartMissJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_require_part_miss(p, l, o, ol))
  },
  checkpointsLegacyResponse(input: {
    status: number
    ok: boolean
    checkpointKey: string | null
  }): CheckpointsLegacyResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_legacy_response(p, l, o, ol))
  },
  checkpointsLegacyPatch(input: {
    bytes: number
    key: string
    encrypted: boolean
    fingerprint: string | null
  }): CheckpointsLegacyPatchJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_legacy_patch(p, l, o, ol))
  },
  checkpointsStatePart(input: {
    status: number
    ok: boolean
    stateHeader: string | null
    manifestStateFingerprint: string | null
    manifestStatePresent: boolean
  }): CheckpointsStatePartJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_state_part(p, l, o, ol))
  },
  checkpointsWorkspacePart(input: {
    status: number
    ok: boolean
    currentPresent: boolean
  }): CheckpointsWorkspacePartJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_workspace_part(p, l, o, ol))
  },
  checkpointsArchiveMode(input: { header: string | null }): CheckpointsArchiveModeJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_archive_mode(p, l, o, ol))
  },
  checkpointsArchiveSkipped(input: { workspaceStatus: number; uploadedState: boolean }): boolean {
    return callBoolJson(input, wasm.checkpoints_archive_skipped)
  },
  checkpointsPublishSplit(input: {
    workspaceKey: string
    workspaceSize: number
    workspaceEncrypted: boolean
    statePresent: boolean
    stateKey: string
    stateSize: number
    stateEncrypted: boolean
    encrypted: boolean
    now: number
    workspaceHeader: string | null
    manifestFingerprint: string | null
    stateFingerprint: string | null
  }): CheckpointsPublishSplitJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_publish_split(p, l, o, ol))
  },
  checkpointsRetryGate(input: { state: unknown }): CheckpointsRetryGateJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_retry_gate(p, l, o, ol))
  },
  checkpointsRetryAbandon(input: { attempts: number }): CheckpointsRetryPlanJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_retry_abandon(p, l, o, ol))
  },
  checkpointsRetryResult(input: { attempts: number; saved: boolean }): CheckpointsRetryPlanJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_retry_result(p, l, o, ol))
  },
  checkpointsCaptureSuccessPlan(input: { bytes: number | null }): CheckpointsCaptureSuccessJson {
    return callStoredJson(input, (p, l, o, ol) => wasm.checkpoints_capture_success_plan(p, l, o, ol))
  },
  checkpointsCaptureSuccessTelemetry(input: {
    bytes: number | null
    startedAt: number
    now: number
  }): CheckpointsTelemetryInputJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_capture_success_telemetry(p, l, o, ol))
  },
  checkpointsCaptureFailureIntro(): { count: string } {
    return callJson({}, (p, l, o, ol) => wasm.checkpoints_capture_failure_intro(p, l, o, ol))
  },
  checkpointsCaptureFailureTelemetry(input: {
    startedAt: number
    now: number
  }): CheckpointsTelemetryInputJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_capture_failure_telemetry(p, l, o, ol))
  },
  checkpointsRetryTiming(input: { now: number }): CheckpointsRetryTimingJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_retry_timing(p, l, o, ol))
  },
  checkpointsCaptureFailurePatch(input: {
    retryAt: number
    failure: CheckpointsFailureJson
  }): CheckpointsFailurePatchJson {
    return callJson(input, (p, l, o, ol) => wasm.checkpoints_capture_failure_patch(p, l, o, ol))
  },
  checkpointsDecryptGate(input: { encrypted: boolean }): boolean {
    return callBoolJson(input, wasm.checkpoints_decrypt_gate)
  },
}
