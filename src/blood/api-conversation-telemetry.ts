import { callJson, callOut, wasm } from "./runtime.js"

const traceSentinel = new RegExp(callOut(wasm.worker_trace_sentinel))

export function workerTraceId(id: string | undefined): string | undefined {
  return id && !traceSentinel.test(id) ? id : undefined
}

export type ConversationTelemetryComponent =
  | "admission"
  | "turns"
  | "checkpoints"
  | "recovery"
  | "leases"
  | "permissions"
  | "runtime"

export type ConversationTelemetryFieldValue = string | number

export type ConversationTelemetryPlanJson =
  | { emit: false }
  | {
      emit: true
      event: string
      component: ConversationTelemetryComponent
      fields: [string, ConversationTelemetryFieldValue][]
    }

export type ConversationTelemetryTraceJson =
  | { present: false }
  | { present: true; traceId: string }

export const conversationTelemetryBackend = {
  conversationTelemetryPlan(input: unknown): ConversationTelemetryPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_telemetry_plan(p, l, o, ol))
  },
  conversationTelemetryTraceId(value: unknown): ConversationTelemetryTraceJson {
    return callJson(value, (p, l, o, ol) => wasm.conversation_telemetry_trace_id(p, l, o, ol))
  },
}
