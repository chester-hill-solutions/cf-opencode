import { describe, expect, test } from "bun:test"
import type { VaultKeyValueStorage } from "@chester-hill-solutions/vault/core"
import type { ConversationState, ConversationStore } from "../src/state"
import { accountStateKey, agentKeyPrefix, conversationKey, parseConversationKey, type AgentRef, type TenancyDatabase } from "../src/tenancy"
import {
  accountVault,
  agentVaultWorkspace,
  conversationSettings,
  seedAgent,
  settingsNameForConversation,
  settingsVaultWorkspace,
  type SettingsEnv,
  type SettingsHandle,
} from "../src/vault"
import { ConversationSourceCheckpoint, SourceCheckpointReadError } from "../src/conversation/source-checkpoint"
import { sourceCheckpointSHA256, type StoredSourceCheckpoint } from "../src/workspace-source-checkpoint"

/**
 * R1-5 B4 isolation regressions: two agents with distinct settings, vault and
 * seed. Every test attempts A -> B access through the real boundary function
 * and asserts denial, with a positive control so a resolver that simply
 * returned nothing could not pass.
 */

const A: AgentRef = { tenantID: "tenant-a", agentID: "agent-a" }
const B: AgentRef = { tenantID: "tenant-b", agentID: "agent-b" }
const keyA = conversationKey(A, "CA:1")
const keyB = conversationKey(B, "CB:1")
const nameA = "tenant:tenant-a:agent:agent-a"
const nameB = "tenant:tenant-b:agent:agent-b"
const MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

/** A D1 stand-in that returns the binding row for the bound team/channel. */
function tenancyDb(bindings: Record<string, { agent_id: string; tenant_id: string }>): TenancyDatabase {
  return {
    prepare: () => ({
      bind: (...values: unknown[]) => ({
        first: async <T>() => (bindings[`${String(values[0])}:${String(values[1])}`] ?? null) as T | null,
        run: async () => ({}),
        all: async <T>() => ({ results: [] as T[] }),
      }),
    }),
  }
}

interface SettingsRegistry {
  env: SettingsEnv
  stores: Map<string, Map<string, unknown>>
}

/** One Settings DO request against its own storage map. */
function settingsRoute(store: Map<string, unknown>, path: string, body: Record<string, unknown>): Response {
  if (path === "/secrets/put") { store.set(String(body.key), body.value); return Response.json({ ok: true }) }
  if (path === "/secrets/get") return Response.json({ value: store.get(String(body.key)) ?? null })
  if (path === "/put") { for (const [key, value] of Object.entries(body)) store.set(key, value); return Response.json({ ok: true }) }
  if (path === "/get") return Response.json(Object.fromEntries(store))
  return new Response(null, { status: 404 })
}

/** In-memory Settings DOs: one storage map per DO name, like the real binding. */
function settingsRegistry(): SettingsRegistry {
  const stores = new Map<string, Map<string, unknown>>()
  const env: SettingsEnv = {
    SETTINGS: {
      getByName(name) {
        const store = stores.get(name) ?? new Map<string, unknown>()
        stores.set(name, store)
        return {
          async fetch(input, init) {
            const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname
            const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {}
            return settingsRoute(store, path, body)
          },
        }
      },
    },
  }
  return { env, stores }
}

const settingsRequest = (handle: SettingsHandle, path: string, body: unknown) =>
  handle.fetch(`https://settings${path}`, { method: "POST", body: JSON.stringify(body) })

async function putSecret(handle: SettingsHandle, key: string, value: string): Promise<void> {
  expect((await settingsRequest(handle, "/secrets/put", { key, value })).status).toBe(200)
}

async function getSecret(handle: SettingsHandle, key: string): Promise<unknown> {
  const response = await settingsRequest(handle, "/secrets/get", { key })
  expect(response.status).toBe(200)
  return ((await response.json()) as { value: unknown }).value
}

function memoryStorage(): VaultKeyValueStorage {
  const entries = new Map<string, unknown>()
  return {
    async get<T>(key: string) { return entries.get(key) as T | undefined },
    async put(key: string, value: unknown) { entries.set(key, value) },
    async delete(key: string) { return entries.delete(key) },
    async list<T>(options: { prefix: string }) {
      const result = new Map<string, T>()
      for (const [key, value] of entries) if (key.startsWith(options.prefix)) result.set(key, value as T)
      return result
    },
  }
}

describe("settings and vault isolation", () => {
  test("A's conversation reads A's Settings DO, never B's or the global one", async () => {
    const registry = settingsRegistry()
    const env = { ...registry.env, TENANCY: tenancyDb({}), TENANCY_MODE: "strict" }
    const handleA = conversationSettings(env, keyA)
    const handleB = conversationSettings(env, keyB)
    await putSecret(handleB, "github.token", "token-b")
    await putSecret(registry.env.SETTINGS.getByName("global"), "github.token", "token-global")

    expect(await getSecret(handleA, "github.token")).toBeNull()
    // Positive control: the same read through B's handle does return B's value.
    expect(await getSecret(handleB, "github.token")).toBe("token-b")
  })

  test("strict routing refuses to name a DO for an un-namespaced conversation", () => {
    const env = { TENANCY: tenancyDb({}) }
    expect(settingsNameForConversation(env, keyA)).toBe(nameA)
    expect(settingsNameForConversation(env, keyB)).toBe(nameB)
    expect(() => settingsNameForConversation(env, "CA:1")).toThrow(/not bound to an agent/)
    // The explicit backfill window is the only way to reach the global DO.
    expect(settingsNameForConversation({ ...env, TENANCY_MODE: "legacy" }, "CA:1")).toBe("global")
  })

  test("A's vault namespace cannot read B's secret, even on shared storage", async () => {
    const vault = accountVault({ VAULT_MASTER_KEY: MASTER_KEY }, memoryStorage())
    expect(vault).toBeDefined()
    if (!vault) return
    await vault.setSecret(settingsVaultWorkspace(nameB), "github.token", "secret-b")
    await vault.setSecret("default", "github.token", "secret-global")

    expect(await vault.getSecret(settingsVaultWorkspace(nameA), "github.token") ?? undefined).toBeUndefined()
    // Positive control: B's namespace still reads B's secret.
    expect(await vault.getSecret(settingsVaultWorkspace(nameB), "github.token")).toBe("secret-b")
    expect(agentVaultWorkspace(A)).not.toBe(agentVaultWorkspace(B))
  })
})

