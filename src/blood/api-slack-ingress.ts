import { bool, callJson, wasm } from "./runtime.js"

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

interface CanaryLookup {
  action: "lookup"
  channel: string
  threadTs: string
  mayClaim: boolean
  timeout: number
}

interface CanaryPlans {
  gate: { action: "events" | "interactivity" | "invalid" | "unavailable" }
  events: CanaryLookup | { action: "invalid" | "ignore" }
  interactivity: CanaryPlans["events"]
  lookup: { action: "claim" | "legacy" | "canary" | "unavailable" }
  claim: { action: "canary" | "unavailable" }
}

export const slackIngressBackend = {
  slackCanaryPlan<K extends keyof CanaryPlans>(step: K, facts: Record<string, unknown>): CanaryPlans[K] {
    return callJson({ ...facts, step }, (p, l, o, ol) => wasm.slack_canary_plan(p, l, o, ol))
  },
  slackReceiptTarget(configured: boolean, target: { channel?: string; ts?: string }): target is { channel: string; ts: string } {
    return bool(wasm.slack_receipt_target(+configured, target.channel ? 1 : 0, target.ts ? 1 : 0))
  },
  slackReceiptMessage(text: boolean, files: boolean): boolean {
    return bool(wasm.slack_receipt_message(+text, +files))
  },
  slackReceiptRoute(mention: boolean, dm: boolean, thread: boolean): "ignore" | "react" | "probe" {
    switch (wasm.slack_receipt_route(+mention, +dm, +thread)) {
      case 1: return "react"
      case 2: return "probe"
      default: return "ignore"
    }
  },
  slackReceiptEngaged(status: number): boolean {
    return bool(wasm.slack_receipt_engaged(status))
  },
  slackReceiptSuccess(httpOk: boolean, ok: boolean, alreadyReacted: boolean): boolean {
    return bool(wasm.slack_receipt_success(+httpOk, +ok, +alreadyReacted))
  },
  slackIngressPlan<K extends keyof Plans>(step: K, facts: Record<string, unknown> = {}): Plans[K] {
    return callJson({ ...facts, step }, (p, l, o, ol) => wasm.slack_ingress_plan(p, l, o, ol))
  },
}
