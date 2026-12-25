import { callJson, callOut, wasm } from "./runtime.js"
import type { MemoryShadowRecordJson } from "./types.js"

export type { MemoryShadowRecordJson } from "./types.js"

export interface MemoryShadowConstantsJson {
  key: string
  limit: number
  defaultModel: string
}

export type MemoryShadowConfigJson =
  | { configured: false }
  | { configured: true; url: string; apiKey: string; model: string }

export interface MemoryShadowVerdictJson {
  decision: "accept" | "reject" | "absent"
  probability?: number
  scope?: string
  scopeConfidence?: number
}

export interface MemoryShadowRecordInput {
  started: number
  source: MemoryShadowRecordJson["source"]
  verdict: MemoryShadowVerdictJson
  modelPresent: boolean
  model: unknown
  inputTokensPresent: boolean
  inputTokens: unknown
  latencyMs: number
  errorPresent: boolean
  error: unknown
}

export const memoryShadowBackend = {
  memoryShadowConstants(): MemoryShadowConstantsJson {
    return JSON.parse(callOut((out, outLength) => wasm.memory_shadow_constants(out, outLength))) as MemoryShadowConstantsJson
  },
  memoryShadowConfig(input: { url?: string; apiKey?: string; model?: string }): MemoryShadowConfigJson {
    return callJson(input, (p, l, o, ol) => wasm.memory_shadow_config(p, l, o, ol))
  },
  memoryShadowRecord(input: MemoryShadowRecordInput): MemoryShadowRecordJson {
    return callJson(input, (p, l, o, ol) => wasm.memory_shadow_record(p, l, o, ol))
  },
  memoryShadowList(input: { stored: unknown }): MemoryShadowRecordJson[] {
    return callJson(input, (p, l, o, ol) => wasm.memory_shadow_list(p, l, o, ol))
  },
  memoryShadowAppend(input: { stored: unknown; record: MemoryShadowRecordJson }): MemoryShadowRecordJson[] {
    return callJson(input, (p, l, o, ol) => wasm.memory_shadow_append(p, l, o, ol))
  },
}
