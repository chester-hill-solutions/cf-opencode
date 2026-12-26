import { callOut, wasm } from "./runtime.js"

export interface ProviderBrokerWasmExports {
  repository_requested_usd(): number
  repository_budget_exceeded(spent: number, reserved: number, slots: number, limit: number): 0 | 1
  provider_broker_refusal(status: number): 429 | 503
  provider_broker_plan(out: number, length: number): number
  provider_broker_expiry(created: number): number
  provider_broker_admission(active: number, cancelled: number, calls: number, phase: number): 0 | 1 | 2
}

type Completion = ("charge" | "release" | "serialize" | "fail")[]
type Egress = {
  request: ("probe" | "authorize" | "normalize" | "requireUpstream" | "consume" | "uuid" | "reserve" | "infer")[]
  reported: Completion
  rejected: Completion
  unknown: Completion
  failure: number
  kind: "chat"
  mode: "model"
  prefix: string
  status: "completed"
  store: boolean
  background: boolean
  includeUsage: boolean
}

type Repository = {
  callLimit: 3
  turnPattern: string
  unavailable: string
  operation: "dispatch"
  eligible: ("enabled" | "local" | "pinned" | "dispatch" | "audience")[]
  target: ("key" | "slot")[]
  checkout: ("selection" | "commit")[]
  responsesOK: ("config" | "today")[]
  usage: ("reconciled" | "current" | "budget" | "model" | "isolated")[]
  credential: ("owner" | "revision")[]
  decision: ("allow" | "fingerprint")[]
  prepare: ("stopped" | "pinned" | "inspect" | "intercept")[]
  boot: ("running" | "image" | "label")[]
  session: ("fingerprint" | "conversation" | "live" | "revision" | "generation" | "sameGeneration")[]
  responses: ("configured" | "started")[]
  proof: ("configured" | "version" | "started" | "accounting")[]
  receipt: ("generation" | "binding" | "selection")[]
  label: string
  pin: string
  internet: false
  version: string
  lifetimeMs: number
}

type Plan = {
  repository: Repository
  egress: Egress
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
type Stage = Exclude<keyof Plan, "repository" | "denied" | "unavailable" | "outcomes" | "egress">
type Admission = { active: boolean; cancelled: boolean; calls: number; phase: string | undefined }

function checkGuards<K extends string>(guards: K[], read: Record<K, () => boolean>) {
  return guards.every(guard => read[guard]())
}

export const providerBroker = {
  repository: plan.repository,
  requestedUSD: wasm.repository_requested_usd,
  budgetExceeded: wasm.repository_budget_exceeded,
  checkGuards,
  egress: plan.egress,
  refusal: wasm.provider_broker_refusal,
  denied: plan.denied,
  unavailable: plan.unavailable,
  expiry: wasm.provider_broker_expiry,
  check<S extends Stage>(stage: S, read: Record<Plan[S][number], () => boolean>) {
    const guards: Plan[S][number][] = plan[stage]
    return checkGuards(guards, read)
  },
  admission({ active, cancelled, calls, phase }: Admission) {
    const tag = ["check", "consume", "recheck"].indexOf(phase ?? "")
    const code = wasm.provider_broker_admission(+active, +cancelled, typeof calls === "number" ? calls : NaN, tag)
    return plan.outcomes[code]
  },
}
