import { afterEach, describe, expect, it, vi } from "vitest"
import { env, exports as entrypoints } from "cloudflare:workers"
import { AgentProviderStore } from "../src/agent-provider-store"
import { createProviderProxyGrant, PROVIDER_PROXY_HOST, PROVIDER_PROXY_PATH } from "../src/provider-egress"
import { conversationKey } from "../src/tenancy"
import { agentSettingsName } from "../src/vault"

const model = "r1-7a-probe"
const agent = { tenantID: "egress", agentID: "provider" }
const ownerKey = conversationKey(agent, "owner-a")

async function seedCredential(key = "R1_7A_UPSTREAM_TEST_ONLY") {
  const store = new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY)
  await store.save(await store.load(), "openai", {
    id: "cred_egress", integrationID: "openai", active: true, label: "Provider", value: { type: "key", key },
  })
}
function request(token: string) {
  return new Request(`http://${PROVIDER_PROXY_HOST}${PROVIDER_PROXY_PATH}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", cookie: "untrusted-cookie" },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "synthetic probe" }] }),
  })
}

afterEach(() => vi.unstubAllGlobals())

describe("provider egress Worker entrypoint", () => {
  it("uses trusted binding props and injects the per-agent vault credential", async () => {
    await seedCredential()
    const grant = await createProviderProxyGrant(ownerKey, model)
    const upstream = vi.fn(async (outbound: Request) => {
      expect(outbound.url).toBe("https://api.openai.com/v1/chat/completions")
      expect(outbound.redirect).toBe("manual")
      expect(outbound.headers.get("authorization")).toBe("Bearer R1_7A_UPSTREAM_TEST_ONLY")
      expect(outbound.headers.has("cookie")).toBe(false)
      expect(await outbound.json()).toMatchObject({ model, stream: false })
      return Response.json({ choices: [{ message: { content: "synthetic success" } }] }, {
        headers: { authorization: "must-not-leak", "set-cookie": "must-not-leak" },
      })
    })
    vi.stubGlobal("fetch", upstream)
    const binding = entrypoints.ProviderEgress({ props: grant.scope })
    const response = await binding.fetch(request(grant.token))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: "synthetic success" } }] })
    expect(response.headers.has("authorization")).toBe(false)
    expect(response.headers.has("set-cookie")).toBe(false)
    expect(upstream).toHaveBeenCalledTimes(1)
  }, 15_000)

  it("rejects a token from another binding and an expired capability without upstream work", async () => {
    const first = await createProviderProxyGrant(ownerKey, model)
    const second = await createProviderProxyGrant(conversationKey(agent, "owner-b"), model)
    const upstream = vi.fn(async () => { throw new Error("unexpected network access") })
    vi.stubGlobal("fetch", upstream)
    expect((await entrypoints.ProviderEgress({ props: second.scope }).fetch(request(first.token))).status).toBe(401)
    expect((await entrypoints.ProviderEgress({ props: { ...first.scope, expiresAt: Date.now() - 1 } }).fetch(request(first.token))).status).toBe(403)
    expect(upstream).not.toHaveBeenCalled()
  })
})
