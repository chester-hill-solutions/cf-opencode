import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import type { Env } from "../src/env"
import type { SlackInteractionPayload } from "../src/adapters/slack"
import { handleSlackInteraction } from "../src/slack-interactivity"
import {
  agentSettingsName,
  agentVaultWorkspace,
  settingsAgent,
  settingsNameForConversation,
  settingsVaultWorkspace,
} from "../src/vault"
import { conversationKey, type TenancyDatabase } from "../src/tenancy"
import { channelOwnsConversation } from "../src/workspace-access-ingress"

const agent = (tenantID: string, agentID: string) => ({ tenantID, agentID })
const A = agent("tenant-a", "agent-a")
const B = agent("tenant-b", "agent-b")

const settings = (name: string) => env.SETTINGS.getByName(name)

async function putSecret(name: string, key: string, value: string): Promise<void> {
  const response = await settings(name).fetch("https://settings/secrets/put", {
    method: "POST", body: JSON.stringify({ key, value }),
  })
  expect(response.status).toBe(200)
}

async function getSecret(name: string, key: string): Promise<string | undefined> {
  const response = await settings(name).fetch("https://settings/secrets/get", {
    method: "POST", body: JSON.stringify({ key }),
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { value?: string | null }).value ?? undefined
}

async function storageKeys(name: string): Promise<string[]> {
  return runInDurableObject(settings(name), async (_instance, state) => [...(await state.storage.list()).keys()])
}

beforeEach(async () => {
  for (const name of [agentSettingsName(A), agentSettingsName(B)]) {
    await runInDurableObject(settings(name), async (_instance, state) => state.storage.deleteAll())
  }
})

describe("agent settings scope", () => {
  it("names one Settings DO per agent and scopes un-namespaced keys by mode", () => {
    const strict = { TENANCY: env.TENANCY }
    expect(agentSettingsName(A)).toBe("tenant:tenant-a:agent:agent-a")
    expect(agentVaultWorkspace(A)).toBe("tenant-a:agent-a")
    expect(settingsAgent("tenant:tenant-a:agent:agent-a")).toEqual(A)
    expect(settingsAgent("global")).toBeUndefined()
    expect(settingsAgent("tenant:tenant-a:agent:agent-a:trailing")).toBeUndefined()
    expect(settingsNameForConversation(strict, conversationKey(A, "C1:1"))).toBe("tenant:tenant-a:agent:agent-a")
    expect(settingsNameForConversation(strict, "onboarding")).toBe("global")
    expect(settingsNameForConversation({ TENANCY: env.TENANCY, TENANCY_MODE: "legacy" }, "C1:1")).toBe("global")
    expect(settingsNameForConversation({}, "C1:1")).toBe("global")
  })

  it("refuses a legacy conversation key in strict mode", () => {
    expect(() => settingsNameForConversation({ TENANCY: env.TENANCY }, "C1:dm")).toThrow(/not bound to an agent/)
  })

  it("derives the vault workspace from the DO name, not WORKSPACE_ID", () => {
    expect(settingsVaultWorkspace("tenant:tenant-a:agent:agent-a")).toBe("tenant-a:agent-a")
    // validTenantID() accepts upper case; the vault scope must not collapse to default.
    expect(settingsVaultWorkspace("tenant:Tenant-A:agent:Agent-A")).toBe("Tenant-A:Agent-A")
    expect(settingsVaultWorkspace("global")).toBe("default")
    expect(settingsVaultWorkspace("workspace-connection:abc")).toBe("default")
    expect(settingsVaultWorkspace(undefined)).toBe("default")
  })

  it("keeps settings records isolated between agents", async () => {
    const saved = await settings(agentSettingsName(A)).fetch("https://settings/put", {
      method: "POST", body: JSON.stringify({ dailyBudgetUSD: 7 }),
    })
    expect(saved.status).toBe(200)
    const read = async (name: string) =>
      (await (await settings(name).fetch("https://settings/get")).json()) as { dailyBudgetUSD: number }
    expect((await read(agentSettingsName(A))).dailyBudgetUSD).toBe(7)
    expect((await read(agentSettingsName(B))).dailyBudgetUSD).toBe(0)
  })

  it("routes a namespaced conversation's settings read to its agent DO", async () => {
    await settings(agentSettingsName(A)).fetch("https://settings/put", {
      method: "POST", body: JSON.stringify({ dailyBudgetUSD: 3 }),
    })
    const stub = env.CONVERSATION.getByName(conversationKey(A, "C7:1"))
    const read = await runInDurableObject(stub, async (instance) =>
      (instance as unknown as { settings(): Promise<{ dailyBudgetUSD: number }> }).settings())
    // The global DO keeps the default, so a fallback would read 0.
    expect(read.dailyBudgetUSD).toBe(3)
  })

  it("keeps vault records isolated between agents", async () => {
    await putSecret(agentSettingsName(A), "github.token", "synthetic-agent-a-token")
    expect(await getSecret(agentSettingsName(A), "github.token")).toBe("synthetic-agent-a-token")
    expect(await getSecret(agentSettingsName(B), "github.token")).toBeUndefined()
  })

  it("namespaces the vault record by <tenant>:<agent>", async () => {
    await putSecret(agentSettingsName(A), "github.login", "synthetic-login")
    expect(await storageKeys(agentSettingsName(A))).toContain(
      JSON.stringify(["vault:", "tenant-a:agent-a", "github.login"]),
    )
  })
})

const legacyKey = "C1:dm"

function permissionPayload(key: string): SlackInteractionPayload {
  return {
    type: "block_actions",
    user: { id: "U1" },
    channel: { id: "C1" },
    team: { id: "T1" },
    actions: [{ action_id: "oc_perm_always", value: JSON.stringify({ key, requestID: "req_1" }) }],
  }
}

async function interact(options: {
  key: string
  tenancy?: Env["TENANCY"]
  mode?: string
}): Promise<{ dispatched: string[]; feedback: string[] }> {
  const dispatched: string[] = []
  const feedback: string[] = []
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).endsWith("/chat.postEphemeral")) {
      feedback.push((JSON.parse(String(init?.body)) as { text: string }).text)
    }
    return Response.json({ ok: true, members: ["U1"] })
  })
  await handleSlackInteraction(permissionPayload(options.key), {
    env: {
      SLACK_BOT_TOKEN: "xoxb-test",
      ...(options.tenancy ? { TENANCY: options.tenancy } : {}),
      ...(options.mode ? { TENANCY_MODE: options.mode } : {}),
    } as unknown as Pick<Env, "SLACK_BOT_TOKEN" | "TENANCY" | "TENANCY_MODE">,
    dispatch: async (key: string) => {
      dispatched.push(key)
      return Response.json({ ok: true })
    },
  })
  return { dispatched, feedback }
}

