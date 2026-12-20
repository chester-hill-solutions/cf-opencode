import { CodeMode, Tool } from "@opencode/codemode"
import { Effect } from "effect"
import type { ScopedTool } from "../../src/conversation/native-check-tools"
import { MAX_WORKSPACE_REQUEST_BYTES, WORKSPACE_TOOL_LIMITS } from "../../src/workspace-file-limits"

type Handler = Omit<ScopedTool, "options"> & { options: { codemode: boolean } }
type Owner = { sessionID: string; messageID: string }
const limits = { maxToolCalls: 8, timeoutMs: 10_000, maxOutputBytes: 4096 }
const encoder = new TextEncoder()

function bounded(text: string, bytes: number) {
  if (text.length > bytes || encoder.encode(text).length > bytes) throw new Error("Scoped program byte limit exceeded")
  return text
}

function activeTime(ms = limits.timeoutMs) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > limits.timeoutMs) throw new Error("Invalid scoped deadline")
  return ms
}

// Offline only. Preserve only the issued request for an explicit transport retry,
// never an interpreter journal or a live signal from an earlier execution.
export async function scopedProgram(code: string, registry: ReadonlyMap<string, Handler>, owner: Owner,
  control: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  const calls: Array<{ name: string; input: unknown; context: Owner & { id: string } }> = []
  const tools: Record<string, Tool.Tool> = {}
  const timeoutMs = activeTime(control.timeoutMs)
  bounded(code, MAX_WORKSPACE_REQUEST_BYTES)
  const deadline = new AbortController()
  const signal = control.signal ? AbortSignal.any([deadline.signal, control.signal]) : deadline.signal
  signal.throwIfAborted()
  for (const [name, handler] of registry) {
    if (handler.options.codemode !== true) continue
    tools[name] = Tool.make({
      description: handler.description, input: handler.input, output: { type: "string" },
      execute: (input, { key }) => Effect.tryPromise(async interrupted => {
        const active = AbortSignal.any([signal, interrupted])
        active.throwIfAborted()
        bounded(JSON.stringify(input), MAX_WORKSPACE_REQUEST_BYTES)
        const context = { sessionID: owner.sessionID, messageID: owner.messageID, id: key }
        calls.push({ name, input, context })
        const result = await handler.execute(input, { ...context, signal: active })
        active.throwIfAborted()
        return bounded(result.content, WORKSPACE_TOOL_LIMITS.maxResponseBytes)
      }),
    })
  }
  const timer = setTimeout(() => deadline.abort(new Error("Scoped program deadline")), timeoutMs)
  try {
    const result = await Effect.runPromise(CodeMode.execute({ code, tools, limits: { ...limits, timeoutMs } }), { signal })
    signal.throwIfAborted()
    if (!result.ok) throw new Error(result.error.message)
    bounded(JSON.stringify(result.value) ?? "", limits.maxOutputBytes)
    return { value: result.value, calls }
  } finally {
    clearTimeout(timer)
    deadline.abort()
  }
}
