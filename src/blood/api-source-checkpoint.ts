import { callJson, jsonForBlood, wasm } from "./runtime.js"
import { callBoolJson, callStoredTextJson } from "./stored-json.js"

export interface SourceCheckpointConstantsJson {
  sourcePath: string
  downloadPath: string
  patchLimit: number
  captureTimeoutMs: number
  readTimeoutMs: number
  cacheControl: string
}

export interface SourceCheckpointFailureJson {
  at: number
  phase: string
  reason: "timeout" | "unavailable" | "size_limit"
}

export interface SourceCheckpointRouteJson {
  action: "download" | "capture" | "status" | "method"
  status: number
  allow: string
  cacheControl: string
}

export type SourceCheckpointCaptureGateJson =
  | { ok: true; status: 200; error: "" }
  | { ok: false; status: 409; error: "source_checkpoint_unavailable" }

export interface SourceCheckpointCaptureRequestJson {
  url: string
  method: "POST"
  contentType: "application/json"
  body: string
  timeoutMs: number
  redirect: "manual"
}

export interface SourceCheckpointCaptureResponseJson {
  action: "size-limit" | "timeout" | "error" | "read"
  error: string
}

export type SourceCheckpointGateJson =
  | { ok: true; error: "" }
  | { ok: false; error: string }

export type SourceCheckpointReadGateJson =
  | { ok: true; error: "" }
  | { ok: false; error: "checkpoint_corrupt" }

export type SourceCheckpointKeyGateJson =
  | { action: "invalid"; code: "checkpoint_invalid" }
  | { action: "valid" | "needsPlaintext"; code: "" }

export type SourceCheckpointObjectGateJson =
  | { ok: true; code: "" }
  | { ok: false; code: "checkpoint_missing" | "checkpoint_corrupt" }

export type SourceCheckpointDownloadPlanJson<T = unknown> =
  | { action: "error"; error: "source_checkpoint_missing" | "source_checkpoint_changed"; status: 404 | 409; source: null }
  | { action: "download"; error: ""; status: 200; source: T }

export type SourceCheckpointDownloadRecheckJson =
  | { ok: true; error: ""; status: 200 }
  | { ok: false; error: "source_checkpoint_changed"; status: 409 }

export interface SourceCheckpointDownloadHeadersJson {
  cacheControl: string
  contentType: string
  nosniff: string
  sourceSha256: string
  contentDisposition: string
}

export interface SourceCheckpointDownloadErrorJson {
  error: "source_checkpoint_missing" | "source_checkpoint_changed" | "source_checkpoint_corrupt" | "source_checkpoint_unavailable" | null
  status: 404 | 503
}

export interface SourceCheckpointMatchingJson<T = unknown> {
  matched: boolean
  source: T | null
}

export interface SourceCheckpointKeyJson {
  key: string
}

export interface SourceCheckpointReadFailureJson {
  key: "checkpoint_unavailable"
}

export type SourceCheckpointPublishedPatchJson<T = unknown> = {
  sourceCheckpointFailure?: undefined
  sourceCheckpoint: T
}

export type SourceCheckpointCaptureFailurePatchJson<T = unknown> = {
  sourceCheckpointFailure: T
}

