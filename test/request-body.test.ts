import { SELF } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { MAX_JSON_BYTES } from "../src/request-body"
import { defaultConversationKey } from "./helpers/tenant-api-key"

const request = (path: string, body: BodyInit, method = "POST") => SELF.fetch("https://test" + path, {
  method, body, headers: { authorization: "Bearer test-token", "content-type": "text/plain" },
})

describe("edge request body limits", () => {
  it("bounds raw forwarding, adapters and JSON parsers independently of Content-Type", async () => {
    const bytes = new Uint8Array(MAX_JSON_BYTES + 1), key = encodeURIComponent(defaultConversationKey("C1:1"))
    for (const path of [
      "/api/settings", "/api/onboarding/opencode/integrations/fixture/connect/key", "/api/tenants",
      "/api/agent/triage", "/api/agent/publish", "/api/agent/code-chat", `/api/conversations/${key}/messages`,
      `/api/conversations/${key}/workspace/publish`, `/api/conversations/${key}/workspace/sync`, "/mcp", "/mcp/branches",
    ]) {
      const result = await request(path, bytes)
      expect(result.status, path).toBe(413)
      expect(await result.json()).toEqual({ error: "request body too large" })
    }
  })

  it("bounds provider inputs before authentication with OpenAI-shaped errors", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(65_536))
        controller.enqueue(Uint8Array.of(32))
        controller.close()
      },
    })
    const result = await request("/v1/responses", body)
    expect(result.status).toBe(413)
    expect(await result.json()).toMatchObject({ error: { code: "request_too_large", type: "invalid_request_error" } })
    expect((await request("/api/agent/provider-keys", new Uint8Array(4097))).status).toBe(413)
  })

  it("retains tighter limits on credential, session and settings routes", async () => {
    expect((await request("/api/agent/preferences", new Uint8Array(512 * 1024 + 1), "PUT")).status).toBe(413)
    expect((await request("/api/agent/integrations/x/connect/key", new Uint8Array(12_289))).status).toBe(413)
    expect((await request("/api/session/agent", new Uint8Array(1025))).status).toBe(413)
  })

  it("counts chunked bytes under workerd and leaves schema failures intact", async () => {
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_JSON_BYTES))
        controller.enqueue(Uint8Array.of(32))
        controller.close()
      },
    })
    expect((await request("/api/settings", chunks)).status).toBe(413)
    const boundary = await request("/api/settings", "[]".padEnd(MAX_JSON_BYTES))
    expect(boundary.status).toBe(400)
    expect(await boundary.json()).toEqual({ error: "body must be an object" })
    const invalid = await request("/api/settings", "{")
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: "invalid json" })
  })
})
