import { describe, expect, test } from "bun:test"
import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
import { normalizeProviderRequest, serializeProviderReply } from "../src/provider-channel/protocol"
import { chatMessages, chatTools, responseInput, responseTools } from "../src/provider-channel/protocol-messages"
import type { ProviderKind, ProviderRecord, ProviderTarget } from "../src/provider-channel/types"

const model = "aboiteau-model-12345"
const target = { alias: model, mode: "model" } as const
const agent = { alias: "aboiteau-agent-other", mode: "agent" } as const
const messages: [{ role: string; content: string }] = [{ role: "user", content: "Hello" }]
const fn = { name: "status", parameters: { type: "object", properties: {} }, strict: false }
const tool = { type: "function", ...fn }
const call = { id: "call_1", type: "function" as const, function: { name: "status", arguments: "{}" } }
const usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }

function parse(kind: ProviderKind, body: object, scope: ProviderTarget = target) {
  const result = normalizeProviderRequest(kind, { model: scope.alias, ...body }, scope)
  if (result instanceof Response) throw new Error("Expected a valid provider input")
  return result
}

function denied(kind: ProviderKind, body: object, scope: ProviderTarget = target) {
  const result = normalizeProviderRequest(kind, { model: scope.alias, ...body }, scope)
  if (!(result instanceof Response)) throw new Error("Expected a protocol error")
  return result
}

describe("OpenAI-compatible provider input", () => {
  test("fixes the provider, token ceiling, store policy and completion count", () => {
    const input = parse("chat", { messages, max_tokens: 16, stream: true, stream_options: { include_usage: true } })
    expect(input).toEqual({
      stream: true, includeUsage: true, store: false, background: false,
      upstream: { messages, stream: false, model: "gpt-6-luna", reasoning_effort: "none", service_tier: "default", n: 1, store: false, max_completion_tokens: 16 },
    })
    expect(parse("responses", { input: "Hello" }).upstream?.max_completion_tokens).toBe(4096)
    expect(parse("responses", { input: "Hello", max_output_tokens: 7 }).upstream?.max_completion_tokens).toBe(7)
  })

  test("rejects aliases outside this capability, unexpected fields and oversized input without echoing values", async () => {
    const unknown = denied("chat", { messages, model: agent.alias })
    expect(unknown.status).toBe(404)
    expect(await unknown.text()).not.toContain(agent.alias)
    const response = denied("responses", { input: "secret-text", api_key: "secret-key" })
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).not.toContain("secret")
    expect(denied("responses", { input: "🌑".repeat(16_384) }).status).toBe(413)
    expect(denied("responses", { input: "a".repeat(65_450) }).status).toBe(413)
  })

  test("rejects unsupported options before execution", () => {
    for (const extra of [
      { temperature: 0 }, { top_p: 0.2 }, { n: 2 }, { max_tokens: 4097 }, { max_completion_tokens: 0 }, { max_tokens: 10, max_completion_tokens: 10 },
      { stream_options: { include_usage: true } }, { store: true }, { provider: { proxy: true } },
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "fixture" } }] }] },
    ]) expect(denied("chat", { messages, ...extra }).status).toBe(400)
    for (const extra of [
      { max_output_tokens: 4097 }, { previous_response_id: "another" }, { background: true, store: false },
      { background: true, stream: true }, { tools: [{ type: "web_search" }] }, { tools: [tool, tool] },
      { tools: [tool], tool_choice: { type: "function", name: "other" } }, { tools: [], tool_choice: "required" },
    ]) expect(denied("responses", { input: "Hello", ...extra }).status).toBe(400)
  })

  test("normalizes multiple client calls, matching outputs and explicit function selection", () => {
    const first = { type: "function_call", call_id: call.id, ...call.function }
    const output = { type: "function_call_output", call_id: call.id, output: "ok" }
    const input = [
      ...messages, first, { ...first, call_id: "call_2" }, output,
      { ...output, call_id: "call_2", output: [{ type: "input_text", text: "ok" }] },
    ]
    const options = parse("responses", {
      input, instructions: "style", store: false, tools: [tool], tool_choice: { type: "function", name: "status" },
    })
    expect(options.store).toBe(false)
    expect(options.upstream?.tools).toEqual([{ type: "function", function: fn }])
    expect(options.upstream?.tool_choice).toEqual({ type: "function", function: { name: "status" } })
    expect(options.upstream?.messages).toEqual([
      { role: "developer", content: "style" }, ...messages,
      { role: "assistant", content: null, tool_calls: [call, { ...call, id: "call_2" }] },
      { role: "tool", tool_call_id: call.id, content: "ok" }, { role: "tool", tool_call_id: "call_2", content: "ok" },
    ])
    for (const history of [[output], [first], [first, first, output], [first, ...messages, output], [first, output, output]]) {
      expect(denied("responses", { input: history }).status).toBe(400)
    }
  })

  test("keeps role text in the user prompt and rejects client tools, sampling and unsupported overrides for agents", () => {
    expect(parse("responses", { input: "Plain", background: true }, agent)).toEqual({
      prompt: "Plain", background: true, store: true, stream: false,
    })
    const input = parse("chat", { messages: [{ role: "system", content: "Style" }, ...messages] }, agent)
    expect(input.upstream).toBeUndefined()
    expect(input.prompt).toContain(JSON.stringify([{ role: "system", text: "Style" }, { role: "user", text: "Hello" }]))
    for (const extra of [
      { input: " " }, { input: [{ role: "system", content: "style" }] }, { tools: [tool] },
      { input: [{ type: "function_call_output", call_id: call.id, output: "ok" }, ...messages] },
      { temperature: 1 }, { max_output_tokens: 25 },
    ]) expect(denied("responses", { input: "hello", ...extra }, agent).status).toBe(400)
  })
})

