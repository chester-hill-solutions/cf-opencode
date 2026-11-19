import { describe, expect, test } from "bun:test"
import { ModelPortError, openAiCompatiblePort, syntheticPort } from "../src/model-port"

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

describe("OpenAI-compatible model port", () => {
  test("posts the request shape and reads text and usage", async () => {
    let seen: Request | undefined
    const port = openAiCompatiblePort({
      baseUrl: "https://models.test/v1/",
      apiKey: "secret-key",
      fetch: async (input, init) => {
        seen = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
        return json({ choices: [{ message: { content: "hello" } }], usage: { prompt_tokens: 12, completion_tokens: 3 } })
      },
    })
    const result = await port.complete({ model: "test-model", messages: [{ role: "user", text: "hi" }] })
    expect(result).toEqual({ text: "hello", usage: { input: 12, output: 3 } })
    expect(seen?.url).toBe("https://models.test/v1/chat/completions")
    expect(seen?.headers.get("authorization")).toBe("Bearer secret-key")
    expect(seen?.redirect).toBe("manual")
    expect(await seen?.json()).toEqual({
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    })
  })

  test("parses tool calls without executing them", async () => {
    const port = openAiCompatiblePort({
      baseUrl: "https://models.test/v1",
      apiKey: "k",
      fetch: async () => json({
        choices: [{ message: { content: "", tool_calls: [{ function: { name: "read", arguments: '{"path":"a.txt"}' } }] } }],
      }),
    })
    expect(await port.complete({ model: "m", messages: [] })).toEqual({
      text: "",
      usage: { input: 0, output: 0 },
      toolCalls: [{ name: "read", arguments: { path: "a.txt" } }],
    })
  })

  test("refuses a failed status without leaking the body", async () => {
    const port = openAiCompatiblePort({
      baseUrl: "https://models.test/v1",
      apiKey: "k",
      fetch: async () => new Response("provider secret detail", { status: 500 }),
    })
    const error = await port.complete({ model: "m", messages: [] }).catch((cause) => cause)
    expect(error).toBeInstanceOf(ModelPortError)
    expect(error.status).toBe(500)
    expect(String(error.message)).not.toContain("provider secret detail")
  })

  test("refuses invalid JSON, oversized bodies and empty completions", async () => {
    const invalid = openAiCompatiblePort({
      baseUrl: "https://models.test/v1", apiKey: "k",
      fetch: async () => new Response("not json"),
    })
    await expect(invalid.complete({ model: "m", messages: [] })).rejects.toBeInstanceOf(ModelPortError)

    const oversized = openAiCompatiblePort({
      baseUrl: "https://models.test/v1", apiKey: "k", maxResponseBytes: 8,
      fetch: async () => json({ choices: [{ message: { content: "far too long" } }] }),
    })
    await expect(oversized.complete({ model: "m", messages: [] })).rejects.toBeInstanceOf(ModelPortError)

    const empty = openAiCompatiblePort({
      baseUrl: "https://models.test/v1", apiKey: "k",
      fetch: async () => json({ choices: [{ message: { content: "" } }] }),
    })
    await expect(empty.complete({ model: "m", messages: [] })).rejects.toBeInstanceOf(ModelPortError)
  })
})

describe("synthetic port", () => {
  test("answers from the handler with no network", async () => {
    const port = syntheticPort(({ messages }) => ({
      text: messages.at(-1)?.text ?? "",
      usage: { input: 1, output: 1 },
    }))
    expect(await port.complete({ model: "m", messages: [{ role: "user", text: "echo" }] })).toMatchObject({ text: "echo" })
  })
})
