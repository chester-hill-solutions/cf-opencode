// Use the pinned runtime clients with an entirely in-process transport and synthetic data.
import assert from "node:assert/strict"
import OpenAI from "../runtime/opencode/node_modules/openai/index.mjs"
import { ai, tool } from "../runtime/opencode/node_modules/@opencode/ai/dist/index.js"
import * as chat from "../runtime/opencode/node_modules/@opencode/ai/dist/providers/openai-compatible.js"
import * as responses from "../runtime/opencode/node_modules/@opencode/ai/dist/providers/openai-compatible/responses.js"
import { normalizeProviderRequest, serializeProviderReply } from "../src/provider-channel/protocol"
import type { ProviderResult } from "../src/provider-channel/types"

const baseURL = "https://channel.invalid/v1"
const model = "aboiteau-model-fixture"
const apiKey = "synthetic-only"
const call = { id: "call_1", type: "function" as const, function: { name: "status", arguments: "{}" } }
const fixture = "Fixture ✓"
let turns = 0

async function transport(url: RequestInfo | URL, init?: RequestInit) {
  const request = new Request(url, init)
  const kind = request.url === baseURL + "/chat/completions" ? "chat" : "responses"
  if (kind === "responses") assert.equal(request.url, baseURL + "/responses")
  assert.equal(request.headers.get("authorization"), "Bearer " + apiKey)
  const body = await request.json()
  const input = normalizeProviderRequest(kind, body, { alias: model, mode: "model" })
  if (input instanceof Response) throw new Error(await input.text())
  assert.equal(input.upstream?.model, "gpt-6-luna")
  assert.equal(input.upstream?.stream, false)
  const result: ProviderResult = input.upstream?.tools && !JSON.stringify(input.upstream.messages).includes("tool_call_id")
    ? { content: null, finishReason: "tool_calls", toolCalls: [call] }
    : { content: fixture, finishReason: "stop" }
  result.usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
  return serializeProviderReply({
    kind, id: (kind === "chat" ? "chatcmpl-" : "resp_") + ++turns, alias: model, created: 123456,
    status: "completed", store: input.store, background: input.background, includeUsage: Boolean(input.includeUsage), result,
  }, input.stream)
}

const localFetch = Object.assign(transport, { preconnect() {} })

function assistantText(message: { content: ReadonlyArray<{ type: string; text?: string }> }) {
  return message.content
    .filter((part): part is { type: string; text: string } => part.type === "text" && typeof part.text === "string")
    .map(part => part.text)
    .join("")
}

async function sdk() {
  const client = new OpenAI({ apiKey, baseURL, fetch: localFetch, maxRetries: 0 })
  const messages = [{ role: "user" as const, content: "Hello" }]
  const input = "Hello"
  const completion = await client.chat.completions.create({ model, messages })
  assert.equal(completion.choices[0]?.message.content, fixture)
  const stream = client.chat.completions.stream({ model, messages, stream_options: { include_usage: true } })
  const final = await stream.finalChatCompletion()
  assert.equal(final.choices[0]?.message.content, fixture)
  assert.equal(final.usage?.total_tokens, 3)
  const response = await client.responses.create({ model, input })
  assert.equal(response.output_text, fixture)
  const events = client.responses.stream({ model, input })
  assert.equal((await events.finalResponse()).output_text, fixture)

  const fn = { name: "status", parameters: { type: "object", properties: {} }, strict: false }
  const chatTools = [{ type: "function" as const, function: fn }]
  const action = await client.chat.completions.stream({ model, messages, tools: chatTools }).finalChatCompletion()
  const assistant = action.choices[0]?.message
  assert.equal(assistant?.tool_calls?.[0]?.id, call.id)
  assert(assistant)
  await client.chat.completions.create({ model, messages: [...messages, assistant, { role: "tool", tool_call_id: call.id, content: "ok" }] })
  const tools = [{ type: "function" as const, ...fn }]
  const toolResult = await client.responses.stream({ model, input, tools }).finalResponse()
  const item = toolResult.output[0]
  assert(item?.type === "function_call")
  assert.equal(item.call_id, call.id)
  assert.equal(item.arguments, "{}")
  await client.responses.create({ model, input: [item, { type: "function_call_output", call_id: call.id, output: "ok" }] })
}

async function harness() {
  for (const provider of [chat, responses]) {
    const target = provider.model(model, { baseURL, apiKey })
    const result = await ai.generate({ model: target, prompt: "Hello", http: { fetch: localFetch } })
    assert.equal(assistantText(result.message), fixture)
    let calls = 0
    const status = tool({
      name: "status", description: "Synthetic fixture", input: { type: "object", properties: {} },
      execute: async () => { calls += 1; return "ok" },
    })
    const run = ai.loop({
      model: target, prompt: "Call status", tools: [status], http: { fetch: localFetch },
      until: state => state.steps.length >= 3,
    })
    const outcome = await ai.collect(run)
    assert.equal(calls, 1)
    assert.equal(assistantText(outcome.message), fixture)
  }
}

await sdk()
await harness()
assert.equal(turns, 14)
console.log("OpenAI and OpenCode clients passed synthetic Chat Completions and Responses checks.")
