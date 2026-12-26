import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { AgentProviderStore } from "../src/agent-provider-store"
import { AgentProviderAccount } from "../src/conversation/agent-providers"
import { makeClient } from "../src/opencode"
import { renewDevice } from "../src/conversation/opencode-device"
import { agentSettingsName, agentVaultWorkspace } from "../src/vault"
import { deriveWorkspaceKey, encrypt, keyFingerprint, parseCiphertext } from "@chester-hill-solutions/vault/core"

async function device(server = "https://opencode.ai/console") {
  const agent = { tenantID: "provider-tests", agentID: crypto.randomUUID() }
  const stub = env.SETTINGS.getByName(agentSettingsName(agent))
  const store = new AgentProviderStore(stub, agent, env.VAULT_MASTER_KEY)
  const original = await store.load()
  await store.save(original, "opencode", {
    active: true, integrationID: "opencode", id: "cred_login", label: "test",
    value: { type: "oauth", methodID: "device", access: "test-access", refresh: "test-refresh", expires: Date.now(),
      metadata: { server, orgID: "test-org" } },
  })
  return { agent, stub, store, current: await store.load() }
}

describe("scoped provider custody", () => {
  it("rotates a single device grant, verifies the fixed destination and persists the new grant across cold starts", async () => {
    const { agent, stub, store, current } = await device()
    const renewed = await renewDevice(store, current, async (url, init) => {
      expect(url).toBe("https://opencode.ai/console/auth/device/token")
      expect(init.redirect).toBe("error")
      expect(JSON.parse(String(init.body))).toEqual({ grant_type: "refresh_token", client_id: "opencode-cli", refresh_token: "test-refresh" })
      return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, org_id: "test-org" })
    })
    expect(renewed.revision).toBe(2)
    expect(renewed.credentials[0]?.value).toMatchObject({ access: "new-access", refresh: "new-refresh" })
    expect(await new AgentProviderStore(stub, agent, env.VAULT_MASTER_KEY).load()).toEqual(renewed)
    expect(await renewDevice(store, renewed, async () => { throw new Error("premature rotation") })).toEqual(renewed)
    await expect(store.save(current, "opencode")).rejects.toThrow(/refused/)
    expect(await store.load()).toEqual(renewed)
    const mixed = new AgentProviderStore(stub, { ...agent, agentID: "another" }, env.VAULT_MASTER_KEY)
    await expect(mixed.load()).rejects.toThrow()
    const global = env.SETTINGS.getByName("global")
    expect((await global.fetch("https://settings/agent-providers")).status).toBe(403)
  })

  it("refuses a custom issuer, changed organization and failed refresh without replacing the current record", async () => {
    const different = await device("https://example.test")
    const denied = renewDevice(different.store, different.current, async () => { throw new Error("unexpected fetch") })
    await expect(denied).rejects.toThrow(/unrecognized/)
    const { store, current } = await device()
    await expect(renewDevice(store, current, async () => Response.json({
      access_token: "new", refresh_token: "new", expires_in: 3600, org_id: "other",
    }))).rejects.toThrow(/changed/)
    await expect(renewDevice(store, current, async () => new Response("test-refresh", { status: 400 }))).rejects.toThrow(/could not renew/)
    expect(await store.load()).toEqual(current)
  })

  it("rejects a first v3 write even from a writer with the correct revision", async () => {
    const agent = { tenantID: "provider-tests", agentID: crypto.randomUUID() }
    const stub = env.SETTINGS.getByName(agentSettingsName(agent))
    const master = env.VAULT_MASTER_KEY
    if (!master) throw new Error("Missing fixture key")
    const key = await deriveWorkspaceKey(master, "agent-providers/" + agentVaultWorkspace(agent))
    const snapshot = { revision: 1, credentials: [], managed: [] }
    const ciphertext = await encrypt(JSON.stringify(snapshot), key, await keyFingerprint(master))
    const response = await stub.fetch("https://settings/agent-providers", {
      method: "PUT", body: JSON.stringify({ revision: 1, ciphertext }),
    })
    expect(response.status).toBe(409)
    expect(await new AgentProviderStore(stub, agent, master).load()).toEqual({ ...snapshot, revision: 0 })
  })

  it("preserves a v3 ciphertext on replacement and rolls back failed or stale writes", async () => {
    const { agent, stub, store, current } = await device()
    const readCiphertext = async () => {
      const response = await stub.fetch("https://settings/agent-providers")
      return (await response.json<{ ciphertext: string }>()).ciphertext
    }
    const legacy = await readCiphertext()
    expect(parseCiphertext(legacy).version).toBe("v2")
    const put = (revision: number, ciphertext: string) => stub.fetch("https://settings/agent-providers", {
      method: "PUT", body: JSON.stringify({ revision, ciphertext }),
    })
    const master = env.VAULT_MASTER_KEY
    if (!master) throw new Error("Missing fixture key")
    const key = await deriveWorkspaceKey(master, "agent-providers/" + agentVaultWorkspace(agent))
    const revision = current.revision + 1
    const v3 = await encrypt(JSON.stringify({ ...current, revision }), key, await keyFingerprint(master))
    expect((await put(revision, v3)).status).toBe(409)
    expect(await readCiphertext()).toBe(legacy)
    // Simulate a v3 row that predates rollback, outside the guarded write route.
    await runInDurableObject(stub, async (_instance, ctx) => {
      await ctx.storage.put("agent-provider-snapshot", { revision, ciphertext: v3 })
    })
    expect((await put(revision + 1, legacy)).status).toBe(409)
    expect(await readCiphertext()).toBe(v3)
    await store.save(await store.load(), "opencode", {
      active: true, integrationID: "opencode", id: "cred_replaced", label: "replacement",
      value: { type: "key", key: "synthetic-replacement" },
    })
    expect(parseCiphertext(await readCiphertext()).version).toBe("v3")

    const saved = await store.load()
    const refusing = new AgentProviderStore({
      async fetch(input, init) {
        if (init?.method === "PUT") return new Response(null, { status: 503 })
        return stub.fetch(input, init)
      },
    }, agent, env.VAULT_MASTER_KEY)
    await expect(refusing.save(saved, "other", {
      active: true, integrationID: "other", id: "cred_other", label: "other",
      value: { type: "key", key: "synthetic-other" },
    })).rejects.toThrow(/refused/)
    expect(await store.load()).toEqual(saved)

    await expect(store.save(current, "stale")).rejects.toThrow(/refused/)
    expect(await store.load()).toEqual(saved)
    await store.save(saved, "opencode")
    const reopened = new AgentProviderStore(stub, agent, master)
    expect(await reopened.load()).toEqual({ revision: saved.revision + 1, credentials: [], managed: ["opencode"] })
    expect(parseCiphertext(await readCiphertext()).version).toBe("v3")
  })
})

