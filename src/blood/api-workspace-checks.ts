import type { WorkspaceCheckRequest, WorkspaceCheckIntent, WorkspaceCheckLocalReceipt } from "../workspace-check.js"
import type { WorkspaceCheckEnvelopeJson } from "./types.js"
import { bool, callJson, callOut, jsonForBlood, wasm, writeText } from "./runtime.js"

export const workspaceCheckContract = {
  parseWorkspaceCheckArgv<T = string[]>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_check_argv)
  },
  parseWorkspaceCheckRequest<T = WorkspaceCheckRequest>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_check_request)
  },
  workspaceCheckRequestFrom<T = WorkspaceCheckRequest>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    return callJson(value, wasm.workspace_check_request_from)
  },
  parseWorkspaceCheckIntent<T = WorkspaceCheckIntent>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_check_intent)
  },
  sameWorkspaceCheckRequest(left: unknown, right: unknown): WorkspaceCheckEnvelopeJson<boolean> {
    return callJson({ left, right }, wasm.same_workspace_check_request)
  },
  parseWorkspaceCheckLocalReceipt<T = WorkspaceCheckLocalReceipt>(value: unknown): WorkspaceCheckEnvelopeJson<T> {
    return callJson(value, wasm.parse_workspace_check_local_receipt)
  },
  workspaceCheckRecord<T = Record<string, unknown>>(value: unknown, required: string[], optional: string[]): WorkspaceCheckEnvelopeJson<T> {
    return callJson({ value, required, optional }, wasm.workspace_check_record)
  },
  workspaceCheckString(value: unknown, pattern: string): WorkspaceCheckEnvelopeJson<string> {
    return callJson({ value, pattern }, wasm.workspace_check_string)
  },
  workspaceCheckInteger(value: unknown, max: number): WorkspaceCheckEnvelopeJson<number> {
    return callJson({ value, max }, wasm.workspace_check_integer)
  },
}

export interface WorkspaceChecksConstants {
  rowPrefix: string
  ownerPrefix: string
  maxIntents: number
  legacySourceBytes: number
  sourceTimeoutMs: number
  headTimeoutMs: number
  reviewTimeoutMs: number
  exportTimeoutMs: number
  sourceUnavailableStatus: number
  sourceUnavailableCode: string
  sourceTimeoutStatus: number
  sourceTimeoutCode: string
  sizeLimitStatus: number
  sizeLimitCode: string
}

export interface WorkspaceChecksGate {
  ok: boolean
  status: number
  code: string
}

export interface WorkspaceChecksMessageGate {
  ok: boolean
  message: string
}

export interface WorkspaceChecksKeys {
  rowKey: string
  ownerKey: string
  sourceKey: string
}

export interface WorkspaceChecksOwner {
  turnID: string
  sessionID: string
  operationID: string
  revisionID: string
}

export interface WorkspaceChecksOwnerResult {
  ok: boolean
  owner: WorkspaceChecksOwner | null
}

export interface WorkspaceChecksBindingDecision {
  kind: "match" | "mismatch" | "invalid"
}

export interface WorkspaceChecksBindingResult {
  ok: boolean
  status: number
  code: string
  binding: unknown | null
}

export interface WorkspaceChecksPublicRequestResult {
  ok: boolean
  kind: "ok" | "error" | "invalid"
  status: number
  code: string
  request: unknown | null
}

export interface WorkspaceChecksFreshnessStatus {
  status: "current" | "stale" | "unknown"
  observedCommitOID: string | null
  observedTreeOID: string | null
}

export interface WorkspaceChecksFreshnessBody {
  requestID: string
  expectedBindingID: string
  commitOID: string
  observedCommitOID: string | null
  observedTreeOID: string | null
  status: "current" | "stale" | "unknown"
  mode: "committed_only"
  checksNotRun: true
  worktreeChanges: "unverified"
  target?: "bound_base"
}

export interface WorkspaceChecksReadStart {
  ok: boolean
  timeoutMs: number
  status: number
  code: string
}

export interface WorkspaceChecksReadChunk {
  size: number
  exceeded: boolean
  status: number
  code: string
}

export interface WorkspaceChecksUploadDescriptor {
  ok: boolean
  bytes: number
  digest: string
  status: number
  code: string
}

export interface WorkspaceChecksStoredStreamLength {
  ok: boolean
  bytes: number
  message: string
}

export interface WorkspaceChecksStreamAccept {
  sourceConflict: boolean
  digestMismatch: boolean
}

