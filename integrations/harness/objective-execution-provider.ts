import { z } from "zod"
import type { Slot } from "./objective-spec"

const requestSchema = z.object({
  model: z.literal("fixture"), stream: z.literal(true),
  messages: z.array(z.object({ role: z.string(), content: z.unknown(), tool_call_id: z.string().optional() })).max(16),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
})

/** Synthetic model outputs only. OpenCode reads the actual file and applies the edit. */
function tool(slot: Slot, name: "read" | "edit") {
  const path = slot + ".json"
  const replacement = slot === "contract"
    ? { oldString: '{"unit":"cent","scale":100}', newString: '{"unit":"mill","scale":1000}' }
    : { oldString: '{"prefix":"$","divisor":100,"places":2}', newString: '{"prefix":"USD ","divisor":1000,"places":3}' }
  const args = name === "read" ? { path } : { path, ...replacement }
  return { index: 0, id: name + "_" + slot, type: "function", function: { name, arguments: JSON.stringify(args) } }
}

function stream(call?: ReturnType<typeof tool>) {
  const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
    id: "chatcmpl-local", object: "chat.completion.chunk", model: "fixture", created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n"
  const action = call ? { tool_calls: [call] } : { content: "Edit applied." }
  return new Response(chunk({ role: "assistant", ...action }, null) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
}

type RequestBody = z.infer<typeof requestSchema>

function userPrompt(request: RequestBody) {
  const users = request.messages.filter(row => row.role === "user")
  const prompt = users[0]?.content
  if (users.length !== 1 || typeof prompt !== "string") throw new Error("Missing original prompt")
  return prompt
}

function observe(slot: Slot, request: RequestBody, step: number) {
  const results = request.messages.filter(row => row.role === "tool")
  if (results.length !== step - 1 || step > 3) throw new Error("Unexpected model retry")
  const tools = request.tools.map(row => row.function.name)
  if (!["read", "edit"].every(name => tools.includes(name))) throw new Error("Required tools unavailable")
  if (step >= 2 && results[0]?.tool_call_id !== "read_" + slot) throw new Error("Missing read")
  if (step === 3 && results[1]?.tool_call_id !== "edit_" + slot) throw new Error("Missing edit")
  return userPrompt(request)
}

/** A single ephemeral listener accepts three authenticated loopback calls.
 * Pause the final reply after the edit to interrupt the waiting client. */
export function localProvider(slot: Slot, onPrompt: (prompt: string) => void) {
  const apiKey = crypto.randomUUID()
  const edited = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let calls = 0
  let failed = false
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 256 * 1024, idleTimeout: 60,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions" ||
        request.headers.get("authorization") !== "Bearer " + apiKey) return new Response(null, { status: 403 })
      const step = ++calls
      try {
        onPrompt(observe(slot, requestSchema.parse(await request.json()), step))
        if (step < 3) return stream(tool(slot, step === 1 ? "read" : "edit"))
        edited.resolve()
        await finish.promise
        return stream()
      } catch {
        failed = true
        edited.resolve()
        return new Response(null, { status: 400 })
      }
    },
  })
  const config = {
    model: "local/fixture",
    providers: { local: {
      name: "Local", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:" + server.port + "/v1", apiKey },
      models: { fixture: { name: "Fixture", limit: { context: 64000, output: 1024 } } },
    } },
  }
  return {
    config, edited: edited.promise, finish: finish.resolve,
    count() {
      if (failed || calls !== 3) throw new Error("Local provider did not observe exactly one read and one edit")
      return calls
    },
    close() { finish.resolve(); return server.stop(true) },
  }
}
