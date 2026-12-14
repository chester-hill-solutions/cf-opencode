import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startPortableProvider } from "../scripts/portable-provider-host"

test("packaged provider host runs a synthetic SSE turn through the loopback proxy", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-portable-host-"))
  const configPath = join(root, "opencode.json")
  process.env.ABOITEAU_PROVIDER_CREDENTIAL = "real-provider-secret"
  process.env.ABOITEAU_PROVIDER_UPSTREAM = "https://provider.example.test/v1/chat/completions"
  process.env.ABOITEAU_PROVIDER_MODEL = "real-model"
  const realFetch = globalThis.fetch
  let upstreamURL = "", upstreamAuth = "", upstreamBody = ""
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    upstreamURL = request.url
    upstreamAuth = request.headers.get("authorization") ?? ""
    upstreamBody = await request.text()
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {\"choices\":[]}\n\ndata: [DONE]\n\n")); c.close() } })
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  }) as typeof fetch
  const runtime = await startPortableProvider(root, { configPath })
  try {
    expect(process.env.ABOITEAU_PROVIDER_CREDENTIAL).toBeUndefined()
    expect(process.env.ABOITEAU_PROVIDER_UPSTREAM).toBeUndefined()
    expect(statSync(configPath).mode & 0o777).toBe(0o600)
    const text = readFileSync(configPath, "utf8")
    expect(text).not.toContain("real-provider-secret")
    const provider = Object.values(runtime.config.providers)[0]
    if (!provider) throw new Error("provider config missing")
    const base = provider.settings.baseURL
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(base).not.toContain("provider.aboiteau")
    const models = await (await realFetch(base + "/models")).json() as { data: { id: string; object: string }[] }
    expect(models.data).toEqual([{ id: "portable", object: "model" }])
    const response = await realFetch(base + "/chat/completions", {
      method: "POST", headers: { authorization: "Bearer " + provider.settings.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ model: "portable", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(await response.text()).toContain("data: [DONE]")
    expect(upstreamURL).toBe("https://provider.example.test/v1/chat/completions")
    expect(upstreamAuth).toBe("Bearer real-provider-secret")
    expect(upstreamBody).toContain("real-model")
    expect(upstreamBody).toContain("\"stream\":true")
    expect(JSON.stringify(runtime.config)).not.toContain("real-provider-secret")
  } finally { await runtime.close(); globalThis.fetch = realFetch }
  await expect(realFetch(runtime.config.providers["aboiteau-proxy"]?.settings.baseURL + "/models")).rejects.toThrow()
})

test("missing provider credentials fail closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "aboiteau-portable-host-"))
  delete process.env.ABOITEAU_PROVIDER_CREDENTIAL
  delete process.env.ABOITEAU_PROVIDER_CREDENTIAL_FILE
  await expect(startPortableProvider(root)).rejects.toThrow(/credential/)
})
