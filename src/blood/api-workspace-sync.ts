import { bool, callJson, callOut, jsonForBlood, wasm, writeText } from "./runtime.js"

export interface WorkspaceSyncConstants {
  storageKey: string
  intervalMs: number
  modeScheduleMs: number
  controlTimeoutMs: number
  methodMessage: string
  allow: string
  invalidModeMessage: string
  unboundMessage: string
  manualUnavailableMessage: string
  manualBusyMessage: string
}

export interface WorkspaceSyncModeParse {
  ok: boolean
  mode: string
  status: number
  error: string
}

export interface WorkspaceSyncGate {
  ok: boolean
  status: number
  error: string
}

export interface WorkspaceSyncRoute {
  kind: "get" | "post" | "put" | "method_not_allowed"
  status: number
  message: string
  allow: string
}

export interface WorkspaceSyncEffects {
  schedule: boolean
  delayMs: number
  cancel: boolean
}

export interface WorkspaceSyncArmPlan {
  schedule: boolean
  delayMs: number
}

export interface WorkspaceSyncAutomaticResult {
  reschedule: boolean
  delayMs: number
}

export interface WorkspaceSyncDecision {
  done: boolean
  outcome: string
  cancelBody: boolean
}

export interface WorkspaceSyncControlPlan {
  method: string
  contentType: string
  body: string
  redirect: "manual" | "follow" | "error"
  timeoutMs: number
}

function boolOut(input: unknown, invoke: (input: number, length: number) => number): boolean {
  const encoded = writeText(jsonForBlood(input))
  return bool(invoke(encoded.pointer, encoded.length))
}

export const workspaceSyncBackend = {
  workspaceSyncMode(value: unknown): boolean {
    return boolOut(value, wasm.workspace_sync_mode)
  },
  workspaceSyncCommit(value: unknown): boolean {
    return boolOut(value, wasm.workspace_sync_commit)
  },
  workspaceSyncOutcome(value: unknown): boolean {
    return boolOut(value, wasm.workspace_sync_outcome)
  },
  workspaceSyncConstants(): WorkspaceSyncConstants {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_sync_constants(0, 0, out, outLength))) as WorkspaceSyncConstants
  },
  workspaceSyncBinding<T>(input: unknown): { kind: "none" | "bound" | "invalid"; binding: T | null } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_binding(p, l, o, ol))
  },
  workspaceSyncStatus<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_status(p, l, o, ol))
  },
  workspaceSyncStored<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_stored(p, l, o, ol))
  },
  workspaceSyncRoute(input: unknown): WorkspaceSyncRoute {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_route(p, l, o, ol))
  },
  workspaceSyncGetPlan<T>(input: unknown): { read: boolean; status: T } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_get_plan(p, l, o, ol))
  },
  workspaceSyncParseMode(input: unknown): WorkspaceSyncModeParse {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_parse_mode(p, l, o, ol))
  },
  workspaceSyncModeBinding(input: unknown): WorkspaceSyncGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_mode_binding(p, l, o, ol))
  },
  workspaceSyncStatusMode<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_status_mode(p, l, o, ol))
  },
  workspaceSyncModeWarm(input: unknown): boolean {
    return boolOut(input, wasm.workspace_sync_mode_warm)
  },
  workspaceSyncModeEffects(input: unknown): WorkspaceSyncEffects {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_mode_effects(p, l, o, ol))
  },
  workspaceSyncManualEligibility(input: unknown): WorkspaceSyncGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_manual_eligibility(p, l, o, ol))
  },
  workspaceSyncManualBusy(input: unknown): WorkspaceSyncGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_manual_busy(p, l, o, ol))
  },
  workspaceSyncAutomaticGate(input: unknown): boolean {
    return boolOut(input, wasm.workspace_sync_automatic_gate)
  },
  workspaceSyncAutomaticMode(input: unknown): boolean {
    return boolOut(input, wasm.workspace_sync_automatic_mode)
  },
  workspaceSyncAutomaticRecord(input: unknown): boolean {
    return boolOut(input, wasm.workspace_sync_automatic_record)
  },
  workspaceSyncArmRead(input: unknown): boolean {
    return boolOut(input, wasm.workspace_sync_arm_read)
  },
  workspaceSyncArmPlan(input: unknown): WorkspaceSyncArmPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_arm_plan(p, l, o, ol))
  },
  workspaceSyncAutomaticResult(input: unknown): WorkspaceSyncAutomaticResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_automatic_result(p, l, o, ol))
  },
  workspaceSyncRecordUpdate<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_record_update(p, l, o, ol))
  },
  workspaceSyncAfterHead(input: unknown): WorkspaceSyncDecision {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_after_head(p, l, o, ol))
  },
  workspaceSyncAfterTarget(input: unknown): WorkspaceSyncDecision {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_after_target(p, l, o, ol))
  },
  workspaceSyncControlPlan(input: unknown): WorkspaceSyncControlPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_control_plan(p, l, o, ol))
  },
  workspaceSyncAfterControl(input: unknown): WorkspaceSyncDecision {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_after_control(p, l, o, ol))
  },
  workspaceSyncResponseOutcome<T = string>(input: unknown): { outcome: T } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_sync_response_outcome(p, l, o, ol))
  },
}
