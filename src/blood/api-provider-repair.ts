import { callJson, wasm } from "./runtime.js"
import { callBoolJson } from "./stored-json.js"

export type ProviderRepairDecisionJson<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; status: number }

export interface ProviderRepairConstantsJson {
  prefix: string
  pending: string
  latest: string
  bundleKind: string
  responseError: string
  maxSourceEntries: number
  maxKeyLabel: number
  maxKeyBytes: number
  maxKeyJson: number
  maxCapsuleBytes: number
  maxRepairs: number
  maxRequestBytes: number
  maxCredentialBytes: number
  maxListLimit: number
}

export interface ProviderRepairIdentityJson {
  sessionID: string | null
  repositoryBindingID: string | null
}

export interface ProviderRepairRequestJson {
  requestID: string
  previewID: string
  sourceCredentialID: string
  expectedCurrentCredentialID: string
}

export interface ProviderRepairRecordJson extends ProviderRepairRequestJson {
  schemaVersion: 1
  status: "pending" | "complete"
  createdAt: number
  completedAt: number | null
  sourceFingerprint: string
  previousFingerprint: string
  sessionID: string | null
  repositoryBindingID: string | null
}

export interface ProviderRepairPreviewFieldsJson {
  sourceCredentialID: string
  expectedCurrentCredentialID: string
  sourceFingerprint: string
  previousFingerprint: string
  sessionID: string | null
  repositoryBindingID: string | null
  [key: string]: unknown
}

export interface ProviderRepairPreviewPlanJson {
  hashInput: string
  preview: ProviderRepairPreviewFieldsJson
}

export type ProviderRepairPriorSelectionJson<TCredential = Record<string, unknown>> =
  | { present: true; credential: TCredential }
  | { present: false; credential: null }

export type ProviderRepairExistingPlanJson<TRow = Record<string, unknown>> =
  | { action: "historical"; repair: TRow }
  | { action: "proceed"; allowCheckpointPending: boolean }

export type ProviderRepairRoutePlanJson =
  | { action: "disabled"; status: number; body: { error: string } }
  | { action: "method"; status: number; text: string; allow: string }
  | { action: "get" }
  | { action: "proceed" }

export interface ProviderRepairErrorReplyJson {
  status: number
  body: { error: string; code: string }
}

export interface ProviderRepairGatewayInput {
  objectPresent: boolean
  customMetadata?: unknown
  previewID?: string
  size?: unknown
  mayWrite?: boolean
}