function record(overrides: Partial<ProviderRecord> = {}): ProviderRecord {
  return {
    id: "resp_123", alias: model, kind: "responses", status: "completed", created: 123, background: false,
    store: true, result: { content: "ok", finishReason: "stop", usage }, ...overrides,
  }
}

describe("OpenAI-compatible provider output", () => {
  test("returns alias and reported usage without manufacturing usage on agent runs", async () => {
    const body = serializeProviderReply(record(), false)
    expect(body.headers.get("cache-control")).toBe("no-store")
    expect(await body.json()).toMatchObject({
      object: "response", model, usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    })
    const result = { content: "ok", finishReason: "stop" as const }
    expect(await serializeProviderReply(record({ result }), false).json()).toMatchObject({ usage: null })
    expect(await serializeProviderReply(record({ result, kind: "chat" }), false).json()).not.toHaveProperty("usage")
  })

  test("streams sequenced Responses events with intact call IDs and terminal output", async () => {
    const result = { content: "line\nsecond", toolCalls: [call], finishReason: "tool_calls" as const }
    const reply = serializeProviderReply(record({ result }), true)
    expect(reply.headers.get("content-type")).toContain("text/event-stream")
    const events = (await reply.text()).trim().split("\n\n").map((frame, index) => {
      const [event, data] = frame.split("\n")
      const parsed = JSON.parse(data?.slice(6) ?? "")
      expect(parsed.sequence_number).toBe(index)
      expect(event).toBe("event: " + parsed.type)
      return parsed
    })
    expect(events[0].type).toBe("response.created")
    expect(events.filter(event => event.type === "response.output_text.delta")).toMatchObject([{ delta: result.content }])
    expect(events.filter(event => event.type === "response.function_call_arguments.delta")).toMatchObject([{ delta: "{}" }])
    expect(events.at(-1)).toMatchObject({ type: "response.completed", response: { output: [
      { type: "message" }, { type: "function_call", call_id: call.id, name: call.function.name },
    ] } })
  })

  test("streams one Chat delta per completion and includes usage only when requested", async () => {
    const chat = record({ kind: "chat", includeUsage: true, result: { content: null, toolCalls: [call], finishReason: "tool_calls", usage } })
    const frames = (await serializeProviderReply(chat, true).text()).trim().split("\n\n")
    expect(frames.pop()).toBe("data: [DONE]")
    expect(frames.map(frame => JSON.parse(frame.slice(6)))).toMatchObject([
      { choices: [{ delta: { tool_calls: [{ ...call, index: 0 }] } }] },
      { choices: [{ finish_reason: "tool_calls" }] },
      { choices: [], usage },
    ])
    expect(await serializeProviderReply({ ...chat, includeUsage: false }, true).text()).not.toContain("usage")
  })

  test("keeps polling, cancellation, failures and incomplete output distinguishable", async () => {
    for (const status of ["queued", "in_progress", "cancelled", "failed"] as const) {
      const work = record({ status, background: true })
      delete work.result
      expect(await serializeProviderReply(work, false).json()).toMatchObject({ status, output: [], usage: null })
      expect(serializeProviderReply({ ...work, kind: "chat" }, true).ok).toBe(false)
    }
    const partial = record({ status: "incomplete", result: { content: "some", finishReason: "length" } })
    expect(await serializeProviderReply(partial, false).json()).toMatchObject({ incomplete_details: { reason: "max_output_tokens" } })
    expect(await serializeProviderReply(partial, true).text()).toContain("event: response.incomplete")
  })
})