describe("account seed isolation", () => {
  test("A's seed lookup never reads B's seed or the legacy snapshot", () => {
    const strict = { TENANCY: tenancyDb({}), TENANCY_MODE: "strict" }
    const bucket = new Map<string, string>([
      [accountStateKey(B), "seed-b"],
      ["account/state.tar.gz", "seed-legacy"],
    ])
    const lookup = accountStateKey(seedAgent(strict, keyA))
    expect(lookup).toBe("tenants/tenant-a/agents/agent-a/account/state.tar.gz")
    expect(bucket.get(lookup)).toBeUndefined()
    // Positive control: B's own lookup finds B's seed.
    expect(bucket.get(accountStateKey(seedAgent(strict, keyB)))).toBe("seed-b")
  })

  test("a namespaced conversation seeds as its own agent, not the default agent", () => {
    const strict = { TENANCY: tenancyDb({}) }
    expect(seedAgent(strict, keyA)).toEqual(A)
    expect(seedAgent(strict, keyB)).toEqual(B)
    expect(seedAgent(strict, "onboarding")).toEqual({ tenantID: "default", agentID: "default" })
    expect(seedAgent({}, keyA)).toEqual(A)
  })
})

interface StoredObject { bytes: Uint8Array<ArrayBuffer>; metadata?: Record<string, string> }

function memoryBucket(objects: Map<string, StoredObject>) {
  return {
    async put(key: string, bytes: Uint8Array<ArrayBuffer>, options: { customMetadata: Record<string, string> }) {
      objects.set(key, { bytes, metadata: options.customMetadata })
    },
    async get(key: string) {
      const object = objects.get(key)
      return object ? { body: new Blob([object.bytes]).stream(), customMetadata: object.metadata } : null
    },
    async delete(key: string) { objects.delete(key) },
  }
}

const BINDING = {
  repository: "https://github.com/example/repo",
  baseBranch: "main",
  workingBranch: "feature",
  schemaVersion: 1 as const,
  bindingID: "123e4567-e89b-42d3-a456-426614174000",
  status: "bound" as const,
  baseCommit: "a".repeat(40),
}

function sourceFor(key: string, overrides: Partial<StoredSourceCheckpoint> = {}): StoredSourceCheckpoint {
  return {
    base: BINDING.baseCommit, commit: "b".repeat(40), tree: "c".repeat(40),
    bindingID: BINDING.bindingID, capturedAt: 1, sha256: "d".repeat(64), bytes: 8,
    key, encrypted: false, ...overrides,
  }
}

function checkpoint(prefix: string, state: ConversationState, objects: Map<string, StoredObject>) {
  const store: Pick<ConversationStore, "get" | "patch"> = {
    get: async () => state,
    patch: async () => state,
  }
  return new ConversationSourceCheckpoint({
    store,
    bucket: memoryBucket(objects),
    prefix: () => prefix,
    control: async () => { throw new Error("no runtime in this test") },
    archiveKey: async () => undefined,
    keyId: async () => undefined,
    decrypt: async body => body,
    allowsPlaintext: () => true,
  })
}

describe("checkpoint isolation", () => {
  test("A's restore refuses a source object stored under B's prefix", async () => {
    const objects = new Map<string, StoredObject>()
    const bKey = "workspaces/do-b/source-b.patch"
    objects.set(bKey, { bytes: new TextEncoder().encode("b-source") })
    const state: ConversationState = { seen: [], pending: {}, workspaceRepository: BINDING, sourceCheckpoint: sourceFor(bKey) }

    const restore = checkpoint("workspaces/do-a/", state, objects).restorable()
    await expect(restore).rejects.toBeInstanceOf(SourceCheckpointReadError)
    await expect(checkpoint("workspaces/do-a/", state, objects).restorable()).rejects.toMatchObject({ code: "checkpoint_invalid" })
  })

  test("A restores its own checkpoint (positive control)", async () => {
    const objects = new Map<string, StoredObject>()
    const bytes = new TextEncoder().encode("a-source")
    const aKey = "workspaces/do-a/source-a.patch"
    objects.set(aKey, { bytes, metadata: { encrypted: "0" } })
    const state: ConversationState = {
      seen: [], pending: {},
      workspaceRepository: BINDING,
      sourceCheckpoint: sourceFor(aKey, { sha256: await sourceCheckpointSHA256(bytes), bytes: bytes.byteLength }),
    }

    const restored = await checkpoint("workspaces/do-a/", state, objects).restorable()
    expect(restored?.bytes).toEqual(bytes)
  })
})

describe("conversation state isolation", () => {
  test("a namespaced key parses as exactly one agent", () => {
    expect(parseConversationKey(keyB)).toEqual(B)
    expect(agentKeyPrefix(A)).not.toBe(agentKeyPrefix(B))
    expect(keyB.startsWith(agentKeyPrefix(A))).toBe(false)
  })
})
