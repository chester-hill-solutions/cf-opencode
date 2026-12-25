import { callJson, wasm } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface TicketIntakeResponsePlanJson {
  status: number
  json: boolean
  body: unknown
  allow: string | null
}

export type TicketIntakeRequestPlanJson =
  | { action: "reply"; issue: number; response: TicketIntakeResponsePlanJson }
  | { action: "lookup" | "parse"; issue: number; response: null }

export interface TicketIntakeStorageKeyJson {
  key: string
}

export type TicketIntakeDecisionJson =
  | { action: "reply"; response: TicketIntakeResponsePlanJson }
  | { action: "continue"; response: null }

export const ticketIntakeWorkBackend = {
  ticketIntakePath(path: string): boolean {
    return callFlag({ path }, wasm.ticket_intake_path)
  },
  ticketIntakeRequestPlan(input: { method: string; issueQuery: string | null }): TicketIntakeRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_request_plan(p, l, o, ol))
  },
  ticketIntakeStorageKey(input: { receiptKey: string }): TicketIntakeStorageKeyJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_storage_key(p, l, o, ol))
  },
  ticketIntakeInvalidRecordPlan(): TicketIntakeResponsePlanJson {
    return callJson({}, (p, l, o, ol) => wasm.ticket_intake_invalid_record_plan(p, l, o, ol))
  },
  ticketIntakeLookupPlan(input: { turnID: unknown; keyPresent: boolean; key: unknown }): TicketIntakeResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_lookup_plan(p, l, o, ol))
  },
  ticketIntakePriorPlan(input: { prior: unknown; keyPresent: boolean; key: unknown }): TicketIntakeDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_prior_plan(p, l, o, ol))
  },
  ticketIntakeBindingGate(input: { state: unknown; repository: string }): TicketIntakeDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_binding_gate(p, l, o, ol))
  },
  ticketIntakeEnqueuePlan(input: { outcomeKind: string }): TicketIntakeDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_enqueue_plan(p, l, o, ol))
  },
  ticketIntakeReceiptPlan(input: {
    turnID: unknown
    keyPresent: boolean
    key: unknown
    replayed: boolean
  }): TicketIntakeResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.ticket_intake_receipt_plan(p, l, o, ol))
  },
}