export const sourceCheckpointBackend = {
  sourceCheckpointConstants(): SourceCheckpointConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.source_checkpoint_constants(p, l, o, ol))
  },
  isSourceCheckpointPath(path: string): boolean {
    return callBoolJson({ path }, wasm.source_checkpoint_is_path)
  },
  sourceCheckpointStatus<T>(input: { state: unknown; restore: unknown }): T {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_status(p, l, o, ol))
  },
  sourceCheckpointPublicSource<T>(source: unknown): T {
    return callJson({ source }, (p, l, o, ol) => wasm.source_checkpoint_public_source(p, l, o, ol))
  },
  sourceCheckpointMatching<T = unknown>(input: { state: unknown }): SourceCheckpointMatchingJson<T> {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_matching(p, l, o, ol))
  },
  sourceCheckpointFailure(input: {
    phase: string
    message: string
    sizeLimit: boolean
    now: number
  }): SourceCheckpointFailureJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_failure(p, l, o, ol))
  },
  sourceCheckpointRoute(input: { method: string; pathname: string }): SourceCheckpointRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_route(p, l, o, ol))
  },
  sourceCheckpointCaptureGate(input: { warm: boolean }): SourceCheckpointCaptureGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_capture_gate(p, l, o, ol))
  },
  sourceCheckpointCaptureRequest(input: { workspaceRepository: unknown }): SourceCheckpointCaptureRequestJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_capture_request(p, l, o, ol))
  },
  sourceCheckpointCaptureResponse(input: {
    status: number
    ok: boolean
  }): SourceCheckpointCaptureResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_capture_response(p, l, o, ol))
  },
  sourceCheckpointBaseGate(input: { revisionBase: string; bindingBase: string }): SourceCheckpointGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_base_gate(p, l, o, ol))
  },
  sourceCheckpointBindingGate(input: { state: unknown; bindingID: string }): SourceCheckpointGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_binding_gate(p, l, o, ol))
  },
  sourceCheckpointBindingBound(input: { state: unknown }): boolean {
    return callBoolJson(input, wasm.source_checkpoint_binding_bound)
  },
  sourceCheckpointPatchKey(input: { prefix: string; id: string }): SourceCheckpointKeyJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_patch_key(p, l, o, ol))
  },
  sourceCheckpointSourceRecord<T>(input: {
    base: string
    commit: string
    tree: string
    bindingID: string
    capturedAt: number
    sha256: string
    bytes: number
    key: string
    encrypted: boolean
  }): T {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_source_record(p, l, o, ol))
  },
  sourceCheckpointCaptureFailurePatch<T>(failure: T): SourceCheckpointCaptureFailurePatchJson<T> {
    return callJson({ failure }, (p, l, o, ol) => wasm.source_checkpoint_capture_failure_patch(p, l, o, ol))
  },
  sourceCheckpointPublishedPatch<T>(source: T): SourceCheckpointPublishedPatchJson<T> {
    return callStoredTextJson<SourceCheckpointPublishedPatchJson<T>>(jsonForBlood({ source }), (p, l, o, ol) => wasm.source_checkpoint_published_patch(p, l, o, ol))
  },
  sourceCheckpointKeyGate(input: {
    key: string
    encrypted: boolean
    prefix: string
    allowsPlaintext: boolean | null
  }): SourceCheckpointKeyGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_key_gate(p, l, o, ol))
  },
  sourceCheckpointObjectGate(input: {
    present: boolean
    metadataEncrypted: string | null
    encrypted: boolean
  }): SourceCheckpointObjectGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_object_gate(p, l, o, ol))
  },
  sourceCheckpointLengthGate(input: { expected: number; actual: number }): SourceCheckpointReadGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_length_gate(p, l, o, ol))
  },
  sourceCheckpointDigestGate(input: { expected: string; actual: string }): SourceCheckpointReadGateJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_digest_gate(p, l, o, ol))
  },
  sourceCheckpointReadFailure(): SourceCheckpointReadFailureJson {
    return callJson({}, (p, l, o, ol) => wasm.source_checkpoint_read_failure(p, l, o, ol))
  },
  sourceCheckpointDownloadPlan<T>(input: {
    state: unknown
    sha256: string | null
  }): SourceCheckpointDownloadPlanJson<T> {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_download_plan(p, l, o, ol))
  },
  sourceCheckpointDownloadRecheck(input: { state: unknown; key: string | null }): SourceCheckpointDownloadRecheckJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_download_recheck(p, l, o, ol))
  },
  sourceCheckpointDownloadHeaders(input: { sha256: string; commit: string }): SourceCheckpointDownloadHeadersJson {
    return callJson(input, (p, l, o, ol) => wasm.source_checkpoint_download_headers(p, l, o, ol))
  },
  sourceCheckpointDownloadError(readCode: string | null): SourceCheckpointDownloadErrorJson {
    return callJson({ readCode }, (p, l, o, ol) => wasm.source_checkpoint_download_error(p, l, o, ol))
  },
}