it("returns the account runtime slot after catalogue reads and keeps it only while sign-in is pending", async () => {
  const { store } = await device()
  const calls: string[] = []
  const client = makeClient(async (input, init) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === "/api/credential") return Response.json({ data: [] })
    if (path === "/api/integration") return Response.json({ data: [
      { id: "opencode", methods: [{ type: "oauth", id: "device", label: "Account" }], connections: [] },
    ] })
    if (path.endsWith("/oauth")) return Response.json({ data: {
      attemptID: "attempt", mode: "auto", url: "https://example.test", time: { created: Date.now(), expires: Date.now() + 600_000 },
    } })
    if (request.method === "DELETE") return new Response(null, { status: 204 })
    throw new Error("unexpected SDK request")
  })
  const account = new AgentProviderAccount(store, async fn => { calls.push("use"); return fn(client) }, async () => { calls.push("release") })
  const post = (body: object) => account.fetch(new Request("https://conversation/agent-providers", { method: "POST", body: JSON.stringify(body) }))
  // Remove the expiring fixture without waking OpenCode or fetching a token.
  expect((await post({ operation: "disconnect", integrationID: "opencode", replace: "cred_login" })).ok).toBe(true)
  expect(calls).toEqual(["release"])
  expect((await post({ operation: "integrations" })).ok).toBe(true)
  expect(calls).toEqual(["release", "use", "release"])
  const start = { operation: "oauth", integrationID: "opencode", owner: "owner", methodID: "device" }
  expect((await post(start)).ok).toBe(true)
  expect(calls.at(-1)).toBe("use")
  expect((await post({ ...start, operation: "cancel", attemptID: "attempt" })).ok).toBe(true)
  expect(calls.at(-1)).toBe("release")
})
