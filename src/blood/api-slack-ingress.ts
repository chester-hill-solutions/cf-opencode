import { callJson, wasm } from "./runtime.js"

type Reply = { action: "respond"; status: number; body: string }
interface Plans {
  method: Reply | { action: "configure" }
  signature: Reply | { action: "route" }
  reply: "reply" | "ignore" | "invalidText"
  gate: Reply | { action: "verify" }
  route: Reply | { action: "claim" } | { action: "events" | "interactivity"; lookup: { newThreads: "false" } | null }
  ownership: { error: string } | { owned: boolean }
  canary: Reply | { action: "dispatch" | "forward" }
  envelope: Reply | { action: "challenge" | "actor" }
  target: { action: "ignore" | "invalidText" } | { action: "reply"; legacyKey: string; eventID: string; replyTs?: string }
  tenancy: { action: "namespace" } | { action: "legacy"; log?: string } | { action: "fail"; log: string; error: string }
  access: Reply | { action: "persist"; timeout: number }
  intake: Reply | { action: "read" | "forward" }
  accepted: Reply | { action: "accept"; key: string }
  ok: Reply
  retry: Reply
}

export const slackIngressBackend = {
  slackIngressPlan<K extends keyof Plans>(step: K, facts: Record<string, unknown> = {}): Plans[K] {
    return callJson({ ...facts, step }, (p, l, o, ol) => wasm.slack_ingress_plan(p, l, o, ol))
  },
}
