import { z } from "zod"
import { backend } from "../blood/backend"
import { providerError, type ProviderInput, type ProviderKind, type ProviderTarget } from "./types"
import {
  chatChoice, chatMessages, chatTools,
  responseChoice, responseInput, responseTools,
} from "./protocol-messages"
export { serializeProviderReply } from "./protocol-replies"

const outputLimit = z.number().int().min(1).max(4096)
const shared = {
  model: z.string().min(1).max(256),
  stream: z.boolean().default(false),
  parallel_tool_calls: z.boolean().optional(),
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
  // OpenCode requests encrypted reasoning by default. This route disables reasoning.
  include: z.array(z.literal("reasoning.encrypted_content")).max(1).optional(),
  text: z.strictObject({ format: chat.shape.response_format }).optional(),
  truncation: z.literal("disabled").optional(),
})

type NormalizedProvider =
  | { ok: true; value: ProviderInput }
  | { ok: false; status: number; code: string; message: string }

const invalid = (message: string) => providerError(400, "invalid_request", message)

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
  const result = backend.providerNormalizeRequest<NormalizedProvider>({ kind, value: parsed.data, target })
  if (!result.ok) return providerError(result.status, result.code, result.message)
  return withinLimit(result.value) ? result.value : providerError(413, "request_too_large", "Limit the normalized input to 64 KiB.")
}

