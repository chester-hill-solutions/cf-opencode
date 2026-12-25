import { callJson, wasm } from "./runtime.js"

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
