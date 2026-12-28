import type { ProviderResult } from "../provider-channel/types.js"
import { callJson, wasm } from "./runtime.js"

export interface ChannelModelWasmExports {
  channel_model_reservation(): 0.266
  channel_model_cost(input: number, output: number, total: number, cached: number, written: number): number
  channel_model_projection(input: number, length: number, out: number, outLength: number): number
  channel_model_plan(input: number, length: number, out: number, outLength: number): number
}

interface Plans {
  key: "grant" | "rejected"
  authority: "send" | "deny"
  response: "decode" | "rejected" | "unknown"
  completion: "reported" | "unknown"
  reserve: "status" | "read"
  reservation: "held" | "Reservation unavailable"
  settle: "usage" | "release"
  usage: "release" | "Usage write unavailable"
  release: "done" | "Release unavailable"
}

type Facts =
  | { stage: "key"; key: boolean; aborted: boolean }
  | { stage: "authority" | "reserve" | "usage" | "release"; ok: boolean }
  | { stage: "response"; ok: boolean; status: number }
  | { stage: "completion"; choices: number; assistant: boolean; ok: boolean; secretMatch: boolean
      tools: boolean; count: number; functions: boolean; identifiers: boolean; longestID: number; longestName: number }
  | { stage: "reservation"; ok: boolean; matches: boolean; dated: boolean }
  | { stage: "settle"; charged: boolean }

type Tool = NonNullable<ProviderResult["toolCalls"]>[number]
type Completion = {
  choices: [{ message: { role: string; content: string | null; tool_calls?: (Omit<Tool, "type"> & { type: string })[] } }, ...unknown[]]
  usage: NonNullable<ProviderResult["usage"]> & {
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null
  }
}
type Projection = { finishReason: ProviderResult["finishReason"]; toolType: "function" | null }

const identifier = /^[A-Za-z0-9_-]+$/
const finishCodes = ["stop", "length", "tool_calls", "content_filter"]

function kind(value: unknown) {
  if (value === null) return "null"
  if (typeof value === "number" && !Number.isFinite(value)) return "invalid"
  return Array.isArray(value) ? "array" : typeof value
}

function fields(value: unknown): Record<string, unknown> {
  return kind(value) === "object" ? value as Record<string, unknown> : {}
}

function toolShape(value: unknown) {
  if (kind(value) !== "object") return null
  const tool = fields(value)
  if (kind(tool.function) !== "object") return null
  const fn = fields(tool.function)
  return {
    id: typeof tool.id === "string", kind: typeof tool.type === "string",
    name: typeof fn.name === "string", arguments: typeof fn.arguments === "string",
  }
}

function choiceShape(value: unknown) {
  if (kind(value) !== "object") return null
  const choice = fields(value)
  if (kind(choice.message) !== "object") return null
  const message = fields(choice.message)
  const calls = message.tool_calls
  return {
    finish: typeof choice.finish_reason === "string" ? finishCodes.indexOf(choice.finish_reason) + 1 : 0,
    role: typeof message.role === "string", content: kind(message.content),
    calls: kind(calls), tools: Array.isArray(calls) ? Array.from(calls, toolShape) : [],
  }
}

// Never pass provider strings, keys, or nested objects to the reusable instance.
// The response is bounded JSON; unknown fields are never visited or spread.
function channelModelProjection(value: unknown) {
  const { choices, usage } = fields(value)
  const counts = fields(usage)
  const details = fields(counts.prompt_tokens_details)
  const plan = callJson<Projection | null>({
    choices: Array.isArray(choices) ? Array.from(choices, choiceShape) : [],
    prompt: Number.isFinite(counts.prompt_tokens), completion: Number.isFinite(counts.completion_tokens),
    total: Number.isFinite(counts.total_tokens), details: kind(counts.prompt_tokens_details),
    cached: kind(details.cached_tokens), written: kind(details.cache_write_tokens),
  }, wasm.channel_model_projection)
  if (!plan) return null
  // Restore the original JS strings (including lone surrogates) and binary64
  // counts only after Blood validates all choices and the usage shape.
  const parsed = value as Completion
  const { message } = parsed.choices[0]
  const { prompt_tokens, completion_tokens, total_tokens } = parsed.usage
  const { finishReason, toolType } = plan
  const result: ProviderResult = {
    content: message.content, finishReason,
    toolCalls: toolType ? message.tool_calls?.map(({ id, function: fn }) => ({
      id, type: toolType, function: { name: fn.name, arguments: fn.arguments },
    })) : undefined,
    usage: { prompt_tokens, completion_tokens, total_tokens },
  }
  const tools = message.tool_calls ?? []
  const facts = {
    choices: parsed.choices.length, assistant: message.role === "assistant",
    tools: message.tool_calls !== undefined, count: tools.length, functions: tools.every(tool => tool.type === "function"),
    identifiers: tools.every(tool => identifier.test(tool.id) && identifier.test(tool.function.name)),
    longestID: Math.max(0, ...tools.map(tool => tool.id.length)),
    longestName: Math.max(0, ...tools.map(tool => tool.function.name.length)),
  }
  const cache = parsed.usage.prompt_tokens_details
  return { result, facts, input: prompt_tokens, output: completion_tokens, total: total_tokens,
    cached: cache?.cached_tokens ?? 0, written: cache?.cache_write_tokens ?? 0 }
}

export const channelModelBackend = {
  channelModelProjection,
  channelModelReservation: wasm.channel_model_reservation,
  channelModelCost: wasm.channel_model_cost,
  channelModelPlan<F extends Facts>(facts: F): Plans[F["stage"]] {
    return callJson(facts, wasm.channel_model_plan)
  },
}