afterEach(() => vi.unstubAllGlobals())

/** A binding row for one agent, or a malformed/invalid one. */
function tenancyRow(row: { agent_id: string | null; tenant_id: string | null } | null): TenancyDatabase {
  return {
    prepare: () => ({
      bind: () => ({
        first: async <T>() => row as T | null,
        run: async () => ({}),
        all: async () => ({ results: [] }),
      }),
    }),
  }
}

const unavailableTenancy: TenancyDatabase = {
  prepare: () => { throw new Error("tenancy database unavailable") },
}

describe("channel ownership boundary", () => {
  it("denies a legacy key when its channel is unbound in strict mode", async () => {
    const { dispatched, feedback } = await interact({ key: legacyKey, tenancy: env.TENANCY })
    expect(dispatched).toEqual([])
    expect(feedback).toContainEqual(expect.stringContaining("another agent"))
    // The same decision guards the workspace-access ingress and API callers.
    expect(await channelOwnsConversation({ TENANCY: env.TENANCY }, "T1", "C1", legacyKey)).toBe(false)
  })

  it("keeps the legacy projection only in explicit legacy mode", async () => {
    const { dispatched } = await interact({ key: legacyKey, tenancy: env.TENANCY, mode: "legacy" })
    expect(dispatched).toEqual([legacyKey])
  })

  it("denies a namespaced key when its channel is unbound", async () => {
    const { dispatched } = await interact({ key: conversationKey(A, "C1:dm"), tenancy: env.TENANCY, mode: "legacy" })
    expect(dispatched).toEqual([])
  })
})

describe("channel ownership resolution states", () => {
  const keyA = conversationKey(A, "C1:dm")

  it("allows a namespaced key only when the channel resolves to its agent", async () => {
    expect(await channelOwnsConversation(
      { TENANCY: tenancyRow({ agent_id: A.agentID, tenant_id: A.tenantID }) }, "T1", "C1", keyA,
    )).toBe(true)
    expect(await channelOwnsConversation(
      { TENANCY: tenancyRow({ agent_id: B.agentID, tenant_id: B.tenantID }) }, "T1", "C1", keyA,
    )).toBe(false)
    expect(await channelOwnsConversation(
      { TENANCY: tenancyRow({ agent_id: A.agentID, tenant_id: A.tenantID }) }, "T1", "C1", legacyKey,
    )).toBe(false)
  })

  it("denies an invalid or unavailable binding instead of treating it as unbound", async () => {
    expect(await channelOwnsConversation(
      { TENANCY: tenancyRow({ agent_id: A.agentID, tenant_id: null }) }, "T1", "C1", keyA,
    )).toBe(false)
    expect(await channelOwnsConversation(
      { TENANCY: unavailableTenancy }, "T1", "C1", legacyKey,
    )).toBe(false)
  })
})
