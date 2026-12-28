import type { ConversationState } from "../conversation-state.js"
import { HistoryRole, HistoryStep } from "./wasm-session-host.js"
import { bool, callJson, wasm, writeText } from "./runtime.js"

export { ObservationPlan } from "./wasm-session-host.js"

export type SessionHostPrepareEffect = "check_internet" | "prepare_workspace_repository_if_present" | "verify_accounting_policy"
export type SessionHostSubmitEffect = "native_use" | "prompt" | "check_internet" | "harness_submit" | "verify_receipt"

export interface SessionHostPlanInputJson {
  embedded: boolean
}

export interface SessionHostPlanJson {
  mode: "native" | "embedded"
  available: "native" | "true"
  use: "native" | "checked"
  warm: "native" | "use"
  prepare: "native" | "embedded"
  beforeDispatch: "native" | "prepare"
  prepareEffects: SessionHostPrepareEffect[]
  submitEffects: SessionHostSubmitEffect[]
}

export interface SessionHostNativeSubmitInputJson {
  operationID?: string
  source?: unknown
}

export interface SessionHostNativeSubmitJson {
  delivery: "queue"
  messageId: string
  metadataSource: unknown
  fields: Array<"sessionID" | "text" | "delivery" | "id" | "metadata">
}

export interface SessionHostReceiptInputJson {
  receipt?: unknown
  expectedSession?: string
  expectedOperationId?: string
}

export interface SessionHostReceiptJson {
  ok: boolean
  kind: "ok" | "mismatch" | "type_error"
  error: string
}

export const sessionHostBackend = {
  sessionHostPlan(input: SessionHostPlanInputJson): SessionHostPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.session_host_plan(p, l, o, ol))
  },
  sessionHostNativeSubmit(input: SessionHostNativeSubmitInputJson): SessionHostNativeSubmitJson {
    return callJson(input, (p, l, o, ol) => wasm.session_host_native_submit(p, l, o, ol))
  },
  sessionHostReceipt(input: SessionHostReceiptInputJson): SessionHostReceiptJson {
    return callJson(input, (p, l, o, ol) => wasm.session_host_receipt(p, l, o, ol))
  },
}

function message(value: unknown): value is { type: string; id: string; sessionID?: string } {
  return typeof value === "object" && value !== null && "type" in value && "id" in value &&
    typeof value.type === "string" && typeof value.id === "string"
}

// Keep message bodies, IDs and session validation in the host. Blood sees
// role and equality flags only, one item at a time, with no shared scratch.
function historyStep(state: HistoryStep, item: { type: unknown; id?: unknown }, prompt: string, assistant?: string) {
  if (item.type === "user") return wasm.session_host_history(state, HistoryRole.User, item.id === prompt)
  if (item.type === "assistant") return wasm.session_host_history(state, HistoryRole.Assistant, item.id === assistant)
  return wasm.session_host_history(state, HistoryRole.Other, false)
}

export function acceptedPrompt(messages: unknown[], sessionID: string, operationID: string, baseline?: string) {
  let state = baseline ? HistoryStep.ReceiptBaseline : HistoryStep.ReceiptPrompt
  const prompt = `msg_${operationID}`
  for (const item of messages) {
    if (!message(item)) return false
    if (item.sessionID !== undefined && item.sessionID !== sessionID) return false
    state = historyStep(state, item, prompt, baseline)
    if (state === HistoryStep.Reject) return false
  }
  return state === HistoryStep.ReceiptFound
}

export function activeAssistantMessage(messages: unknown[], baseline: string | undefined, prompt: string, reply: string) {
  let state = baseline ? HistoryStep.ToolBaseline : HistoryStep.ToolPrompt
  for (const item of messages) {
    if (typeof item !== "object" || item === null || Array.isArray(item) || !("type" in item)) continue
    state = historyStep(state, item, prompt, state === HistoryStep.ToolReply ? reply : baseline)
    if (state === HistoryStep.Reject) return false
    if (state === HistoryStep.ToolFound) return true
  }
  return false
}

// Pass presence bits only. The host compares exact IDs inside the transaction.
export function observationPlan(state: ConversationState) {
  const hold = state.budgetReservation
  const phase = state.phase === "running" ? 1 : state.phase === "settling" ? 2 : 0
  const owner = Number(!!hold?.dispatched) | Number(!!state.sessionID) << 1 |
    Number(!!hold?.reservationID) << 2 | Number(!!hold?.date) << 3
  const turn = Number(!!state.closedTurn) | Number(!!state.settlementError) << 1 |
    Number(!!state.turnID) << 2 | Number(!!state.turnRetry) << 3
  return wasm.session_host_observation(phase, owner, turn)
}

export function observationPollReason(reason?: string) {
  if (typeof reason !== "string" || reason.length > 64) return false
  const { pointer, length } = writeText(reason)
  return bool(wasm.session_host_poll_reason(pointer, length))
}