test("provider prompts, tool arguments and replies stay out of reusable Wasm memory", () => {
  const secret = () => "private-" + crypto.randomUUID()
  const check = (run: (value: string) => unknown) => {
    const value = secret()
    run(value)
    expect(Buffer.from(wasm.memory.buffer).includes(value)).toBe(false)
  }
  check(value => backend.providerResponseMessages("prompt", value))
  check(value => backend.providerCompleteHistory([{ role: "user", content: value }]))
  check(value => backend.providerAgentPrompt([{ role: "user", content: value }]))
  check(value => parse("chat", { messages: [{ role: "user", content: value }] }))
  check(value => parse("responses", { input: [
    { type: "function_call", call_id: call.id, name: "status", arguments: value },
    { type: "function_call_output", call_id: call.id, output: "ok" },
  ] }))
  for (const streaming of [true, false]) check(value => serializeProviderReply({
    kind: "chat", id: "r", alias: model, created: 1, status: "completed", background: false, store: false,
    result: { content: value, finishReason: "stop", usage },
  }, streaming))
})

describe("provider wire projection", () => {
  test("keeps Zod issues and projected assistant fields at the content/call boundary", () => {
    const base = { role: "assistant", parsed: null }
    expect(chatMessages.parse([{ ...base, content: "" }])).toEqual([{ role: "assistant", content: "" }])
    expect(chatMessages.parse([{ ...base, tool_calls: [call] }])).toEqual([{ role: "assistant", tool_calls: [call] }])
    for (const content of [null, undefined]) {
      const issue = chatMessages.safeParse([{ ...base, content, tool_calls: [] }]).error?.issues[0]
      expect(issue).toMatchObject({ code: "invalid_union", path: [0], message: "Invalid input" })
      if (issue?.code === "invalid_union") {
        expect(issue.errors[0]).toEqual([{ code: "custom", path: [], message: "Invalid input" }])
      }
    }
    const issue = responseTools.safeParse([{ ...tool, name: "bad name" }]).error?.issues[0]
    expect(issue).toMatchObject({
      code: "invalid_format", path: [0, "name"], pattern: "/^[a-zA-Z0-9_-]{1,64}$/",
      message: "Invalid string: must match pattern /^[a-zA-Z0-9_-]{1,64}$/",
    })
  })

  test("applies matching Chat and Responses bounds before normalization", () => {
    for (const extra of [0, 1]) {
      const ok = extra === 0
      const name = "_".repeat(64 + extra)
      const id = "-".repeat(128 + extra)
      expect(chatTools.safeParse([{ type: "function", function: { name } }]).success).toBe(ok)
      expect(responseTools.safeParse([{ ...tool, name }]).success).toBe(ok)
      expect(chatMessages.safeParse([{ role: "tool", tool_call_id: id, content: "" }]).success).toBe(ok)
      expect(responseInput.safeParse([{ type: "function_call", call_id: id, ...call.function }]).success).toBe(ok)
      expect(responseInput.safeParse([{ ...messages[0], id: "a".repeat(256 + extra) }]).success).toBe(ok)
      const text = "a".repeat(65536 + extra)
      expect(chatMessages.safeParse([{ role: "user", content: text }]).success).toBe(ok)
      expect(responseInput.safeParse(text).success).toBe(ok)
      const history = Array(512 + extra).fill(messages[0])
      expect(chatMessages.safeParse(history).success).toBe(ok)
      expect(responseInput.safeParse(history).success).toBe(ok)
      expect(responseTools.safeParse(Array(128 + extra).fill(tool)).success).toBe(ok)
      expect(chatMessages.safeParse([{ role: "assistant", tool_calls: Array(128 + extra).fill(call) }]).success).toBe(ok)
      for (const type of ["text", "input_text"]) {
        const content = Array(128 + extra).fill({ type, text: "" })
        const schema = type === "text" ? chatMessages : responseInput
        expect(schema.safeParse([{ role: "user", content }]).success).toBe(ok)
      }
    }
  })

  test("visits union fields in order and rejects invalid input before reading the grant", async () => {
    const reads: PropertyKey[] = []
    const message = new Proxy(messages[0], {
      get(object, key) {
        reads.push(key)
        return Reflect.get(object, key)
      },
    })
    chatMessages.parse([message])
    expect(reads).toEqual(["role", "content", "name", "tool_calls", "refusal", "parsed", "role", "content", "name"])
    const grant = new Proxy(target, { get() { throw new Error("unexpected target read") } })
    const invalid = normalizeProviderRequest("chat", { model, messages: [{ role: "assistant" }] }, grant)
    if (!(invalid instanceof Response)) throw new Error("Expected invalid request")
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: {
      code: "invalid_request", type: "invalid_request_error", param: null,
      message: "Expected text input, optional function tools and a maximum of 4096 output tokens. Unsupported fields are rejected.",
    } })
  })
})
