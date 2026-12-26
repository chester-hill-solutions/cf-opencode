import { callJson, wasm } from "./runtime.js"

export interface ChannelJobsWasmExports {
  channel_job_plan(input: number, length: number, out: number, outLength: number): number
}

type State = { status: string; agent: boolean; submitted: boolean }
type Model = { hold: boolean; settlement: boolean; upstream: boolean; submitted: boolean }
type Facts =
  | { stage: "command"; saved: false; action: string; initial: boolean }
  | { stage: "command"; saved: true; action: string; owner: boolean; expired: boolean
      conflict: boolean; store: boolean; background: boolean; status: string }
  | { stage: "grant"; ok: boolean; agent: boolean }
  | { stage: "settings"; ok: boolean; model: boolean; enabled: boolean }
  | { stage: "broker" | "clean" | "authority" | "recheck"; ok: boolean }
  | ({ stage: "alarm"; saved: boolean; expired: boolean } & State)
  | ({ stage: "advance"; agent: boolean; enabled: boolean; broker: boolean } & Model)
  | { stage: "stop"; stop: string; cancelled: boolean; age: number }
  | { stage: "run"; stop: string; submitted: boolean; agent: boolean; prompt: boolean; model: boolean; turn: boolean }
  | { stage: "started"; retry: boolean; turn: boolean; limited: boolean }
  | { stage: "observed"; outcome: "completed" | "failed" | "cancelled" | "interactive" | "pending"; stop: string; finish?: string }
  | ({ stage: "model" } & Model)
  | { stage: "reserved"; ok: boolean; limited: boolean }
  | { stage: "dispatch"; cancelled: boolean }
  | { stage: "inferred"; outcome: "reported" | "rejected" | "unknown" }
  | { stage: "settled"; cancelled: boolean; result: boolean; finish?: string }
  | { stage: "finish"; age: number; status: string }
  | ({ stage: "schedule" } & State)
  | { stage: "recover"; age: number }

type Effect =
  | "error" | "create" | "markCancel" | "wake" | "reply" | "denied" | "settings" | "throw" | "select" | "broker" | "isolate"
  | "absent" | "purge" | "advance" | "expiry" | "bounded" | "clean" | "save" | "stop" | "checkCancel" | "authorize"
  | "run" | "in_progress" | "model" | "cancelAgent" | "observe" | "submitted" | "start" | "replay" | "turn" | "dropInput"
  | "reserve" | "hold" | "dispatch" | "recheck" | "infer" | "report" | "reject" | "settle" | "release"
  | "failed" | "completed" | "incomplete" | "cancelled" | "result"

export interface ChannelJobPlan {
  effects: Effect[]
  delay: number
  code: string
  message: string
  status: number
}

export const channelJobsBackend = {
  channelJobPlan(facts: Facts): ChannelJobPlan {
    return callJson(facts, wasm.channel_job_plan)
  },
}
