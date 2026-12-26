import { describe, expect, test } from "bun:test"
import { Schema } from "../runtime/opencode/node_modules/effect/dist/index.js"
import * as OpenCodeConfig from "../runtime/opencode/node_modules/@opencode/schema/dist/config.js"
import { ai } from "../runtime/opencode/node_modules/@opencode/ai/dist/index.js"
import * as chat from "../runtime/opencode/node_modules/@opencode/ai/dist/providers/openai-compatible.js"
import { authorizeProviderRequest, createProviderProxyGrant } from "../src/provider-egress"
import { channelModel } from "../src/provider-channel/types"
import { normalizeProviderRequest, serializeProviderReply } from "../src/provider-channel/protocol"
import { brokerConfig, providerProxyConfig } from "../src/provider-proxy-config"

const token = `prx_${"a".repeat(64)}`

describe("providerProxyConfig", () => {
  test("builds a single OpenAI-compatible scoped proxy provider accepted by installed OpenCode schema", () => {
    const config = providerProxyConfig("gpt-4o-mini", token)

    expect(config).toEqual({
      model: "aboiteau-proxy/gpt-4o-mini",
      providers: {
        "aboiteau-proxy": {
          name: "Scoped provider proxy",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL: "http://provider.aboiteau/v1",
            apiKey: token,
          },
          models: {
            "gpt-4o-mini": {
              name: "Scoped provider model",
              limit: { context: 32768, output: 1024 },
            },
          },
        },
      },
    })
    expect(() => Schema.decodeUnknownSync(OpenCodeConfig.Info)(config)).not.toThrow()
  })

  test("rejects model names that can escape the single model key", () => {
    for (const model of ["", "../other", "openai/gpt-4", "a".repeat(65), "bad model"]) {
      expect(() => providerProxyConfig(model, token)).toThrow("invalid provider proxy model name")
    }
  })

  test("accepts only the scoped proxy token shape", () => {
    for (const badToken of ["", "real-provider-key", `prx_${"A".repeat(64)}`, `prx_${"a".repeat(63)}`]) {
      expect(() => providerProxyConfig("model-1", badToken)).toThrow("invalid provider proxy token")
    }
  })
})

test("routes the installed OpenCode client through the exact isolated model, token and schema", async () => {
  const grant = await createProviderProxyGrant("private-job", channelModel)
  const alias = "aboiteau-proxy/" + channelModel
  const config = brokerConfig(alias, grant.token)
  expect(() => Schema.decodeUnknownSync(OpenCodeConfig.Info)(config)).not.toThrow()
  expect(() => brokerConfig("openai/" + channelModel, grant.token)).toThrow()
  expect(() => brokerConfig(alias, "synthetic-vault-marker")).toThrow()
  expect(brokerConfig("other/model")).toBeUndefined()
  const settings = config?.providers["aboiteau-proxy"]?.settings
  if (!settings) throw new Error("missing proxy settings")
  const model = chat.model(channelModel, settings)
  async function transport(url: string | Request | URL, init?: RequestInit) {
    const request = url instanceof Request ? new Request(url, init) : new Request(String(url), init)
    const body = await authorizeProviderRequest(request, grant.scope)
    if (body instanceof Response) throw new Error(await body.text())
    const input = normalizeProviderRequest("chat", body, { mode: "model", alias: channelModel })
    if (input instanceof Response) throw new Error(await input.text())
    expect(input.upstream).toMatchObject({ model: channelModel, store: false, n: 1 })
    return serializeProviderReply({
      kind: "chat", id: "chatcmpl-fixture", created: 1, alias: channelModel,
      status: "completed", store: false, background: false, includeUsage: true,
      result: { content: "Fixture", finishReason: "stop", usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
    }, input.stream)
  }
  const response = await ai.generate({
    model, prompt: "Test", http: { fetch: Object.assign(transport, { preconnect() {} }) },
  })
  const text = response.message.content
    .map(part => part.type === "text" ? part.text : "")
    .join("")
  expect(text).toBe("Fixture")
})
