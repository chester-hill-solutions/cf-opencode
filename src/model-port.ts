/**
 * Provider-neutral model port for harness turns.
 *
 * A harness turn answers in the Durable Object without starting a container, so
 * the provider call cannot go through OpenCode. This port is deliberately small:
 * one request/response shape, one OpenAI-compatible adapter, and a synthetic
 * fixture for tests. Host, auth and model are configuration, never hardcoded.
 *
 * See `docs/design/harness-turn-handoff.md` (PORT-7a).
 */

export type ModelRole = "system" | "user" | "assistant"

export interface ModelMessage {
  role: ModelRole
  text: string
}

export interface ModelUsage {
  input: number
  output: number
  costUSD?: number
}

export interface ModelToolCall {
  name: string
  arguments: unknown
}

export interface ModelResult {
  text: string
  usage: ModelUsage
  toolCalls?: ModelToolCall[]
}

export interface ModelPort {
  complete(input: {
    model: string
    messages: readonly ModelMessage[]
    signal?: AbortSignal
  }): Promise<ModelResult>
}

/** The subset of fetch the port needs, so tests do not implement Bun's extras. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface OpenAiCompatibleConfig {
  /** Origin or path prefix, without a trailing slash. Never hardcode a provider. */
  baseUrl: string
  apiKey: string
  fetch?: FetchLike
  timeoutMs?: number
  maxResponseBytes?: number
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576

export class ModelPortError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = "ModelPortError"
  }
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`
}

function usageOf(value: unknown): ModelUsage {
  const usage = value && typeof value === "object" ? value as Record<string, unknown> : {}
  const input = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0
  const output = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0
  return { input, output }
}

function toolCallsOf(value: unknown): ModelToolCall[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return []
    const call = item as Record<string, unknown>
    const fn = call.function && typeof call.function === "object" ? call.function as Record<string, unknown> : undefined
    if (!fn || typeof fn.name !== "string") return []
    let args: unknown = fn.arguments
    if (typeof args === "string") {
      try { args = JSON.parse(args) } catch { /* keep the raw string */ }
    }
    return [{ name: fn.name, arguments: args }]
  })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {}
}

function parseCompletion(raw: string, status: number): ModelResult {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    throw new ModelPortError("model response was not JSON", status)
  }
  const root = asRecord(body)
  const first = asRecord(Array.isArray(root.choices) ? root.choices[0] : undefined)
  const message = asRecord(first.message)
  const text = typeof message.content === "string" ? message.content : ""
  const toolCalls = toolCallsOf(message.tool_calls)
  if (!text && !toolCalls) throw new ModelPortError("model returned no text or tool calls", status)
  return { text, usage: usageOf(root.usage), ...(toolCalls ? { toolCalls } : {}) }
}

function requestFor(
  config: OpenAiCompatibleConfig,
  input: { model: string; messages: readonly ModelMessage[]; signal?: AbortSignal },
  timeoutMs: number,
): RequestInit {
  return {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.apiKey}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      model: input.model,
      messages: input.messages.map((message) => ({ role: message.role, content: message.text })),
      stream: false,
    }),
    redirect: "manual",
    signal: input.signal ?? AbortSignal.timeout(timeoutMs),
  }
}

export function openAiCompatiblePort(config: OpenAiCompatibleConfig): ModelPort {
  const doFetch: FetchLike = config.fetch ?? fetch
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  return {
    async complete(input) {
      const response = await doFetch(endpoint(config.baseUrl), requestFor(config, input, timeoutMs))
      const raw = await response.text()
      if (raw.length > maxBytes) throw new ModelPortError("model response exceeded the size limit", response.status)
      if (!response.ok) throw new ModelPortError(`model request failed (${response.status})`, response.status)
      return parseCompletion(raw, response.status)
    },
  }
}

/** Deterministic fixture port: no network, used by tests and dry runs. */
export function syntheticPort(
  handler: (input: { model: string; messages: readonly ModelMessage[] }) => ModelResult,
): ModelPort {
  return {
    async complete(input) {
      return handler({ model: input.model, messages: input.messages })
    },
  }
}
