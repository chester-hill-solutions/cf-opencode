import { callJson, wasm } from "./runtime.js"

export interface ChannelModelWasmExports {
  channel_model_reservation(): 0.266
  channel_model_cost(input: number, output: number, total: number, cached: number, written: number): number
  channel_model_plan(input: number, length: number, out: number, outLength: number): number
}

interface Plans {
  key: "grant" | "rejected"
  authority: "send" | "deny"
  response: "decode" | "rejected" | "unknown"
  completion: "reported" | "unknown"
  reserve: "status" | "read"
  reservation: "held" | "Reservation unavailable"
  settle: "usage" | "release"
  usage: "release" | "Usage write unavailable"
  release: "done" | "Release unavailable"
}

type Facts =
  | { stage: "key"; key: boolean; aborted: boolean }
  | { stage: "authority" | "reserve" | "usage" | "release"; ok: boolean }
  | { stage: "response"; ok: boolean; status: number }
  | { stage: "completion"; choices: number; assistant: boolean; ok: boolean; secretMatch: boolean
      tools: boolean; count: number; functions: boolean; identifiers: boolean; longestID: number; longestName: number }
  | { stage: "reservation"; ok: boolean; matches: boolean; dated: boolean }
  | { stage: "settle"; charged: boolean }

export const channelModelBackend = {
  channelModelReservation: wasm.channel_model_reservation,
  channelModelCost: wasm.channel_model_cost,
  channelModelPlan<F extends Facts>(facts: F): Plans[F["stage"]] {
    return callJson(facts, wasm.channel_model_plan)
  },
}
