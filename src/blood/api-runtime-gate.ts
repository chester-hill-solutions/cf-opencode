import { callJson, wasm } from "./runtime.js"

export type RuntimeGateKindJson = "use" | "exclusive"

export interface RuntimeGateTransitionInputJson {
  kind: RuntimeGateKindJson
  runningUses: number
  runningExclusive: boolean
  pendingWriters: number
  epoch: number
  queue: RuntimeGateKindJson[]
}

export interface RuntimeGateTransitionJson {
  runningUses: number
  runningExclusive: boolean
  pendingWriters: number
  epoch: number
  enqueue: boolean
  admitted: RuntimeGateKindJson[]
}

export const runtimeGateBackend = {
  runtimeGateAcquire(input: RuntimeGateTransitionInputJson): RuntimeGateTransitionJson {
    return callJson(input, (p, l, o, ol) => wasm.runtime_gate_acquire(p, l, o, ol))
  },
  runtimeGateRelease(input: RuntimeGateTransitionInputJson): RuntimeGateTransitionJson {
    return callJson(input, (p, l, o, ol) => wasm.runtime_gate_release(p, l, o, ol))
  },
}
