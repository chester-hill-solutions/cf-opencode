import { env, runInDurableObject } from "cloudflare:test"
import type { CredentialEntry } from "@opencode/client"
import { accountingPolicyConfig, accountingPolicyStart } from "./accounting-policy"
import { runtimeCache } from "./runtime-cache"

const api = "/api/integration/"
const oauth = api + "opencode/connect/oauth"

export class ProviderFixture {
  credentials: CredentialEntry[] = []
  requests: string[] = []
  configured?: Record<string, unknown>
  offline = false
  incomplete = 0
  extraModel = false
  namingModels: string[] = []
  missingIntegration = false
  failKey = false
  private label = ""
  private sequence = 0

  async install(key: string) {
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      runtimeCache(instance).invalidate()
      instance.transport = port => ({ fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init)
        const path = new URL(req.url).pathname
        this.requests.push(req.method + " " + path)
        return port === 4001 ? this.control(req, path) : this.opencode(req, path)
      } })
    })
  }

  private async control(req: Request, path: string) {
    if (path === "/status") return Response.json({ initialized: false })
    if (path === "/start") return Response.json(accountingPolicyStart)
    if (path === "/configure") {
      this.configured = await req.json<Record<string, unknown>>()
      return Response.json({ ok: true })
    }
    return new Response(null, { status: 404 })
  }

  private async opencode(req: Request, path: string) {
    if (path === "/api/config") return Response.json(accountingPolicyConfig)
    if (path === "/api/credential") return this.credentialsApi(req)
    if (path.startsWith("/api/credential/") && req.method === "DELETE") {
      this.credentials = this.credentials.filter(item => !path.endsWith("/" + item.id))
      return new Response(null, { status: 204 })
    }
    if (path === "/api/model") return this.models()
    if (path === "/api/integration") return this.integrations()
    if (path === api + "novel/connect/key") return this.connect(req)
    if (path.startsWith(oauth)) return this.oauth(req, path)
    return new Response(null, { status: 404 })
  }

  private async credentialsApi(req: Request) {
    if (req.method === "GET") return Response.json({ data: this.credentials })
    const value = await req.json<CredentialEntry>()
    this.credentials.push({ ...value, active: true })
    return Response.json({ data: value })
  }

  private models() {
    if (this.incomplete-- > 0) return Response.json({ data: [] })
    if (this.offline) return new Response("synthetic-secret", { status: 503 })
    return Response.json({ data: [
      ...this.namingModels.map(id => ({ providerID: "openai", id, name: id, enabled: true })),
      ...(this.extraModel ? [{ providerID: "novel", name: "Available", id: "available-now", enabled: true }] : []),
      { providerID: "opencode", name: "Existing", id: "deepseek-v4-pro", enabled: true },
      { providerID: "novel", name: "New", id: "v2/model", enabled: true, variants: [{ id: "high" }], headers: { token: "synthetic-secret" } },
      { providerID: "novel", name: "Unavailable", id: "disabled", enabled: false },
      { providerID: "novel", name: "Not chat", id: "image", type: "image", enabled: true },
    ] })
  }

  private integrations() {
    return Response.json({ data: [
      { id: "opencode", name: "OpenCode", methods: [{ type: "oauth", id: "device", label: "OpenCode account" }], connections: [] },
      { id: "novel", name: "Native provider", methods: [{ type: "key" }, { type: "oauth", id: "browser" }], connections: [
        { type: "env", name: "synthetic-secret" },
      ], metadata: { private: "synthetic-secret" } },
    ].filter(item => !this.missingIntegration || item.id !== "novel") })
  }

  private async connect(req: Request) {
    const { label, key } = await req.json<{ label: string; key: string }>()
    this.credentials.push({ label, integrationID: "novel", id: "cred_" + ++this.sequence, active: true, value: { type: "key", key } })
    if (this.failKey) return new Response(key, { status: 503 })
    return new Response(null, { status: 204 })
  }

  private async oauth(req: Request, path: string) {
    if (path === oauth) {
      this.label = (await req.json<{ label: string }>()).label
      return Response.json({ data: { attemptID: "att_1", mode: "auto", url: "https://auth.example.test/device",
        instructions: "Use device code", time: { created: Date.now(), expires: Date.now() + 600_000 } } })
    }
    if (req.method === "DELETE") return new Response(null, { status: 204 })
    this.credentials.push({ label: this.label, integrationID: "opencode", id: "cred_login", active: true,
      value: { type: "oauth", methodID: "device", refresh: "synthetic-refresh", access: "synthetic-access",
        expires: Date.now() + 3600_000, metadata: { server: "https://opencode.ai/console", email: "hidden@test.invalid" } } })
    return Response.json({ data: { status: "complete", message: "synthetic-secret" } })
  }
}
