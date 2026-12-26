import { callOut, wasm } from "./runtime.js"

export interface ProviderBrokerWasmExports {
  provider_broker_plan(out: number, length: number): number
  provider_broker_expiry(created: number): number
  provider_broker_admission(active: number, cancelled: number, calls: number, consume: number): 0 | 1 | 2
}

type Plan = {
  issue: ("revision" | "eligible")[]
  matchJob: ("active" | "name")[]
  outcomes: [["deny"], ["reply"], ["increment", "reply"]]
  eligible: ("enabled" | "local" | "model" | "emptyRepo" | "unrestricted")[]
  active: ("agent" | "model" | "submitted" | "running" | "progress" | "conversation" | "execution" | "scopeModel" | "live")[]
  grant: ("sameGrant" | "agent")[]
  settings: ("eligible" | "sameRevision")[]
  access: ("binding" | "enabled" | "local")[]
  proof: ("conversation" | "unexpired")[]
  denied: number
  unavailable: string
}

const plan: Plan = JSON.parse(callOut(wasm.provider_broker_plan))
type Stage = Exclude<keyof Plan, "denied" | "unavailable" | "outcomes">
type Admission = { active: boolean; cancelled: boolean; calls: number; consume: boolean }

export const providerBroker = {
  denied: plan.denied,
  unavailable: plan.unavailable,
  expiry: wasm.provider_broker_expiry,
  check<S extends Stage>(stage: S, read: Record<Plan[S][number], () => boolean>) {
    const guards: Plan[S][number][] = plan[stage]
    return guards.every(guard => read[guard]())
  },
  admission({ active, cancelled, calls, consume }: Admission) {
    const code = wasm.provider_broker_admission(+active, +cancelled, calls, +consume)
    return plan.outcomes[code]
  },
}
