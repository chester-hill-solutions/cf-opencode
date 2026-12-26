import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { EXPECTED_OPENCODE_VERSION } from "../src/accounting-policy"
import { providerAccountKey } from "../src/agent-provider-store"
import { ProviderCatalogCache } from "../src/conversation/provider-catalog-cache"
import { ProviderFixture } from "./helpers/agent-providers"

async function fixture() {
  const key = providerAccountKey({ tenantID: "catalog", agentID: crypto.randomUUID() })
  const runtime = new ProviderFixture()
  const stub = () => env.CONVERSATION.getByName(key)
  await runtime.install(key)
  const post = (command: object) => stub().fetch("https://conversation/agent-providers", {
    method: "POST", headers: { "x-conversation-key": key }, body: JSON.stringify(command),
  })
  const browse = (refresh = false, owner = "scope", operation = "models") => post({ operation, owner, refresh })
  const loads = () => runtime.requests.filter(path => path.endsWith("/api/model")).length
  const restart = async () => {
    await expect(runInDurableObject(stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/abort/)
    await runtime.install(key)
  }
  return { browse, post, runtime, loads, restart, stub }
}

it("coalesces forced refreshes and persists safe metadata through account eviction", async () => {
  const { browse, runtime, loads, restart, stub } = await fixture()
  const batch = await Promise.all(Array.from({ length: 5 }, () => browse(true)))
  for (const entry of batch) expect(await entry.json()).toMatchObject({ cache: { status: "live" } })
  expect(loads()).toBe(1)
  await browse(false, "scope", "integrations")
  await restart()
  runtime.requests = []
  for (const kind of ["models", "integrations"]) {
    expect(await (await browse(false, "scope", kind)).json()).toMatchObject({ cache: { status: "cached" } })
  }
  expect(runtime.requests).toEqual([])
  await runInDurableObject(stub(), async (_, ctx) => {
    const slots = await ctx.storage.list({ prefix: "catalog:" })
    expect(slots.size).toBe(2)
    expect([...slots.keys()].sort()).toEqual([
      `catalog:${EXPECTED_OPENCODE_VERSION}:v1:integrations`,
      `catalog:${EXPECTED_OPENCODE_VERSION}:v1:models`,
    ])
    expect(JSON.stringify([...slots.values()])).not.toMatch(/synthetic-secret|private|connections|headers/)
  })
  await browse(false, "other-session")
  expect(loads()).toBe(1)
})

it("never authorizes from cache, retains fresh data on upstream failure and discovers new choices", async () => {
  const { browse, runtime, post } = await fixture()
  expect((await browse()).status).toBe(200)
  runtime.offline = true
  expect((await post({ operation: "models" })).status).toBe(503)
  expect((await browse(true)).status).toBe(503)
  expect((await browse()).status).toBe(200)
  expect((await browse(false, "different-user")).status).toBe(503)
  expect((await (await fixture()).browse()).status).toBe(200)
  runtime.offline = false
  runtime.extraModel = true
  runtime.incomplete = 1
  expect(await (await browse(true)).text()).toContain("novel/available-now")
  expect(await (await browse()).text()).toContain("novel/available-now")
})

it("serializes connect, replace and disconnect with catalogue loads and retains a removal path for missing providers", async () => {
  const { browse, post, runtime, loads } = await fixture()
  const add = { operation: "key", integrationID: "novel", key: "test-key" }
  // Concurrent transports may arrive in either order. Only the read after
  // the acknowledged mutation must observe its new revision.
  const first = await browse()
  const [racing, added] = await Promise.all([browse(), post(add)])
  expect(racing.ok).toBe(true)
  const second = await browse()
  expect([first.status, added.status, second.status]).toEqual([200, 200, 200])
  expect(loads()).toBe(2)
  expect((await post({ ...add, replace: "cred_1" })).ok).toBe(true)
  await browse()
  expect(loads()).toBe(3)
  runtime.missingIntegration = true
  const integrations = await (await browse(false, "scope", "integrations")).json()
  expect(integrations).toMatchObject({ data: expect.arrayContaining([
    { id: "novel", name: "novel", unavailable: true, methods: [], connections: [{ id: "cred_2", type: "key" }] },
  ]) })
  expect((await post({ operation: "disconnect", integrationID: "novel", replace: "cred_2" })).ok).toBe(true)
  await browse()
  expect(loads()).toBe(4)
})

it("expires at five minutes and ignores revisions and clock regressions", async () => {
  let now = 10
  const cache = new ProviderCatalogCache(undefined, () => now)
  const scope = { owner: "one", operation: "models" as const }
  const snapshot = { revision: 1, credentials: [], managed: [] }
  const models = [{ ref: "p/id", providerID: "p", id: "id", name: "Chat", enabled: true }]
  await cache.live(scope, snapshot, { models })
  expect(await cache.read(scope, { ...snapshot, revision: 2 })).toBeUndefined()
  now--
  expect(await cache.read(scope, snapshot)).toBeUndefined()
  now += 300_000
  expect(await cache.read(scope, snapshot)).toMatchObject({ models })
  now++
  expect(await cache.read(scope, snapshot)).toBeUndefined()
})
