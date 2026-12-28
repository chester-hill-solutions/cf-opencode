import type { TenantAgentRefJson } from "./types.js"
import { callJson, wasm } from "./runtime.js"

type Decision = "allowed" | "denied"
export interface PolicyFacts {
  nullPolicy: boolean
  principal: boolean
  sameTeam: boolean
  configured: boolean
  dm: boolean
  allowDMs: boolean
  mode?: string
  phase: string
  bound?: boolean
  channelListed?: boolean
  userListed?: boolean
}
interface Steps {
  target: { input: { key?: string; channel?: string; user: boolean }; output: Decision | TenantAgentRefJson }
  policy: { input: PolicyFacts; output: Decision | "bindings" | "channels" | "users" | "membership" }
  member: { input: { member?: boolean }; output: Decision | "retry" }
}

export const slackAccessBackend = {
  slackAccessPlan<K extends keyof Steps>(step: K, facts: Steps[K]["input"]): Steps[K]["output"] {
    return callJson({ step, ...facts }, (p, l, o, ol) => wasm.slack_access_plan(p, l, o, ol))
  },
}