export interface WorkspaceChecksOfflineSourceGate {
  ok: boolean
  status: number
  code: string
  algorithm: "SHA-1" | "SHA-256" | ""
}

export interface WorkspaceChecksReuseGate extends WorkspaceChecksGate {
  exported: boolean
}

export interface WorkspaceChecksHeadShape {
  ok: boolean
  status: number
  code: string
  revisionID: string
  commit: string
  tree: string
}

export interface WorkspaceChecksIntentResult {
  ok: boolean
  kind: "ok" | "error" | "invalid"
  status: number
  code: string
  intent: unknown | null
}

export interface WorkspaceChecksListRow {
  kind: "ok" | "error" | "invalid"
  status: number
  code: string
  intent: unknown | null
}

export interface WorkspaceChecksCreateExisting {
  kind: "proceed" | "conflict" | "exported" | "error"
  status: number
  code: string
}

export interface WorkspaceChecksCreateReply {
  status: number
  body: { workspaceCheck: unknown }
}

export interface WorkspaceChecksSnapshotRefusal {
  ok: boolean
  cancel: boolean
  status: number
  code: string
}

export interface WorkspaceChecksGetAction {
  kind: "error" | "reply" | "freshness" | "source"
  status: number
  code: string
  body: { workspaceCheck: unknown } | null
}

export interface WorkspaceChecksRoute {
  kind: "create" | "get" | "method_not_allowed" | "error"
  status: number
  message: string
  allow: string
  code: string
  id: string
  operation: "source" | "freshness" | null
}

export interface WorkspaceChecksErrorReply {
  status: number
  error: string
  code: string
}

export interface WorkspaceChecksReviewEvidence {
  kind: "ok" | "refused" | "unavailable"
  status: number
  message: string
  cancel: boolean
}

