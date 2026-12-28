import { callJson, callText, wasm } from "./runtime.js"

export interface ConversationRuntimeUpgradeArchiveJson {
  key: string
  size: number
  encrypted: boolean
}

export interface ConversationRuntimeUpgradeManifestJson {
  workspace: ConversationRuntimeUpgradeArchiveJson
  state: ConversationRuntimeUpgradeArchiveJson
  createdAt: number
}

export interface ConversationRuntimeUpgradePendingJson {
  planID: string
  conversationID: string
  sessionID: string
  contextDigest: string
  sourceGeneration: string
  targetImage: string
  checkpointManifest: ConversationRuntimeUpgradeManifestJson
  startedAt: number
}

export interface ConversationRuntimeUpgradePlanBodyJson {
  canApply: true
  planID: string
  conversationID: string
  sessionID: string
  sourceGeneration: string
  targetImage: string
  contextDigest: string
  localSnapshotID: string
  centralSnapshotID?: unknown
  checkpointParts: string[]
  note: string
}

export interface ConversationRuntimeUpgradePlanJson {
  pending: ConversationRuntimeUpgradePendingJson
  body: ConversationRuntimeUpgradePlanBodyJson
}

export type ConversationRuntimeUpgradePendingLookupJson =
  | { kind: "none" }
  | { kind: "invalid"; message: string; parse: boolean }
  | { kind: "pending"; pending: ConversationRuntimeUpgradePendingJson }

export interface ConversationRuntimeUpgradeGateJson {
  blocked: boolean
  status: number
  body: unknown
}

export interface ConversationRuntimeUpgradeResponseJson {
  status: number
  body: unknown
}

export type ConversationRuntimeUpgradePlanBlockersJson =
  | { ok: true; status: 0; error: ""; blockers: [] }
  | { ok: false; status: 409 | 503; error: string; blockers: string[] }

export type ConversationRuntimeUpgradeProofCheckJson =
  | { ok: true; error: ""; generation: string; recordPersistence: boolean }
  | { ok: false; error: string; generation: null; recordPersistence: false }

export interface ConversationRuntimeUpgradeCheckJson {
  ok: boolean
  error: string
}

export type ConversationRuntimeUpgradeApplyPlanDecisionJson =
  | { action: "respond"; status: number; body: unknown }
  | { action: "continue" }

export type ConversationRuntimeUpgradeApplyReplayJson =
  | { action: "replay"; status: number; body: unknown }
  | { action: "continue" }

export type ConversationRuntimeUpgradeApplyContainerGateJson =
  | { action: "respond"; status: number; body: unknown }
  | { action: "continue" }

export type ConversationRuntimeUpgradeApplyReceiptJson =
  | { action: "respond"; status: number; body: unknown }
  | { action: "complete"; status: number; body: unknown }

export type ConversationRuntimeUpgradeErrorCode =
  | "live_operation"
  | "resume_blocked"
  | "plan_changed"
  | "checkpoint_failed"
  | "split_checkpoint_required"
  | "port_changed"
  | "session_changed"
  | "another_pending"
  | "stream_not_drained"
  | "container_unavailable"
  | "target_changed"
  | "stop_unconfirmed"
  | "lease_pending"
  | "restored_incomplete"

export const conversationRuntimeUpgradesBackend = {
  conversationRuntimeUpgradePendingLookup(input: unknown): ConversationRuntimeUpgradePendingLookupJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_pending_lookup(p, l, o, ol))
  },
  conversationRuntimeUpgradeHasPending(input: unknown): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_has_pending(p, l, o, ol))
  },
  conversationRuntimeUpgradeLiveGate(input: unknown): ConversationRuntimeUpgradeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_live_gate(p, l, o, ol))
  },
  conversationRuntimeUpgradePreviewPending(input: unknown): ConversationRuntimeUpgradeResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_preview_pending(p, l, o, ol))
  },
  conversationRuntimeUpgradeResumeBlocked(input: unknown): ConversationRuntimeUpgradeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_resume_blocked(p, l, o, ol))
  },
  conversationRuntimeUpgradePlanBlockers(input: unknown): ConversationRuntimeUpgradePlanBlockersJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_plan_blockers(p, l, o, ol))
  },
  conversationRuntimeUpgradeLocalSnapshotPayload(input: unknown): string {
    return callText((p, l, o, ol) => wasm.conversation_runtime_upgrade_local_snapshot_payload(p, l, o, ol), JSON.stringify(input) ?? "null")
  },
  conversationRuntimeUpgradePlanCorePayload(input: unknown): string {
    return callText((p, l, o, ol) => wasm.conversation_runtime_upgrade_plan_core_payload(p, l, o, ol), JSON.stringify(input) ?? "null")
  },
  conversationRuntimeUpgradePlan(input: unknown): ConversationRuntimeUpgradePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_plan(p, l, o, ol))
  },
  conversationRuntimeUpgradeProofCheck(input: unknown): ConversationRuntimeUpgradeProofCheckJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_proof_check(p, l, o, ol))
  },
  conversationRuntimeUpgradeRuntimeAvailability(input: unknown): ConversationRuntimeUpgradeCheckJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_runtime_availability(p, l, o, ol))
  },
  conversationRuntimeUpgradeQuiescenceProofGate(input: unknown): ConversationRuntimeUpgradeCheckJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_quiescence_proof_gate(p, l, o, ol))
  },
  conversationRuntimeUpgradeAfterCheckpointGate(input: unknown): ConversationRuntimeUpgradeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_after_checkpoint_gate(p, l, o, ol))
  },
  conversationRuntimeUpgradePreviewDraftResponse(input: unknown): ConversationRuntimeUpgradeResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_preview_draft_response(p, l, o, ol))
  },
  conversationRuntimeUpgradePreviewErrorResponse(input: unknown): ConversationRuntimeUpgradeResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_preview_error_response(p, l, o, ol))
  },
  conversationRuntimeUpgradeErrorResponse(input: unknown): ConversationRuntimeUpgradeResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_error_response(p, l, o, ol))
  },
  conversationRuntimeUpgradeApplyPlanDecision(input: unknown): ConversationRuntimeUpgradeApplyPlanDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_apply_plan_decision(p, l, o, ol))
  },
  conversationRuntimeUpgradeApplyReplay(input: unknown): ConversationRuntimeUpgradeApplyReplayJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_apply_replay(p, l, o, ol))
  },
  conversationRuntimeUpgradeApplyPendingDecision(input: unknown): ConversationRuntimeUpgradeApplyPlanDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_apply_pending_decision(p, l, o, ol))
  },
  conversationRuntimeUpgradeApplyContainerGate(input: unknown): ConversationRuntimeUpgradeApplyContainerGateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_apply_container_gate(p, l, o, ol))
  },
  conversationRuntimeUpgradeApplyReceipt(input: unknown): ConversationRuntimeUpgradeApplyReceiptJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_apply_receipt(p, l, o, ol))
  },
  conversationRuntimeUpgradeApplyErrorResponse(input: unknown): ConversationRuntimeUpgradeResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_apply_error_response(p, l, o, ol))
  },
  conversationRuntimeUpgradeCheckpointGate(input: unknown): ConversationRuntimeUpgradeCheckJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_checkpoint_gate(p, l, o, ol))
  },
  conversationRuntimeUpgradeQuiescenceFailure<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_upgrade_quiescence_failure(p, l, o, ol))
  },
}
