import type { SlackAccessView, SlackPolicy } from "../slack-policy.js"
import { callJson, wasm } from "./runtime.js"

type Operator = Pick<Extract<SlackAccessView, { policy: SlackPolicy }>, "teamID" | "teamAllowed" | "userLimit" | "channels">
type Reply = { action: "reply"; status: number; body: object }
interface Plans {
  key: Reply | { action: "get"; key: string }
  load: Reply | { action: "scope" }
  gate: Reply | { action: "check" } | { action: "operator" }
  operator: { action: "hash"; operator: Operator }
  view: Reply | { action: "badChannels" } | {
    action: "read" | "write"; configured: boolean; policy: SlackPolicy
  }
  write: Reply | { action: "put"; policy: SlackPolicy; selected: number[] }
}

export const slackPolicyStoreBackend = {
  slackPolicyPlan<K extends keyof Plans>(step: K, facts: Record<string, unknown>): Plans[K] {
    return callJson({ step, ...facts }, (p, l, o, ol) => wasm.slack_policy_plan(p, l, o, ol))
  },
}
