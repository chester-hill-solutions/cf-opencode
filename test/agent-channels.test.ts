import { afterEach, describe, expect, it, vi } from "vitest"
import { code, create, send, setup } from "./helpers/agents-db"

afterEach(() => vi.restoreAllMocks())

describe("agent channel bindings API", () => {
  it("binds, repeats without changing createdAt, and lists in order", async () => {
    const state = setup()
    await create(state, { id: "worker", name: "Worker" })
    vi.spyOn(Date, "now").mockReturnValue(1234)
    const first = await send(state, "/api/agents/worker/channels", "PUT", {
      body: { team: "TABCDE", channel: "C12345" },
    })
    expect(first.status).toBe(201)
    const created = await first.json()
    expect(created).toEqual({
      binding: { team: "TABCDE", channel: "C12345", createdAt: 1234 },
      created: true,
    })
    vi.spyOn(Date, "now").mockReturnValue(5678)
    const repeated = await send(state, "/api/agents/worker/channels", "PUT", {
      body: { team: "TABCDE", channel: "C12345" },
    })
    expect(repeated.status).toBe(200)
    expect(await repeated.json()).toEqual({
      binding: { team: "TABCDE", channel: "C12345", createdAt: 1234 },
      created: false,
    })
    await send(state, "/api/agents/worker/channels", "PUT", {
      body: { team: "TABCDE", channel: "C99999" },
    })
    await send(state, "/api/agents/worker/channels", "PUT", {
      body: { team: "TBCDEF", channel: "C22222" },
    })
    const listed = await send(state, "/api/agents/worker/channels", "GET")
    expect(await listed.json()).toEqual({
      channels: [
        { team: "TABCDE", channel: "C12345", createdAt: 1234 },
        { team: "TABCDE", channel: "C99999", createdAt: 5678 },
        { team: "TBCDEF", channel: "C22222", createdAt: 5678 },
      ],
    })
  })

  it("requires explicit move to reassign and keeps the original createdAt", async () => {
    const state = setup()
    await create(state, { id: "owner", name: "Owner" })
    await create(state, { id: "target", name: "Target" })
    vi.spyOn(Date, "now").mockReturnValue(2222)
    await send(state, "/api/agents/owner/channels", "PUT", { body: { team: "TABCDE", channel: "C12345" } })
    const conflict = await send(state, "/api/agents/target/channels", "PUT", {
      body: { team: "TABCDE", channel: "C12345" },
    })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toEqual({
      error: "channel is already bound", code: "CHANNEL_BOUND", owner: "owner",
    })
    const moved = await send(state, "/api/agents/target/channels?move=1", "PUT", {
      body: { team: "TABCDE", channel: "C12345" },
    })
    expect(moved.status).toBe(200)
    expect(await moved.json()).toEqual({
      binding: { team: "TABCDE", channel: "C12345", createdAt: 2222 },
      created: false,
      movedFrom: "owner",
    })
  })

  it("deletes an owned binding and refuses another agent's binding", async () => {
    const state = setup()
    await create(state, { id: "owner", name: "Owner" })
    await create(state, { id: "other", name: "Other" })
    await send(state, "/api/agents/owner/channels", "PUT", { body: { team: "TABCDE", channel: "C12345" } })
    const own = await send(state, "/api/agents/owner/channels/TABCDE/C12345", "DELETE")
    expect(own.status).toBe(200)
    expect(await own.json()).toEqual({ ok: true })
    await send(state, "/api/agents/owner/channels", "PUT", { body: { team: "TABCDE", channel: "C12345" } })
    const other = await send(state, "/api/agents/other/channels/TABCDE/C12345", "DELETE")
    expect(other.status).toBe(409)
    expect(await other.json()).toMatchObject({ code: "CHANNEL_BOUND", owner: "owner" })
    const absent = await send(state, "/api/agents/owner/channels/TABCDE/C99999", "DELETE")
    expect(absent.status).toBe(404)
    expect(await code(absent)).toBe("UNKNOWN_BINDING")
  })

  it("rejects malformed team and channel identifiers and invalid bodies", async () => {
    const state = setup()
    await create(state, { id: "worker", name: "Worker" })
    for (const team of ["tabcde", "T1234", "T12!45"]) {
      const response = await send(state, "/api/agents/worker/channels", "PUT", {
        body: { team, channel: "C12345" },
      })
      expect(response.status).toBe(400)
      expect(await code(response)).toBe("INVALID_TEAM")
    }
    for (const channel of ["c12345", "C1234", "C12!45"]) {
      const response = await send(state, "/api/agents/worker/channels", "PUT", {
        body: { team: "TABCDE", channel },
      })
      expect(response.status).toBe(400)
      expect(await code(response)).toBe("INVALID_CHANNEL")
    }
    expect(await code(await send(state, "/api/agents/worker/channels", "PUT", { body: ["invalid"] })))
      .toBe("INVALID_BODY")
    expect(await code(await send(state, "/api/agents/worker/channels", "PUT", {
      body: { team: "TABCDE", channel: "C12345", extra: true },
    }))).toBe("UNKNOWN_FIELD")
    expect(await code(await send(state, "/api/agents/worker/channels/tabcde/C12345", "DELETE")))
      .toBe("INVALID_TEAM")
    expect(await code(await send(state, "/api/agents/worker/channels/TABCDE/c12345", "DELETE")))
      .toBe("INVALID_CHANNEL")
  })

  it("checks agent existence, tenancy, and operator authorization", async () => {
    const state = setup()
    const missingAgent = await send(state, "/api/agents/missing/channels", "PUT", {
      body: { team: "TABCDE", channel: "C12345" },
    })
    expect(missingAgent.status).toBe(404)
    expect(await code(missingAgent)).toBe("UNKNOWN_AGENT")
    const noTenancy = setup({ tenancy: false })
    const unavailable = await send(noTenancy, "/api/agents/worker/channels", "GET")
    expect(unavailable.status).toBe(503)
    expect(await code(unavailable)).toBe("TENANCY_UNAVAILABLE")
    const unauthenticated = await send(state, "/api/agents/worker/channels", "GET", { authorization: null })
    expect(unauthenticated.status).toBe(401)
    const wrongBearer = await send(state, "/api/agents/worker/channels", "GET", {
      authorization: "Bearer wrong",
    })
    expect(wrongBearer.status).toBe(401)
    const noToken = setup({ token: null })
    const tokenUnavailable = await send(noToken, "/api/agents/worker/channels", "GET")
    expect(tokenUnavailable.status).toBe(503)
  })
})
