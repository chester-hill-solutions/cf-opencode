import { callJson, wasm } from "./runtime.js"

type Tool = "preview_github_review" | "submit" | "status" | "wait" | "read" | "cancel" | "questions" | "answer"
type AnswerField = "decision" | "message" | "answer" | "turnID"
export interface McpCall {
  method: "GET" | "POST"
  path: string
  suffix?: string
  body: "input" | "none" | "empty" | "fields"
  fields?: AnswerField[]
}

type Poll = { timedOut: boolean } | { delayMs: number }
type Gate = { action: "disabled" } | { action: "reply"; status: number; error: string } | { action: "serve"; route: "/mcp" }
type Result = { action: "error"; fallback: string } | { action: "default"; value: { ok: true } } | { action: "receipt" | "raw" }

function plan<T>(input: object): T {
  return callJson(input, wasm.mcp_plan)
}

export const mcpBackend = {
  mcpTool(tool: Exclude<Tool, "wait" | "answer">): McpCall {
    return plan({ stage: "tool", tool })
  },
  mcpWait(timeoutSeconds?: number): McpCall & { timeoutMs: number } {
    return plan({ stage: "tool", tool: "wait", timeoutSeconds })
  },
  mcpAnswer(decision: string | undefined, hasMessage: boolean): McpCall & { fields: AnswerField[] } {
    return plan({ stage: "tool", tool: "answer", decision, hasMessage })
  },
  mcpGate(enabled: boolean, dedicated: () => string | undefined, fallback: () => string | undefined, compare: (token: string) => boolean): Gate {
    const token = enabled ? dedicated() : undefined
    const source = plan<{ action: "disabled" } | { action: "token"; source: "MCP_TOKEN" | "API_TOKEN" }>({
      stage: "gate", enabled, dedicated: token !== undefined && token !== null,
    })
    if (source.action === "disabled") return source
    const value = source.source === "MCP_TOKEN" ? token : fallback()
    const facts = { stage: "gate", enabled, configured: Boolean(value) }
    const gate = plan<Gate | { action: "compare" }>(facts)
    return gate.action === "compare" ? plan({ ...facts, matches: compare(value ?? "") }) : gate
  },
  mcpPoll(state: string | undefined, attention: boolean, expired: () => boolean): Poll {
    const poll = plan<Poll | { clock: true }>({ stage: "poll", state, attention })
    return "clock" in poll ? plan({ stage: "poll", expired: expired() }) : poll
  },
  mcpResult(ok: boolean, defined: boolean, submitURL: boolean, poll: boolean): Result {
    return plan({ stage: "result", ok, defined, submitURL, poll })
  },
}
