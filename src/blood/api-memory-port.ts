import { callJson, callOut, callText, jsonForBlood, wasm } from "./runtime.js"

export interface MemoryPortConstantsJson {
  url: string
  method: string
  contentType: string
  unavailableError: string
  writeError: string
}

export interface MemoryPortContextResultJson<TTeam = unknown, TUser = unknown> {
  team: TTeam
  user: TUser
}

export type MemoryPortWriteOutcomeJson<TEntry = unknown, TError = unknown> =
  | { ok: true; entry: TEntry }
  | { ok: false; error: TError }

export interface MemoryPortRememberBodyInput {
  scope?: unknown
  text?: unknown
  user?: unknown
}

export interface MemoryPortForgetBodyInput {
  expectedId?: unknown
  scope?: unknown
  index?: unknown
  user?: unknown
}

export const memoryPortBackend = {
  memoryPortConstants(): MemoryPortConstantsJson {
    return JSON.parse(callOut((out, outLength) => wasm.memory_port_constants(out, outLength))) as MemoryPortConstantsJson
  },
  memoryPortContextUrl(input: { user?: unknown }): string {
    return callText((p, l, o, ol) => wasm.memory_port_context_url(p, l, o, ol), jsonForBlood(input))
  },
  memoryPortContextResult<TTeam = unknown, TUser = unknown>(
    input: { payload: unknown },
  ): MemoryPortContextResultJson<TTeam, TUser> {
    return callJson<MemoryPortContextResultJson<TTeam, TUser>>(
      input,
      (p, l, o, ol) => wasm.memory_port_context_result(p, l, o, ol),
    )
  },
  memoryPortRememberBody(input: MemoryPortRememberBodyInput): string {
    return callText((p, l, o, ol) => wasm.memory_port_remember_body(p, l, o, ol), jsonForBlood(input))
  },
  memoryPortForgetBody(input: MemoryPortForgetBodyInput): string {
    return callText((p, l, o, ol) => wasm.memory_port_forget_body(p, l, o, ol), jsonForBlood(input))
  },
  memoryPortWriteOutcome<TEntry = unknown, TError = unknown>(
    input: { ok: boolean; payload?: unknown },
  ): MemoryPortWriteOutcomeJson<TEntry, TError> {
    return callJson<MemoryPortWriteOutcomeJson<TEntry, TError>>(
      input,
      (p, l, o, ol) => wasm.memory_port_write_outcome(p, l, o, ol),
    )
  },
  memoryPortRenderContext(input: { memory?: unknown; soul: string }): string {
    return callText((p, l, o, ol) => wasm.memory_port_render_context(p, l, o, ol), jsonForBlood(input))
  },
}
