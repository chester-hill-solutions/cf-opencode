import { describe, expect, test } from "bun:test"
import { callJson, wasm } from "../src/blood/runtime"
import {
  accountStateKey,
  agentKeyPrefix,
  changedRows,
  conversationKey,
  enumerateAgents,
  parseConversationKey,
  requireTenantRole,
  resolveAgentForChannel,
  resolveChannelAgent,
  selectAgents,
  validAgentRef,
  validTenantID,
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

describe("tenancy host inputs", () => {
  function unexpected(): never {
    throw new Error("read an unrelated property")
  }

  class HostRecord {
    extra = 1n
    self = this
    toJSON = unexpected
    get unrelated() { return unexpected() }
  }

  test("matches the Blood changed_rows ABI for JSON row counts and malformed inputs", () => {
    for (const result of [
      null, false, 5, "x", [], {}, { meta: null }, { meta: {} },
      ...[0, 3, -2, 1.5, "3", true, null, [], {}].map(changes => ({ meta: { changes } })),
    ]) {
      expect(changedRows(result)).toBe(callJson<{ changes: number }>(result, wasm.changed_rows).changes)
    }
  })

  test("reads meta once and re-reads changes only after a numeric type check", () => {
    for (const first of [1, 1n]) {
      let metaReads = 0
      let changesReads = 0
      const result = {
        get meta() {
          metaReads++
          return { get changes() { return ++changesReads === 1 ? first : 2 } }
        },
      }
      expect(changedRows(result)).toBe(first === 1 ? 2 : 0)
      expect(metaReads).toBe(1)
      expect(changesReads).toBe(first === 1 ? 2 : 1)
    }
  })

  test("reads only meta.changes and preserves JavaScript numbers", () => {
    for (const result of [undefined, 1n, Symbol(), { meta: 1n }]) {
      expect(changedRows(result)).toBe(0)
    }
    for (const changes of [0, -0, -1, 2.125, Number.MIN_VALUE, Number.MAX_VALUE, Infinity, -Infinity, NaN]) {
      const meta = new class extends HostRecord {
        get changes() { return changes }
      }()
      const result = new class extends HostRecord {
        get meta() { return meta }
      }()
      expect(changedRows(result)).toBe(changes)
    }
    for (const changes of [1n, "1", new HostRecord(), null, undefined]) {
      expect(changedRows({ meta: { changes } })).toBe(0)
    }
  })

  test("uses inherited IDs without serializing the agent", () => {
    const agent = new class extends HostRecord {
      get tenantID() { return AGENT.tenantID }
      get agentID() { return AGENT.agentID }
    }()
    expect(validAgentRef(agent)).toBe(true)
    expect(agentKeyPrefix(agent)).toBe("tenant:tenant-1:agent:agent-1:")
    expect(conversationKey(agent, "C1")).toBe("tenant:tenant-1:agent:agent-1:C1")
    expect(accountStateKey(agent)).toBe("tenants/tenant-1/agents/agent-1/account/state.tar.gz")
    expect(selectAgents([agent, AGENT])).toEqual({ agents: [AGENT], rejected: 0 })
  })

  test("rejects invalid tenant IDs before reading agentID or calling serialization hooks", () => {
    const invalid = { tenantID: "bad/", get agentID() { return unexpected() }, toJSON: () => AGENT }
    expect(validAgentRef(invalid)).toBe(false)
    expect(() => conversationKey(invalid, "C1")).toThrow(/invalid tenant/)
    expect(selectAgents([invalid])).toEqual({ agents: [], rejected: 1 })
    // @ts-expect-error Runtime callers may pass a non-string with a serialization hook.
    expect(validTenantID({ toJSON: unexpected })).toBe(false)
  })

  test("formats raw prefixes and retains lone UTF-16 surrogates in keys", () => {
    expect(agentKeyPrefix({ tenantID: "bad/", agentID: "\ud800" })).toBe("tenant:bad/:agent:\ud800:")
    expect(conversationKey(AGENT, "\udfff")).toBe("tenant:tenant-1:agent:agent-1:\udfff")
  })

  test("projects only the D1 fields used for channel and role decisions", async () => {
    const row = new class extends HostRecord {
      get agent_id() { return AGENT.agentID }
      get tenant_id() { return AGENT.tenantID }
      get owner_user_id() { return "user" }
    }()
    const env = { TENANCY: fakeDatabase(row).db }
    expect(await resolveChannelAgent(env, "T", "C")).toEqual({ state: "resolved", agent: AGENT })
    expect(await requireTenantRole(env, { kind: "session", userID: "user" }, AGENT.tenantID)).toBeUndefined()
    const missing = { agent_id: null, get tenant_id() { return unexpected() } }
    expect((await resolveChannelAgent({ TENANCY: fakeDatabase(missing).db }, "T", "C")).state).toBe("invalid")
    const operator = { TENANCY: fakeDatabase({ get owner_user_id() { return unexpected() } }).db }
    expect(await requireTenantRole(operator, { kind: "operator" }, AGENT.tenantID)).toBeUndefined()
  })
})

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

  test("derives an agent-scoped account seed and rejects an invalid ref", () => {
    expect(accountStateKey(AGENT)).toBe("tenants/tenant-1/agents/agent-1/account/state.tar.gz")
    expect(() => accountStateKey({ tenantID: "", agentID: "a" })).toThrow()
  })
})

describe("explicit channel resolution", () => {
  test("missing D1 fails closed instead of selecting legacy routing", async () => {
    expect(await resolveChannelAgent({}, "T1", "C1")).toMatchObject({ state: "unavailable" })
    await expect(resolveAgentForChannel({}, "T1", "C1")).rejects.toThrow(/TENANCY/)
    await expect(enumerateAgents({})).rejects.toThrow(/TENANCY/)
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
    await expect(resolveAgentForChannel({}, "T1", "C1")).rejects.toThrow(/TENANCY/)
    const unbound = fakeDatabase(null)
    expect(await resolveAgentForChannel({ TENANCY: unbound.db }, "T1", "C1")).toBeUndefined()
    const unavailable = fakeDatabase(null, new Error("d1 unavailable"))
    await expect(resolveAgentForChannel({ TENANCY: unavailable.db }, "T1", "C1")).rejects.toThrow(/d1 unavailable/)
  })
})


