import { describe, expect, test } from "bun:test"
import {
  accountStateKey,
  agentKeyPrefix,
  conversationKey,
  enumerateAgents,
  parseConversationKey,
  resolveAgentForChannel,
  resolveChannelAgent,
  tenancyMode,
  validAgentRef,
  type TenancyDatabase,
} from "../src/tenancy"

const AGENT = { tenantID: "tenant-1", agentID: "agent-1" }

function fakeDatabase(row: unknown, failure?: Error) {
  const calls: Array<{ query: string; values: unknown[] }> = []
  const db: TenancyDatabase = {
    prepare(query) {
      return {
        bind(...values) {
          calls.push({ query, values })
          return {
            first: async <T>() => {
              if (failure) throw failure
              return row as T | null
            },
            run: async () => ({}),
            all: async <T>() => ({ results: [] as T[] }),
          }
        },
      }
    },
  }
  return { db, calls }
}

describe("conversation namespacing", () => {
  test("puts an agent prefix in front of the legacy key", () => {
    expect(agentKeyPrefix(AGENT)).toBe("tenant:tenant-1:agent:agent-1:")
    expect(conversationKey(AGENT, "C1:123.456")).toBe(
      "tenant:tenant-1:agent:agent-1:C1:123.456",
    )
  })

  test("round-trips a namespaced key and leaves legacy keys alone", () => {
    const key = conversationKey(AGENT, "C1:dm")
    expect(parseConversationKey(key)).toEqual(AGENT)
    expect(parseConversationKey("C1:dm")).toBeUndefined()
    expect(parseConversationKey(undefined)).toBeUndefined()
  })

  test("rejects malformed or unsafe ids", () => {
    expect(() =>
      conversationKey({ tenantID: "tenant/../x", agentID: "a" }, "C1:dm"),
    ).toThrow(/invalid/)
    expect(parseConversationKey("tenant:a:agent:b:C1")).toEqual({
      tenantID: "a",
      agentID: "b",
    })
    expect(parseConversationKey("tenant::agent:b:C1")).toBeUndefined()
    expect(parseConversationKey("tenant:a:agent::C1")).toBeUndefined()
    expect(validAgentRef({ tenantID: "", agentID: "a" })).toBe(false)
  })

  test("keeps namespaced account seeds separate from the legacy one", () => {
    expect(accountStateKey(AGENT)).toBe(
      "tenants/tenant-1/agents/agent-1/account/state.tar.gz",
    )
    expect(accountStateKey(undefined)).toBe("account/state.tar.gz")
  })
})

describe("explicit channel resolution", () => {
  test("reports legacy only when D1 is not bound", async () => {
    expect(await resolveChannelAgent({}, "T1", "C1")).toEqual({ state: "legacy" })
  })

  test("losing D1 in strict mode never selects legacy routing or an empty alert registry", async () => {
    const strict = { TENANCY_MODE: "strict" }
    expect(tenancyMode(strict)).toBe("strict")
    expect(await resolveChannelAgent(strict, "T1", "C1")).toMatchObject({ state: "unavailable" })
    await expect(resolveAgentForChannel(strict, "T1", "C1")).rejects.toThrow(/TENANCY/)
    await expect(enumerateAgents(strict)).rejects.toThrow(/TENANCY/)
    expect(await resolveChannelAgent({ TENANCY_MODE: "legacy" }, "T1", "C1")).toEqual({ state: "legacy" })
  })

  test("resolves a bound channel and binds the Slack team and channel", async () => {
    const { db, calls } = fakeDatabase({ agent_id: "agent-1", tenant_id: "tenant-1" })
    expect(await resolveChannelAgent({ TENANCY: db }, "T1", "C1")).toEqual({ state: "resolved", agent: AGENT })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.query).toContain("channel_bindings")
    expect(calls[0]!.values).toEqual(["T1", "C1"])
  })

  test("reports an unbound channel instead of falling back", async () => {
    const { db } = fakeDatabase(null)
    expect(await resolveChannelAgent({ TENANCY: db }, "T1", "C1")).toEqual({ state: "unbound" })
    expect(await resolveChannelAgent({ TENANCY: db }, undefined, "C1")).toEqual({ state: "unbound" })
    expect(await resolveChannelAgent({ TENANCY: db }, "T1", undefined)).toEqual({ state: "unbound" })
  })

  test("rejects unsafe or dangling rows as invalid", async () => {
    const unsafe = fakeDatabase({ agent_id: "agent-1", tenant_id: "../evil" })
    expect(await resolveChannelAgent({ TENANCY: unsafe.db }, "T1", "C1")).toEqual({
      state: "invalid", reason: "unsafe tenant or agent id",
    })
    const dangling = fakeDatabase({ agent_id: "agent-1", tenant_id: null })
    expect(await resolveChannelAgent({ TENANCY: dangling.db }, "T1", "C1")).toEqual({
      state: "invalid", reason: "binding references a missing agent or tenant",
    })
  })

  test("reports a D1 throw as unavailable and keeps the cause", async () => {
    const failure = new Error("d1 offline")
    const { db } = fakeDatabase(null, failure)
    const resolution = await resolveChannelAgent({ TENANCY: db }, "T1", "C1")
    expect(resolution).toMatchObject({ state: "unavailable" })
    if (resolution.state === "unavailable") expect(resolution.cause).toBe(failure)
  })

  test("the compatibility projection keeps the old contract", async () => {
    const bound = fakeDatabase({ agent_id: "agent-1", tenant_id: "tenant-1" })
    expect(await resolveAgentForChannel({ TENANCY: bound.db }, "T1", "C1")).toEqual(AGENT)
    expect(await resolveAgentForChannel({}, "T1", "C1")).toBeUndefined()
    const unbound = fakeDatabase(null)
    expect(await resolveAgentForChannel({ TENANCY: unbound.db }, "T1", "C1")).toBeUndefined()
    const unavailable = fakeDatabase(null, new Error("d1 unavailable"))
    await expect(resolveAgentForChannel({ TENANCY: unavailable.db }, "T1", "C1")).rejects.toThrow(/d1 unavailable/)
  })
})

describe("tenancy mode", () => {
  const db = fakeDatabase(null).db

  test("is strict whenever D1 is bound, unless explicitly staged", () => {
    expect(tenancyMode({})).toBe("legacy")
    expect(tenancyMode({ TENANCY: db })).toBe("strict")
    expect(tenancyMode({ TENANCY: db, TENANCY_MODE: "strict" })).toBe("strict")
    expect(tenancyMode({ TENANCY: db, TENANCY_MODE: "nonsense" })).toBe("strict")
  })

  test("only the explicit backfill setting keeps unbound channels on legacy keys", () => {
    expect(tenancyMode({ TENANCY: db, TENANCY_MODE: "legacy" })).toBe("legacy")
  })
})
