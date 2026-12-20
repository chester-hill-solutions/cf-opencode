import type { Conversation } from "../../src/conversation"
import { usageLogResponse, type UsageLogMessage } from "./usage-log"
import {
  ACCOUNTING_POLICY_CONFIG,
  ACCOUNTING_POLICY_ID,
} from "../../src/accounting-policy"

export const accountingPolicyStart = {
  ok: true,
  accountingPolicy: ACCOUNTING_POLICY_ID,
  opencodeGeneration: "test-opencode-generation",
  eventPersistence: true,
}

export const accountingPolicyConfig = [
  {
    type: "document",
    info: ACCOUNTING_POLICY_CONFIG,
  },
]

export function accountingRuntime(messages: (promptID: string) => UsageLogMessage[], fault?: "lose-reply" | "refuse-session") {
  const prompts: string[] = []
  const context = () => prompts.length ? messages(prompts[0]) : []
  const fixed = new Map<string, unknown>([
    ["/status", { initialized: true }], ["/start", accountingPolicyStart], ["/configure", { ok: true }],
    ["/api/config", accountingPolicyConfig], ["/api/session", { data: { id: "ses_1" } }],
    ["/api/session/ses_1", { data: { id: "ses_1" } }],
  ])
  const transport: NonNullable<Conversation["transport"]> = () => ({ async fetch(request) {
    const req = new Request(request)
    const route = new URL(req.url).pathname
    if (fault === "refuse-session" && route === "/api/session") throw new Error("offline runtime unavailable")
    if (fixed.has(route)) return Response.json(fixed.get(route))
    switch (route) {
      case "/checkpoint":
      case "/api/session/ses_1/model": return new Response(null, { status: 204 })
      case "/api/session/ses_1/prompt":
        prompts.push((await req.json<{ id: string }>()).id)
        if (fault === "lose-reply") throw new Error("Lost prompt acknowledgement")
        return Response.json({ data: {} })
      case "/api/session/ses_1/context": return Response.json({ data: context() })
      case "/api/experimental/session/ses_1/log": return usageLogResponse(request, "ses_1", context())
      default: return Response.json({ data: [] })
    }
  } })
  return { transport, prompts, count: () => prompts.length }
}
