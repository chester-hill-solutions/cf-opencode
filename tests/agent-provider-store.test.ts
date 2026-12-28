import { expect, spyOn, test } from "bun:test"
import { agentProviderStoreBackend as backend } from "../src/blood/api-agent-provider-store"

interface Entry {
  id: string
  integrationID: string
  label?: string
  active: boolean
  value: object
}
interface Client {
  list(): Promise<Entry[]>
  remove(input: { credentialID: string }): Promise<void>
  create(input: Omit<Entry, "active"> & { activate: boolean }): Promise<void>
  activate(input: { credentialID: string }): Promise<void>
}

const { reconcileProviders, providerStoreRoute } = await import("../src/agent-provider-store" as string) as {
  providerStoreRoute(request: object, ctx: object, settings: object): Promise<Response>
  reconcileProviders(client: { credential: Client }, snapshot: { revision: number; credentials: Entry[]; managed: string[] },
    account?: { pendingLabel?: string }): Promise<void>
}

const key = { id: "local", integrationID: "private-integration", label: "private-label", active: false,
  value: { type: "key", key: "private-key" } }
const oauth = { ...key, id: "device", value: { type: "oauth", methodID: "device", expires: 11, access: "private-access",
  refresh: "private-refresh", metadata: { orgID: "private-org", server: "private-server" } } }

test("list precedes per-OAuth clocks; all removals finish before activation and stripped creation", async () => {
  const effects: unknown[] = []
  const credential: Client = {
    async list() { effects.push("list"); return [key, oauth, { ...key, id: "stale" }] },
    async remove({ credentialID }) { effects.push(credentialID); await Promise.resolve(); effects.push("done") },
    async activate({ credentialID }) { effects.push(["activate", credentialID]) },
    async create(input) { effects.push(input) },
  }
  let time = 10
  const clock = spyOn(Date, "now").mockImplementation(() => { effects.push("clock"); return time++ })
  const order = spyOn(backend, "providerStoreOrder")
  const projection = spyOn(backend, "providerStoreProjection")
  try {
    await reconcileProviders({ credential }, { revision: 1, credentials: [key, oauth, { ...oauth, id: "expired" }],
      managed: [key.integrationID] })
    expect(JSON.stringify([order.mock.calls, projection.mock.calls])).not.toContain("private-")
  } finally {
    clock.mockRestore()
    order.mockRestore()
    projection.mockRestore()
  }
  expect(effects).toEqual(["list", "clock", "clock", "device", "stale", "done", "done", ["activate", "local"],
    { id: oauth.id, integrationID: oauth.integrationID, label: oauth.label, activate: true,
      value: { type: "oauth", methodID: "device", access: "private-access", refresh: "", expires: 0, metadata: { orgID: "private-org" } } }])
})

test("account protects an undefined pending label and stops after a failed removal", async () => {
  const calls: string[] = []
  const credential: Client = {
    async list() { return [{ ...key, label: undefined }, { ...key, id: "old" }] },
    async remove({ credentialID }) { calls.push(credentialID); throw Error("refused") },
    async activate() { calls.push("activate") },
    async create() { calls.push("create") },
  }
  await expect(reconcileProviders({ credential }, { revision: 1, credentials: [{ ...key, id: "new" }], managed: [] }, {}))
    .rejects.toThrow("refused")
  expect(calls).toEqual(["old"])
})

test("provider store checks scope and reads storage before inspecting the method", async () => {
  const effects: string[] = []
  const request = {
    get method() { effects.push("method"); return "PUT" },
    async json() { effects.push("body"); return null },
  }
  const ctx = {
    id: { name: "global" },
    storage: { async get() { effects.push("storage"); return undefined } },
  }
  expect((await providerStoreRoute(request, ctx, {})).status).toBe(403)
  expect(effects).toEqual([])
  ctx.id.name = "tenant:one:agent:two"
  await expect(providerStoreRoute(request, ctx, {})).rejects.toThrow("next.revision")
  expect(effects).toEqual(["storage", "method", "method", "body"])
})
