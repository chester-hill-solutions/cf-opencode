export const channelModel = "gpt-6-luna"
export type ProviderKind = "chat" | "responses"
export type ProviderTarget = { mode: "agent" | "model"; alias: string }
export type ProviderInput = {
  stream: boolean
  background: boolean
  includeUsage?: boolean
  store: boolean
  prompt?: string
  upstream?: Record<string, unknown>
}
export type ProviderResult = {
  content: string | null
  toolCalls?: { id: string; type: "function"; function: { name: string; arguments: string } }[]
  finishReason: "stop" | "length" | "tool_calls" | "content_filter"
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}
export type ProviderRecord = {
  kind: ProviderKind
  id: string
  alias: string
  created: number // Unix seconds
  status: "queued" | "in_progress" | "completed" | "failed" | "cancelled" | "incomplete"
  result?: ProviderResult
  error?: { code: string; message: string }
  background: boolean
  includeUsage?: boolean
  store: boolean
}
export function providerError(status: number, code: string, message: string) {
  const type = status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" :
    status >= 500 ? "server_error" : "invalid_request_error"
  return Response.json({ error: { type, code, message, param: null } }, { status, headers: { "cache-control": "no-store" } })
}
export type Charge = { input: number; output: number; costUSD: number }
export type ModelHold = { date: string; reservationID: string; conversationID: string }
