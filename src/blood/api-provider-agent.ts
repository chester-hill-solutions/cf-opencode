import { bool, callOut, wasm, writePair, writeText } from "./runtime.js"

export interface ProviderAgentWasmExports {
  provider_agent_plan(out: number, length: number): number
  provider_agent_start(id: number, length: number, retry: number): 0 | 1 | 2
  provider_agent_cancel(hasTurn: number): number
  provider_agent_confirm(cancel: number, ok: number, status: number): number
  provider_agent_observe(same: number, attention: number, size: number, state: number, length: number, settlement: number): 0 | 1 | 2 | 3 | 4 | 5
  provider_agent_question(scoped: number, same: number): number
}

type Plan = {
  prefix: string
  messages: [string, string]
  delivery: "queue"
  transport: "http"
  retry: string
  startMs: number
  cancelMs: number
  readMs: number
  deleteMs: number
  stopError: string
  turnError: string
  questionError: string
  observations: ["failed", "interactive", "cancelled", "pending", "questions", "reply"]
  reply: ["sameTurn", "fits", "digest"]
  finishReason: "stop"
}

const plan: Plan = JSON.parse(callOut(wasm.provider_agent_plan))
type Turn = { id: string; state: string; attention?: string; settlement?: unknown }

// Only bounded protocol tags cross the ABI. Non-string states never match.
function tag(value: unknown) {
  return typeof value === "string" && value.length <= 32 ? value : ""
}

export const providerAgent = {
  ...plan,
  start(id?: string, error?: string) {
    // Preserve RegExp.test coercion on the decoded field.
    const text = id ? String(id) : ""
    const { pointer, length } = writeText(text.length <= 41 ? text : "")
    return wasm.provider_agent_start(pointer, length, +(error === plan.retry))
  },
  cancel(turn?: string) {
    return bool(wasm.provider_agent_cancel(+Boolean(turn)))
  },
  confirmed(operation: "cancel" | "delete", response: Response) {
    return bool(wasm.provider_agent_confirm(+(operation === "cancel"), +response.ok, response.status))
  },
  observe(turn: Turn, expected?: string) {
    const same = turn.id === expected
    const pair = writePair(tag(turn.attention), tag(turn.state))
    return plan.observations[wasm.provider_agent_observe(+same, pair.firstPointer, pair.firstLength,
      pair.secondPointer, pair.secondLength, +Boolean(turn.settlement))]
  },
  question(turn?: string, expected?: string) {
    return bool(wasm.provider_agent_question(+Boolean(turn), +(turn === expected)))
  },
}
