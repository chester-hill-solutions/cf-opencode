import { callOut, wasm } from "./runtime.js"
import { providerBroker } from "./api-provider-broker.js"

export interface RepositoryBrokerCallsWasmExports {
  repository_call_plan(out: number, length: number): number
}

type RecoveryGuard = "settled" | "reconciled" | "reserving" | "held" | "settling"
type RecoveryAction = "return" | "reserve" | "finish" | "verify" | "refresh"
type CallPlan = {
  state: "repository-broker:v1"
  admit: ("generation" | "capacity" | "live" | "history")[]
  prior: ("different" | "settled")[]
  dispatch: ["reserving", "uncertain"]
  settle: ["uncertain", "settling"]
  release: ["reserving", "settling"]
  finish: ["settling", "settled"]
  reconcile: ["uncertain", "reconciled"]
  receipt: ("cleared" | "identified" | "date" | "reservation" | "session" | "conversation")[]
  recovery: { guards: RecoveryGuard[]; action: RecoveryAction }[]
}

const plan: CallPlan = JSON.parse(callOut(wasm.repository_call_plan))
export const repositoryCalls = {
  ...plan,
  checkGuards: providerBroker.checkGuards,
  recover(read: Record<RecoveryGuard, () => boolean>) {
    return plan.recovery.find(rule => providerBroker.checkGuards(rule.guards, read))?.action
  },
}
