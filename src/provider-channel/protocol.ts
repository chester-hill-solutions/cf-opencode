import { z } from "zod"
import { providerError, type ProviderInput, type ProviderKind, type ProviderTarget } from "./types"
import {
  agentPrompt, chatChoice, chatMessages, chatTools, completeHistory, responseChoice,
  responseInput, responseMessages, responseTools,
} from "./protocol-messages"
export { serializeProviderReply } from "./protocol-replies"

const outputLimit = z.number().int().min(1).max(4096)
const shared = {
  model: z.string().min(1).max(256),
  stream: z.boolean().default(false),
  parallel_tool_calls: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
}
const chat = z.strictObject({
  ...shared, messages: chatMessages,
  tools: chatTools.optional(), tool_choice: chatChoice.optional(),
  n: z.literal(1).optional(), store: z.literal(false).default(false),
  max_completion_tokens: outputLimit.optional(), max_tokens: outputLimit.optional(),
  stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
  response_format: z.strictObject({ type: z.enum(["text", "json_object"]) }).optional(),
}).refine(input => !input.max_tokens || !input.max_completion_tokens)
const responses = z.strictObject({
  ...shared, input: responseInput, instructions: z.string().nullish(),
  tools: responseTools.optional(), tool_choice: responseChoice.optional(),
  background: z.boolean().default(false), store: z.boolean().default(true),
  max_output_tokens: outputLimit.optional(),
  previous_response_id: z.null().optional(),
  // OpenCode requests encrypted reasoning by default. This model has no reasoning output.
  include: z.array(z.literal("reasoning.encrypted_content")).max(1).optional(),
  text: z.strictObject({ format: chat.shape.response_format }).optional(),
  truncation: z.literal("disabled").optional(),
})

type Chat = z.infer<typeof chat>
type Request = Chat | z.infer<typeof responses>
const invalid = (message: string) => providerError(400, "invalid_request", message)

function options(request: Request): ProviderInput {
  if ("messages" in request) {
    return { stream: request.stream, store: false, background: false, includeUsage: request.stream_options?.include_usage ?? false }
  }
  return { stream: request.stream, background: request.background, store: request.store }
}

function modelOptions(request: Request) {
  if ("messages" in request) return {
    tools: request.tools, choice: request.tool_choice, format: request.response_format,
    limit: request.max_completion_tokens ?? request.max_tokens,
  }
  return {
    tools: request.tools?.map(({ type, ...fn }) => ({ type, function: fn })),
    choice: typeof request.tool_choice === "object"
      ? { type: "function" as const, function: { name: request.tool_choice.name } } : request.tool_choice,
    format: request.text?.format, limit: request.max_output_tokens,
  }
}

function validTools({ tools, choice }: ReturnType<typeof modelOptions>) {
  const names = new Set(tools?.map(tool => tool.function.name))
  if (!names.size) return !choice || choice === "none" || choice === "auto"
  if (names.size !== tools?.length) return false
  return typeof choice !== "object" || names.has(choice.function.name)
}

function agentOptionsAllowed(request: Request) {
  const { tools, choice, format, limit } = modelOptions(request)
  return !tools?.length && (!choice || choice === "none") && !limit && (!format || format.type === "text") &&
    request.temperature === undefined && request.top_p === undefined && request.parallel_tool_calls === undefined
}

function forModel(request: Request, messages: Chat["messages"]) {
  const settings = modelOptions(request)
  if (!validTools(settings) || !completeHistory(messages)) return invalid("Check function declarations, call IDs and matching results.")
  const { tools, choice, format, limit } = settings
  const upstream = {
    model: "gpt-4o-mini", stream: false, store: false, n: 1, max_completion_tokens: limit ?? 4096, messages,
    ...(request.temperature !== undefined && { temperature: request.temperature }),
    ...(request.top_p !== undefined && { top_p: request.top_p }),
    ...(format && { response_format: format }),
    ...(tools?.length && { tools, tool_choice: choice, parallel_tool_calls: request.parallel_tool_calls }),
  }
  return { ...options(request), upstream }
}

function checkStreaming(request: Request, flags: ProviderInput) {
  if (flags.background && (flags.stream || !flags.store)) return invalid("Background runs require storage and cannot stream.")
  if ("messages" in request && request.stream_options && !flags.stream) return invalid("Streaming options require stream=true.")
  return undefined
}

function normalize(request: Request, target: ProviderTarget): ProviderInput | Response {
  if (request.model !== target.alias) return providerError(404, "model_not_found", "Choose a model listed for this key.")
  const flags = options(request)
  const error = checkStreaming(request, flags)
  if (error) return error
  const messages = "messages" in request ? request.messages : responseMessages(request.input, request.instructions)
  if (target.mode === "model") return forModel(request, messages)
  if (!agentOptionsAllowed(request)) return invalid("Agent runs use the agent’s own tools and generation settings.")
  const prompt = agentPrompt(messages)
  return prompt ? { ...flags, prompt } : invalid("Agent runs accept text history ending in a user message.")
}

function withinLimit(value: unknown) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length <= 65_536
  } catch {
    return false
  }
}

export function normalizeProviderRequest(kind: ProviderKind, body: unknown, target: ProviderTarget): ProviderInput | Response {
  if (!withinLimit(body)) return providerError(413, "request_too_large", "Limit the request to 64 KiB.")
  const parsed = (kind === "chat" ? chat : responses).safeParse(body)
  if (!parsed.success) return invalid("Expected text input, optional function tools and a maximum of 4096 output tokens. Unsupported fields are rejected.")
  const value = normalize(parsed.data, target)
  return withinLimit(value) ? value : providerError(413, "request_too_large", "Limit the normalized input to 64 KiB.")
}
