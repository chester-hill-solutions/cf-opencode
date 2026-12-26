import type { RuntimeUseGate } from "../src/conversation/runtime-gate"
import type { RuntimeQuiescenceInput } from "../src/runtime-quiescence"

/** The host must supply the same gate and authenticated identity reader as the warm client. */
export interface IdleProbeBinding extends Pick<RuntimeQuiescenceInput, "client" | "getRuntimeGeneration"> {
  conversationID: string
  turn: { sessionID: string; turnID: string; operationID: string }
  runtimeGeneration: string
  gate: RuntimeUseGate
}

export type IdleObservation = { kind: "observed"; digest: string } | { kind: "unverified" }
export interface IdleProbe {
  readonly result: Promise<IdleObservation>
  wakeOnce(): Promise<boolean>
  cancel(): void
}