export const workspaceChecksBackend = {
  workspaceChecksConstants(): WorkspaceChecksConstants {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_checks_constants(0, 0, out, outLength))) as WorkspaceChecksConstants
  },
  workspaceChecksKeys(input: { workspaceID: string; id: string }): WorkspaceChecksKeys {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_keys(p, l, o, ol))
  },
  workspaceChecksTurnOwnerMatches(input: unknown): boolean {
    const encoded = writeText(jsonForBlood(input))
    return bool(wasm.workspace_checks_turn_owner_matches(encoded.pointer, encoded.length))
  },
  workspaceChecksParseOwner(input: { value: unknown }): WorkspaceChecksOwnerResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_parse_owner(p, l, o, ol))
  },
  workspaceChecksOwnerLookupGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_owner_lookup_gate(p, l, o, ol))
  },
  workspaceChecksBindingDecision(input: unknown): WorkspaceChecksBindingDecision {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_binding_decision(p, l, o, ol))
  },
  workspaceChecksAssertBinding(input: unknown): WorkspaceChecksBindingResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_assert_binding(p, l, o, ol))
  },
  workspaceChecksBindingConflict(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_binding_conflict(p, l, o, ol))
  },
  workspaceChecksPublicRequest(input: { value: unknown }): WorkspaceChecksPublicRequestResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_public_request(p, l, o, ol))
  },
  workspaceChecksFreshnessStatus(input: unknown): WorkspaceChecksFreshnessStatus {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_freshness_status(p, l, o, ol))
  },
  workspaceChecksEmbeddedFreshnessStatus(input: unknown): WorkspaceChecksFreshnessStatus {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_embedded_freshness_status(p, l, o, ol))
  },
  workspaceChecksFreshnessBody(input: unknown): WorkspaceChecksFreshnessBody {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_freshness_body(p, l, o, ol))
  },
  workspaceChecksReadStart(input: unknown): WorkspaceChecksReadStart {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_read_start(p, l, o, ol))
  },
  workspaceChecksReadChunk(input: unknown): WorkspaceChecksReadChunk {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_read_chunk(p, l, o, ol))
  },
  workspaceChecksUploadDescriptor(input: unknown): WorkspaceChecksUploadDescriptor {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_upload_descriptor(p, l, o, ol))
  },
  workspaceChecksStoredSourceMetadata(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_stored_source_metadata(p, l, o, ol))
  },
  workspaceChecksStoredStreamLength(input: unknown): WorkspaceChecksStoredStreamLength {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_stored_stream_length(p, l, o, ol))
  },
  workspaceChecksStreamAccept(input: unknown): WorkspaceChecksStreamAccept {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_stream_accept(p, l, o, ol))
  },
  workspaceChecksSourceMetadata(input: unknown): Record<string, string> {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_source_metadata(p, l, o, ol))
  },
  workspaceChecksStreamSetupInput(input: unknown): WorkspaceChecksMessageGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_stream_setup_input(p, l, o, ol))
  },
  workspaceChecksOfflineSourceGate(input: unknown): WorkspaceChecksOfflineSourceGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_offline_source_gate(p, l, o, ol))
  },
  workspaceChecksOfflineSymlinkGate(input: unknown): WorkspaceChecksMessageGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_offline_symlink_gate(p, l, o, ol))
  },
  workspaceChecksOfflineResultGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_offline_result_gate(p, l, o, ol))
  },
  workspaceChecksSourceAvailableGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_source_available_gate(p, l, o, ol))
  },
  workspaceChecksHeadSourceGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_head_source_gate(p, l, o, ol))
  },
  workspaceChecksRecoverUploadGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_recover_upload_gate(p, l, o, ol))
  },
  workspaceChecksProjectSetupGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_project_setup_gate(p, l, o, ol))
  },
  workspaceChecksProjectSetupBinding(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_project_setup_binding(p, l, o, ol))
  },
  workspaceChecksEmbeddedOwnerGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_embedded_owner_gate(p, l, o, ol))
  },
  workspaceChecksReuseGate(input: unknown): WorkspaceChecksReuseGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_reuse_gate(p, l, o, ol))
  },
  workspaceChecksOwnerHeadGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_owner_head_gate(p, l, o, ol))
  },
  workspaceChecksEmbeddedHeadGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_embedded_head_gate(p, l, o, ol))
  },
  workspaceChecksHeadShape(input: { value: unknown }): WorkspaceChecksHeadShape {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_head_shape(p, l, o, ol))
  },
  workspaceChecksVerifiedSnapshotGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_verified_snapshot_gate(p, l, o, ol))
  },
  workspaceChecksHeadFence(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_head_fence(p, l, o, ol))
  },
  workspaceChecksRequestedIntent(input: unknown): WorkspaceChecksIntentResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_requested_intent(p, l, o, ol))
  },
  workspaceChecksExportUpdate(input: unknown): WorkspaceChecksIntentResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_export_update(p, l, o, ol))
  },
  workspaceChecksMatchSourceGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_match_source_gate(p, l, o, ol))
  },
  workspaceChecksPersistIntentGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_persist_intent_gate(p, l, o, ol))
  },
  workspaceChecksIntentLimit(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_intent_limit(p, l, o, ol))
  },
  workspaceChecksListGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_list_gate(p, l, o, ol))
  },
  workspaceChecksListRow(input: unknown): WorkspaceChecksListRow {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_list_row(p, l, o, ol))
  },
  workspaceChecksEligibleBinding(input: unknown): WorkspaceChecksBindingResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_eligible_binding(p, l, o, ol))
  },
  workspaceChecksBusyGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_busy_gate(p, l, o, ol))
  },
  workspaceChecksCreateExisting(input: unknown): WorkspaceChecksCreateExisting {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_create_existing(p, l, o, ol))
  },
  workspaceChecksCreateReply(input: unknown): WorkspaceChecksCreateReply {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_create_reply(p, l, o, ol))
  },
  workspaceChecksSnapshotRefusal(input: unknown): WorkspaceChecksSnapshotRefusal {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_snapshot_refusal(p, l, o, ol))
  },
  workspaceChecksCryptoKeyGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_crypto_key_gate(p, l, o, ol))
  },
  workspaceChecksWarmGate(input: unknown): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_warm_gate(p, l, o, ol))
  },
  workspaceChecksGetAction(input: unknown): WorkspaceChecksGetAction {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_get_action(p, l, o, ol))
  },
  workspaceChecksSourceRetained(input: { value: unknown }): WorkspaceChecksGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_source_retained(p, l, o, ol))
  },
  workspaceChecksRoute(input: unknown): WorkspaceChecksRoute {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_route(p, l, o, ol))
  },
  workspaceChecksErrorReply(input: unknown): WorkspaceChecksErrorReply {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_error_reply(p, l, o, ol))
  },
  workspaceChecksReviewWarmGate(input: unknown): WorkspaceChecksMessageGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_review_warm_gate(p, l, o, ol))
  },
  workspaceChecksReviewEvidence(input: unknown): WorkspaceChecksReviewEvidence {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_review_evidence(p, l, o, ol))
  },
  workspaceChecksReviewPayload(input: unknown): { body: string } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_checks_review_payload(p, l, o, ol))
  },
}
