import { describe, expect, test } from "bun:test"
import { boundApiRequest, MAX_JSON_BYTES } from "../src/request-body"
import { parseObjectJson } from "../src/http-json"

function fixture(chunks: Uint8Array[], length?: string) {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk) },
    cancel() { cancelled = true; return new Promise<void>(() => {}) },
  })
  const request = new Request("https://example.test/api/settings", {
    body, method: "POST", headers: length ? { "content-length": length } : {},
  })
  return { request, cancelled: () => cancelled }
}

describe("ordinary request limits", () => {
  test.each([undefined, "1", "invalid"])("counts bytes instead of trusting %p", async length => {
    const { request, cancelled } = fixture([new Uint8Array(MAX_JSON_BYTES - 3), new TextEncoder().encode("🐦")], length)
    const result = await boundApiRequest(request, 1000)
    expect(result).toBeInstanceOf(Response)
    expect((result as Response).status).toBe(413)
    await Bun.sleep(0)
    expect(cancelled()).toBe(true)
  })

  test("rejects declared oversize before reading and aborts stalled uploads", async () => {
    const oversize = fixture([], String(MAX_JSON_BYTES + 1))
    expect((await boundApiRequest(oversize.request) as Response).status).toBe(413)
    expect(oversize.cancelled()).toBe(true)
    const stalled = fixture([])
    expect((await boundApiRequest(stalled.request, 10) as Response).status).toBe(408)
    await Bun.sleep(0)
    expect(stalled.cancelled()).toBe(true)
  })

  test.each([
    ["agent/credential-consent", 8192], ["agent/credential-consents/decision", 2048],
    ["workspace/invitations/preview", 4096], ["workspace/accept", 4096],
    ["tenants/team/workspace/invitations", 4096], ["agent/slack-access", 16_384],
  ] as const)("enforces the tighter %s limit before routing", async (path, limit) => {
    const request = new Request("https://example.test/api/" + path, { method: "POST", body: " ".repeat(limit + 1) })
    expect((await boundApiRequest(request) as Response).status).toBe(413)
  })

  test("direct object readers cannot opt out via content type", async () => {
    const input = new Request("https://example.test/rpc", { method: "POST", body: "{}".padEnd(MAX_JSON_BYTES + 1) })
    expect(await parseObjectJson(input)).toEqual({ ok: false, error: "request body too large" })
  })
})
