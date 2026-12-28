import { callJson, wasm } from "./runtime.js"

interface InteractionConfig {
  timeout: number
  buttons: Record<string, InteractionAction>
  answerPrefix: string
  context: { type: "context"; elements: [{ type: "mrkdwn"; text: string }] }
  section: { type: "section"; text: { type: "mrkdwn"; text: string } }
  tenant: string
  unconfirmed: string
  unacknowledged: string
  updateFailed: string
  errors: Record<string, string>
}

type InteractionAction = (
  | { path: "/permission"; decision: "once" | "always" | "reject" | "allow_repository_inspection" | "use_repository_tools" }
  | { path: "/form"; cancel: boolean }
) & { confirmation?: string }

interface Steps {
  config: { input: undefined; output: InteractionConfig }
  gate: {
    input: { verdict: "allow" | "deny" | "unverifiable" | "wrong_channel"; form: boolean; session: boolean; channel: boolean }
    output: { log: boolean; text: string } | null
  }
}

export const slackInteractivityBackend = {
  slackInteractionPlan<K extends keyof Steps>(step: K, facts: Steps[K]["input"]): Steps[K]["output"] {
    return callJson({ step, ...facts }, (p, l, o, ol) => wasm.slack_interaction_plan(p, l, o, ol))
  },
}