export const providerRepairBackend = {
  providerRepairConstants(): ProviderRepairConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.provider_repair_constants(p, l, o, ol))
  },
  providerRepairStable(input: { value: unknown }): ProviderRepairDecisionJson<string> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_stable(p, l, o, ol))
  },
  providerRepairKeyCredential<TCredential = Record<string, unknown>>(input: { value: unknown }): ProviderRepairDecisionJson<TCredential> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_key_credential(p, l, o, ol))
  },
  providerRepairParseRequest(input: { value: unknown }): ProviderRepairDecisionJson<ProviderRepairRequestJson> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_parse_request(p, l, o, ol))
  },
  providerRepairParseRepair(input: { value: unknown }): ProviderRepairDecisionJson<ProviderRepairRecordJson> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_parse_repair(p, l, o, ol))
  },
  providerRepairSelected<TCredential = Record<string, unknown>>(input: { credentials: unknown; integration: unknown }): ProviderRepairDecisionJson<TCredential> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_selected(p, l, o, ol))
  },
  providerRepairSource<TCredential = Record<string, unknown>>(input: { value: unknown; id: string }): ProviderRepairDecisionJson<TCredential> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_source(p, l, o, ol))
  },
  providerRepairPriorSelection<TCredential = Record<string, unknown>>(input: {
    credentials: unknown
    sourceCredentialID: string
  }): ProviderRepairDecisionJson<ProviderRepairPriorSelectionJson<TCredential>> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_prior_selection(p, l, o, ol))
  },
  providerRepairIdentity(input: { state: unknown }): ProviderRepairDecisionJson<ProviderRepairIdentityJson> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_identity(p, l, o, ol))
  },
  providerRepairPreviewPlan(input: {
    source: unknown
    current: unknown
    identity: unknown
    sourceFingerprint: string
    previousFingerprint: string
  }): ProviderRepairDecisionJson<ProviderRepairPreviewPlanJson> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_preview_plan(p, l, o, ol))
  },
  providerRepairCapsuleKey(input: { id: string; requestID: string }): string {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_capsule_key(p, l, o, ol))
  },
  providerRepairCapsuleReadGate(input: ProviderRepairGatewayInput): ProviderRepairDecisionJson<"read" | "write"> {
    return callJson({ customMetadata: null, previewID: "", size: null, mayWrite: false, ...input },
      (p, l, o, ol) => wasm.provider_repair_capsule_read_gate(p, l, o, ol))
  },
  providerRepairEligible(input: {
    blocked: boolean
    state: unknown
    allowCheckpointPending?: boolean
  }): ProviderRepairDecisionJson<null> {
    return callJson({ allowCheckpointPending: false, ...input }, (p, l, o, ol) => wasm.provider_repair_eligible(p, l, o, ol))
  },
  providerRepairCaptureGate(input: { captured: boolean }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_capture_gate(p, l, o, ol))
  },
  providerRepairCheckpointVerified(input: { state: unknown }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_checkpoint_verified(p, l, o, ol))
  },
  providerRepairHistoryGate(input: { identity: unknown; row: unknown }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_history_gate(p, l, o, ol))
  },
  providerRepairCapsuleBundleGate(input: {
    credentialID: unknown
    sourceCredentialID: unknown
    actualFingerprint: unknown
    sourceFingerprint: unknown
  }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_capsule_bundle_gate(p, l, o, ol))
  },
  providerRepairSourceFingerprintGate(input: { actualFingerprint: string; expectedFingerprint: string }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_source_fingerprint_gate(p, l, o, ol))
  },
  providerRepairDestinationFingerprintGate(input: { actualFingerprint: string; expectedFingerprint: string }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_destination_fingerprint_gate(p, l, o, ol))
  },
  providerRepairCurrentGate(input: {
    currentID: string
    currentFingerprint: string
    row: unknown
  }): ProviderRepairDecisionJson<"active" | "rotate"> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_current_gate(p, l, o, ol))
  },
  providerRepairActivationGate(input: { selectedID: string; selectedFingerprint: string; row: unknown }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_activation_gate(p, l, o, ol))
  },
  providerRepairRestoredGate(input: { selectedID: string; selectedFingerprint: string; row: unknown }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_restored_gate(p, l, o, ol))
  },
  providerRepairPendingGate(input: { hasPending: boolean }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_pending_gate(p, l, o, ol))
  },
  providerRepairWarmGate(input: { warmPortPresent: boolean }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_warm_gate(p, l, o, ol))
  },
  providerRepairPrepareGate(input: { stopStreamResolved: boolean; cryptoKeyPresent: boolean }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_prepare_gate(p, l, o, ol))
  },
  providerRepairPreviewMatchGate(input: { preview: unknown; body: unknown }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_preview_match_gate(p, l, o, ol))
  },
  providerRepairPendingLimitGate(input: { pending: unknown; listSize: number }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_pending_limit_gate(p, l, o, ol))
  },
  providerRepairPendingChangedGate(input: { pending: unknown; requestID: string }): ProviderRepairDecisionJson<null> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_pending_changed_gate(p, l, o, ol))
  },
  providerRepairHasPending(input: {
    pendingPresent: boolean
    rowPresent: boolean
    row?: unknown
  }): ProviderRepairDecisionJson<boolean> {
    return callJson({ row: null, ...input }, (p, l, o, ol) => wasm.provider_repair_has_pending(p, l, o, ol))
  },
  providerRepairVerifyRow(input: { rowPresent: boolean; row?: unknown }): ProviderRepairDecisionJson<ProviderRepairRecordJson> {
    return callJson({ row: null, ...input }, (p, l, o, ol) => wasm.provider_repair_verify_row(p, l, o, ol))
  },
  providerRepairExistingPlan<TRow = Record<string, unknown>>(input: {
    bodyPresent: boolean
    body?: unknown
    existing?: TRow | null
  }): ProviderRepairDecisionJson<ProviderRepairExistingPlanJson<TRow>> {
    return callJson({ body: null, existing: null, ...input }, (p, l, o, ol) => wasm.provider_repair_existing_plan(p, l, o, ol))
  },
  providerRepairSourceSelect(input: { body?: unknown; query: string | null }): ProviderRepairDecisionJson<string> {
    return callJson({ body: null, ...input }, (p, l, o, ol) => wasm.provider_repair_source_select(p, l, o, ol))
  },
  providerRepairGetRequestGate(input: { requestID: string }): ProviderRepairDecisionJson<string> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_get_request_gate(p, l, o, ol))
  },
  providerRepairRoute(input: { enabled: boolean; method: string; hasRequestID: boolean }): ProviderRepairRoutePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_route(p, l, o, ol))
  },
  providerRepairNewRepair<TRow = ProviderRepairRecordJson>(input: {
    body: ProviderRepairRequestJson
    preview: Record<string, unknown>
    createdAt: number
  }): ProviderRepairDecisionJson<TRow> {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_new_repair(p, l, o, ol))
  },
  providerRepairCompleteRow<TRow = ProviderRepairRecordJson>(input: { row: TRow; completedAt: number }): TRow {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_complete_row(p, l, o, ol))
  },
  providerRepairCreateRequest<TValue = unknown>(input: { credential: unknown }): {
    id: string
    integrationID: "opencode"
    label: string
    value: TValue
    activate: false
  } {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_create_request(p, l, o, ol))
  },
  providerRepairActivateRequest(input: { credential: unknown }): { credentialID: string } {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_activate_request(p, l, o, ol))
  },
  providerRepairGetReply<TRow = Record<string, unknown>>(input: { repair: TRow | null }): { repair: TRow | null } {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_get_reply(p, l, o, ol))
  },
  providerRepairPreviewReply<TPayload = Record<string, unknown>>(input: { preview: Record<string, unknown> }): TPayload {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_preview_reply(p, l, o, ol))
  },
  providerRepairResultReply<TRow = Record<string, unknown>>(input: { repair: TRow; historical: boolean }): {
    repair: TRow
    historicalReceipt?: true
  } {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_result_reply(p, l, o, ol))
  },
  providerRepairErrorReply(input: { known: boolean; code: string; status: number }): ProviderRepairErrorReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.provider_repair_error_reply(p, l, o, ol))
  },
  providerRepairLatestTruthy(input: { latest: unknown }): boolean {
    return callBoolJson({ latest: input.latest ?? null }, wasm.provider_repair_latest_truthy)
  },
}
