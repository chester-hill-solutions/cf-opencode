import { z } from "zod"
import { outputTokenLimit } from "./pricing"
import { channelRoutes, messagePolicy as policy, requestOptions, requestRefusals } from "../blood/api-channel-routes"
import { workBackend as backend } from "../blood/api-work"
import { providerError, type ProviderInput, type ProviderKind, type ProviderTarget } from "./types"
import {
  chatChoice, chatMessages, chatTools,
  responseChoice, responseInput, responseTools,
} from "./protocol-messages"
export { serializeProviderReply } from "./protocol-replies"

const outputLimit = z.number().int().min(1).max(outputTokenLimit)
const shared = {
  model: z.string(),
  stream: z.boolean().default(policy.stream),
  parallel_tool_calls: z.boolean().optional(),
}
const chat = z.strictObject({
  ...shared, messages: chatMessages,
  tools: chatTools.optional(), tool_choice: chatChoice.optional(),
  n: z.literal(policy.completions).optional(), store: z.literal(policy.chatStore).default(policy.chatStore),
  max_completion_tokens: outputLimit.optional(), max_tokens: outputLimit.optional(),
  stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
  response_format: z.strictObject({ type: z.enum(policy.formats) }).optional(),
}).refine(input => requestOptions(input.model, input.max_tokens, input.max_completion_tokens))
const responses = z.strictObject({
  ...shared, input: responseInput, instructions: z.string().nullish(),
  tools: responseTools.optional(), tool_choice: responseChoice.optional(),
  background: z.boolean().default(policy.background), store: z.boolean().default(policy.responseStore),
  max_output_tokens: outputLimit.optional(),
  previous_response_id: z.null().optional(),
  // OpenCode requests encrypted reasoning by default. This route disables reasoning.
  include: z.array(z.literal(policy.include)).max(policy.includeMax).optional(),
  text: z.strictObject({ format: chat.shape.response_format }).optional(),
  truncation: z.literal(policy.truncation).optional(),
}).refine(input => requestOptions(input.model, input.max_output_tokens))

type NormalizedProvider =
  | { ok: true; value: ProviderInput }
  | { ok: false; status: number; code: string; message: string }

function withinLimit(value: unknown) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length <= channelRoutes.defaults.limit
  } catch {
    return false
  }
}

export function normalizeProviderRequest(kind: ProviderKind, body: unknown, target: ProviderTarget): ProviderInput | Response {
  if (!withinLimit(body)) return providerError(...channelRoutes.defaults.errors.tooLarge)
  const parsed = (kind === "chat" ? chat : responses).safeParse(body)
  if (!parsed.success) return providerError(...requestRefusals.invalid)
  const result = backend.providerNormalizeRequest<NormalizedProvider>({ kind, value: parsed.data, target })
  if (!result.ok) return providerError(result.status, result.code, result.message)
  return withinLimit(result.value) ? result.value : providerError(...requestRefusals.normalized)
}
