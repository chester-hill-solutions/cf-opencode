import { CodeMode, Tool } from "@opencode/codemode"
import { Effect } from "effect"
import type { ScopedTool } from "../../src/conversation/native-check-tools"

// Offline only. Preserve the interpreter's actual key for an explicit transport
// retry; never rerun a program to try to reproduce an already-issued call.
export async function scopedProgram(code: string, registry: Map<string, ScopedTool>, owner: { sessionID: string; messageID: string }) {
  const calls: Array<{ name: string; input: unknown; context: typeof owner & { id: string } }> = []
  const tools: Record<string, Tool.Tool> = {}
  for (const [name, handler] of registry) {
    if (!handler.options.codemode) continue
    tools[name] = Tool.make({
      description: handler.description, input: handler.input, output: { type: "string" },
      execute: (input, { key }) => Effect.tryPromise(async () => {
        const context = { sessionID: owner.sessionID, messageID: owner.messageID, id: key }
        calls.push({ name, input, context })
        return (await handler.execute(input, context)).content
      }),
    })
  }
  const result = await Effect.runPromise(CodeMode.execute({
    code, tools, limits: { maxToolCalls: 8, timeoutMs: 10_000, maxOutputBytes: 4096 },
  }))
  if (!result.ok) throw new Error(result.error.message)
  return { value: result.value, calls }
}
