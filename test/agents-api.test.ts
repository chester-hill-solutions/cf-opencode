import { afterEach, describe, expect, it, vi } from "vitest"
import { code, create, send, setup } from "./helpers/agents-db"

afterEach(() => vi.restoreAllMocks())

describe("agents identity API", () => {
  it("creates an agent and bootstraps its tenant with the local sentinel", async () => {
    const state = setup()
    const response = await create(state, { id: "research", name: " Research " })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      agent: { id: "research", tenant: "workspace", name: "Research", enabled: true, default: false },
    })
    expect(state.tenants.get("workspace")).toMatchObject({
      slack_team_id: "local:workspace",
      name: "workspace",
    })
  })

  it("returns 409 for duplicate ids", async () => {
    const state = setup()
    await create(state, { id: "writer", name: "Writer" })
    const response = await create(state, { id: "writer", name: "Duplicate" })
    expect(response.status).toBe(409)
    expect(await code(response)).toBe("AGENT_EXISTS")
  })

  it("does not demote the default when a duplicate create is refused", async () => {
    const state = setup()
    await create(state, { id: "one", name: "One", tenant: "team", default: true })
    const response = await create(state, { id: "one", name: "One again", tenant: "team", default: true })
    expect(response.status).toBe(409)
    expect(state.agents.get("one")?.is_default).toBe(1)
  })

  it("demotes the tenant default before assigning a new default", async () => {
    const state = setup()
    await create(state, { id: "one", name: "One", tenant: "team", default: true })
    await create(state, { id: "two", name: "Two", tenant: "team", default: true })
    expect(state.agents.get("one")?.is_default).toBe(0)
    expect(state.agents.get("two")?.is_default).toBe(1)
  })

  it("lists agents newest first and filters by tenant", async () => {
    const state = setup()
    vi.spyOn(Date, "now").mockReturnValueOnce(100).mockReturnValueOnce(200)
    await create(state, { id: "older", name: "Older", tenant: "team" })
    await create(state, { id: "newer", name: "Newer", tenant: "team" })
    await create(state, { id: "other", name: "Other", tenant: "elsewhere" })
    const all = await send(state, "/api/agents", "GET")
    expect(all.status).toBe(200)
    expect((await all.json() as { agents: Array<{ id: string }> }).agents.map(agent => agent.id))
      .toEqual(["other", "newer", "older"])
    const filtered = await send(state, "/api/agents?tenant=team", "GET")
    expect((await filtered.json() as { agents: Array<{ id: string }> }).agents.map(agent => agent.id))
      .toEqual(["newer", "older"])
  })

  it("gets and updates an agent without moving its tenant", async () => {
    const state = setup()
    await create(state, { id: "writer", name: "Writer", tenant: "team" })
    const get = await send(state, "/api/agents/writer", "GET")
    expect((await get.json() as { agent: Record<string, unknown> }).agent).toMatchObject({ id: "writer", tenant: "team" })
    const update = await send(state, "/api/agents/writer", "PUT", {
      body: { name: "Editor", description: "Primary", enabled: false, default: true },
    })
    expect(update.status).toBe(200)
    expect((await update.json() as { agent: Record<string, unknown> }).agent).toMatchObject({
      id: "writer", tenant: "team", name: "Editor", description: "Primary", enabled: false, default: true,
    })
  })

  it("refuses to delete the default agent", async () => {
    const state = setup()
    await create(state, { id: "main", name: "Main", default: true })
    const response = await send(state, "/api/agents/main", "DELETE")
    expect(response.status).toBe(409)
    expect(await code(response)).toBe("CANNOT_DELETE_DEFAULT")
  })

  it("deletes identity but reports retained agent data", async () => {
    const state = setup()
    await create(state, { id: "temporary", name: "Temporary" })
    const response = await send(state, "/api/agents/temporary", "DELETE")
    expect(await response.json()).toEqual({
      ok: true, retained: ["settings", "conversations", "checkpoints"],
    })
    expect(state.agents.has("temporary")).toBe(false)
  })

  it("rejects invalid ids, names, and body shapes", async () => {
    const state = setup()
    expect(await code(await create(state, { id: "UPPER", name: "Valid" }))).toBe("INVALID_AGENT_ID")
    expect(await code(await create(state, { id: "lower", name: " \t " }))).toBe("INVALID_AGENT_NAME")
    expect(await code(await create(state, ["not", "an", "object"]))).toBe("INVALID_BODY")
    expect(await code(await create(state, { id: "valid", name: "Valid", extra: true }))).toBe("UNKNOWN_FIELD")
    expect(await code(await send(state, "/api/agents/bad.id", "GET"))).toBe("INVALID_AGENT_ID")
  })

  it("returns 503 when D1 is not bound", async () => {
    const state = setup({ tenancy: false })
    const response = await send(state, "/api/agents", "GET")
    expect(response.status).toBe(503)
    expect(await code(response)).toBe("TENANCY_UNAVAILABLE")
  })

  it("requires the operator bearer and distinguishes missing from wrong tokens", async () => {
    const missing = setup({ token: null })
    expect((await send(missing, "/api/agents", "GET")).status).toBe(503)
    const wrong = setup()
    expect((await send(wrong, "/api/agents", "GET", { authorization: "Bearer wrong" })).status).toBe(401)
  })

  it("keeps the Settings DO endpoint on the existing agent route", async () => {
    const state = setup()
    await create(state, { id: "writer", name: "Writer" })
    const response = await send(state, "/api/agents/writer/settings", "GET")
    expect(await response.json()).toEqual({
      ok: true, name: "tenant:workspace:agent:writer", path: "/get",
    })
  })
})
