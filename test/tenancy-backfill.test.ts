import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import {
  backfillAccountSeed,
  backfillVaultSecrets,
  entriesDigest,
  exportSettingsStorage,
  importSettingsEntries,
  isVaultKey,
  runTenancyBackfill,
  SEED_SOURCE_KEY,
  SEED_TARGET_KEY,
  type BackfillEntry,
  type BackfillStorage,
  type BackfillTransaction,
  type SettingsNamespace,
  type SettingsStub,
} from "../scripts/tenancy-backfill"

/**
 * R1-5 B3: the one-time backfill runs against real (miniflare) Durable Object
 * storage and the real R2 bucket - never a production binding.
 */

const GLOBAL = "global"
const DEFAULT_AGENT = "tenant:default:agent:default"
const settings = (name: string) => env.SETTINGS.getByName(name)

async function clear(name: string): Promise<void> {
  await runInDurableObject(settings(name), async (_instance, state) => state.storage.deleteAll())
}

async function seed(name: string, entries: Record<string, unknown>): Promise<void> {
  await runInDurableObject(settings(name), async (_instance, state) => {
    for (const [key, value] of Object.entries(entries)) await state.storage.put(key, value)
  })
}

/** Sorted [key, value] pairs, read one page at a time like the backfill does. */
async function snapshot(name: string): Promise<Array<[string, unknown]>> {
  return runInDurableObject(settings(name), async (_instance, state) => {
    const all = new Map<string, unknown>()
    let cursor: string | undefined
    for (;;) {
      const page = await state.storage.list({ limit: 100, ...(cursor === undefined ? {} : { startAfter: cursor }) })
      for (const [key, value] of page) all.set(key, value)
      if (page.size < 100) {
        return [...all].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      }
      cursor = [...page.keys()].at(-1)
    }
  })
}

function exportGlobal() {
  return runInDurableObject(settings(GLOBAL), (_instance, state) => exportSettingsStorage(state.storage, GLOBAL))
}

function importIntoDefault(payload: { entries: BackfillEntry[]; digest: string }, apply: boolean) {
  return runInDurableObject(settings(DEFAULT_AGENT), (_instance, state) =>
    importSettingsEntries(state.storage, payload, { apply }))
}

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

beforeEach(async () => {
  await clear(GLOBAL)
  await clear(DEFAULT_AGENT)
  await env.CHECKPOINTS.delete(SEED_SOURCE_KEY)
  await env.CHECKPOINTS.delete(SEED_TARGET_KEY)
})

describe("settings storage backfill", () => {
  it("keeps vault records out of the raw copy and lists them for the vault step", async () => {
    await seed(GLOBAL, { settings: { model: "opencode/x", version: 3 } })
    await putSecret(GLOBAL, "github.token", "synthetic-legacy-token")
    const exported = await exportGlobal()
    expect(exported.entries.map(([key]) => key)).toEqual(["settings"])
    expect(exported.vaultKeys).toHaveLength(1)
    expect(isVaultKey(exported.vaultKeys[0] ?? "")).toBe(true)
  })

  it("dry-run reports the copy plan and writes nothing", async () => {
    await seed(GLOBAL, { settings: { version: 3 }, "usage:2026-12-09:C1": { costUSD: 1 } })
    const before = await snapshot(DEFAULT_AGENT)
    const report = await importIntoDefault(await exportGlobal(), false)
    expect(report.copies).toEqual(["settings", "usage:2026-12-09:C1"])
    expect(report.verified).toBe(false)
    expect(await snapshot(DEFAULT_AGENT)).toEqual(before)
  })

  it("apply copies every entry and a second run is a no-op", async () => {
    await seed(GLOBAL, { settings: { version: 3 }, "usage:2026-12-09:C1": { costUSD: 1 } })
    const exported = await exportGlobal()
    const first = await importIntoDefault(exported, true)
    expect(first.verified).toBe(true)
    expect(first.copies).toEqual(["settings", "usage:2026-12-09:C1"])
    const copied = await snapshot(DEFAULT_AGENT)
    expect(copied).toEqual(await snapshot(GLOBAL))

    const second = await importIntoDefault(exported, true)
    expect(second.copies).toEqual([])
    expect(second.verified).toBe(true)
    expect(second.identical.sort()).toEqual(["settings", "usage:2026-12-09:C1"])
    expect(await snapshot(DEFAULT_AGENT)).toEqual(copied)
  })

  it("refuses a differing target without a partial write", async () => {
    await seed(GLOBAL, { alpha: 1, beta: 2 })
    await seed(DEFAULT_AGENT, { beta: 99 })
    const report = await importIntoDefault(await exportGlobal(), true)
    expect(report.conflicts).toEqual(["beta"])
    expect(report.copies).toEqual(["alpha"])
    expect(report.verified).toBe(false)
    expect(await snapshot(DEFAULT_AGENT)).toEqual([["beta", 99]])
  })

  it("refuses a target that holds entries the source does not", async () => {
    await seed(GLOBAL, { alpha: 1 })
    await seed(DEFAULT_AGENT, { extra: true })
    const report = await importIntoDefault(await exportGlobal(), true)
    expect(report.targetOnly).toEqual(["extra"])
    expect(await snapshot(DEFAULT_AGENT)).toEqual([["extra", true]])
  })

  it("rejects a digest that does not match the entries", async () => {
    await seed(GLOBAL, { alpha: 1 })
    const exported = await exportGlobal()
    await expect(importIntoDefault({ entries: exported.entries, digest: "0".repeat(64) }, false))
      .rejects.toThrow(/digest/)
  })

  it("rejects vault records at the raw storage boundary", async () => {
    const entries: BackfillEntry[] = [
      [JSON.stringify(["vault:", "default", "github.token"]), JSON.stringify({ key: "github.token" })],
    ]
    await expect(importIntoDefault({ entries, digest: await entriesDigest(entries) }, false))
      .rejects.toThrow(/vault/)
  })

  it("rolls the transaction back when the target does not read back the write", async () => {
    await seed(GLOBAL, { alpha: 1, beta: "two" })
    const exported = await exportGlobal()
    const outcome = await runInDurableObject(settings(DEFAULT_AGENT), async (_instance, state) => {
      const storage = state.storage
      const lying: BackfillStorage = {
        list: <T,>(options?: { prefix?: string; limit?: number; startAfter?: string }) => storage.list<T>(options),
        get: <T,>(key: string) => storage.get<T>(key),
        transaction: <T,>(closure: (transaction: BackfillTransaction) => Promise<T>) =>
          storage.transaction((transaction) => closure({
            list: <U,>(options?: { prefix?: string; limit?: number; startAfter?: string }) => transaction.list<U>(options),
            get: <U,>(key: string) => transaction.get<U>(key),
            put: async (key: string) => { await transaction.put(key, "corrupted") },
          })),
      }
      try {
        await importSettingsEntries(lying, exported, { apply: true })
        return "no error"
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })
    expect(outcome).toMatch(/read-back mismatch/)
    expect(await snapshot(DEFAULT_AGENT)).toEqual([])
  })
})

describe("vault backfill", () => {
  it("re-encrypts legacy secrets into the default agent vault and is idempotent", async () => {
    await putSecret(GLOBAL, "github.token", "synthetic-legacy-token")
    const plan = await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT))
    expect(plan.copies).toEqual(["github.token"])
    expect(await getSecret(DEFAULT_AGENT, "github.token")).toBeUndefined()

    const applied = await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT), { apply: true })
    expect(applied.verified).toBe(true)
    expect(await getSecret(DEFAULT_AGENT, "github.token")).toBe("synthetic-legacy-token")

    const again = await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT), { apply: true })
    expect(again.copies).toEqual([])
    expect(again.identical).toEqual(["github.token"])
  })

  it("refuses a target secret with a different value", async () => {
    await putSecret(GLOBAL, "github.token", "source-value")
    await putSecret(DEFAULT_AGENT, "github.token", "target-value")
    const report = await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT), { apply: true })
    expect(report.conflicts).toEqual(["github.token"])
    expect(report.verified).toBe(false)
    expect(await getSecret(DEFAULT_AGENT, "github.token")).toBe("target-value")
  })
})

describe("account seed backfill", () => {
  it("copies the seed with its encryption metadata and is idempotent", async () => {
    const bytes = new TextEncoder().encode("legacy-account-state")
    await env.CHECKPOINTS.put(SEED_SOURCE_KEY, bytes, {
      httpMetadata: { contentType: "application/gzip" },
      customMetadata: { encrypted: "1", keyId: "0123456789abcdef" },
    })
    const plan = await backfillAccountSeed(env.CHECKPOINTS)
    expect(plan.target).toBe("missing")
    expect(plan.copied).toBe(false)
    expect(await env.CHECKPOINTS.head(SEED_TARGET_KEY)).toBeNull()

    const applied = await backfillAccountSeed(env.CHECKPOINTS, { apply: true })
    expect(applied.verified).toBe(true)
    const target = await env.CHECKPOINTS.get(SEED_TARGET_KEY)
    if (!target) throw new Error("target seed missing after apply")
    expect(new Uint8Array(await target.arrayBuffer())).toEqual(bytes)
    expect(target.customMetadata).toEqual({ encrypted: "1", keyId: "0123456789abcdef" })
    expect(target.httpMetadata?.contentType).toBe("application/gzip")

    const again = await backfillAccountSeed(env.CHECKPOINTS, { apply: true })
    expect(again.target).toBe("identical")
    expect(again.copied).toBe(false)
  })

  it("refuses different target bytes", async () => {
    await env.CHECKPOINTS.put(SEED_SOURCE_KEY, "source-seed")
    await env.CHECKPOINTS.put(SEED_TARGET_KEY, "target-seed")
    const report = await backfillAccountSeed(env.CHECKPOINTS, { apply: true })
    expect(report.conflicts).toEqual([`content-mismatch:${SEED_TARGET_KEY}`])
    const target = await env.CHECKPOINTS.get(SEED_TARGET_KEY)
    if (!target) throw new Error("target seed missing")
    expect(new TextDecoder().decode(await target.arrayBuffer())).toBe("target-seed")
  })

  it("refuses a target seed that has no legacy source", async () => {
    await env.CHECKPOINTS.put(SEED_TARGET_KEY, "target-seed")
    const report = await backfillAccountSeed(env.CHECKPOINTS)
    expect(report.source).toBe("missing")
    expect(report.conflicts).toEqual([`target-only:${SEED_TARGET_KEY}`])
  })

  it("is a no-op when neither side has a seed", async () => {
    const report = await backfillAccountSeed(env.CHECKPOINTS)
    expect(report.source).toBe("missing")
    expect(report.target).toBe("missing")
    expect(report.conflicts).toEqual([])
  })
})

/** In-memory Settings scope: the same list/get/transaction contract as DO storage. */
function memoryScope(initial: Record<string, unknown> = {}): { storage: BackfillStorage; data: Map<string, unknown> } {
  const data = new Map(Object.entries(initial))
  const storage: BackfillStorage = {
    list: async <T,>(options?: { limit?: number; startAfter?: string }) => {
      const keys = [...data.keys()].sort()
        .filter((key) => options?.startAfter === undefined || key > options.startAfter)
        .slice(0, options?.limit ?? 1000)
      return new Map(keys.map((key) => [key, data.get(key) as T]))
    },
    get: async <T,>(key: string) => data.get(key) as T | undefined,
    transaction: async <T,>(closure: (transaction: BackfillTransaction) => Promise<T>) => {
      const snapshot = new Map(data)
      try {
        return await closure({
          list: storage.list,
          get: storage.get,
          put: async (key, value) => { data.set(key, value) },
        })
      } catch (error) {
        data.clear()
        for (const [key, value] of snapshot) data.set(key, value)
        throw error
      }
    },
  }
  return { storage, data }
}

/** The two Settings scopes with no vault secrets, so only storage and seed are exercised. */
function memorySettings(scopes: Record<string, ReturnType<typeof memoryScope>>): SettingsNamespace {
  return {
    getByName(name: string): SettingsStub {
      const scope = scopes[name]
      if (!scope) throw new Error(`unexpected Settings scope ${name}`)
      return {
        async fetch(input, init) {
          const path = new URL(input).pathname
          if (path === "/secrets") return Response.json({ keys: [] })
          if (path === "/tenancy/export") return Response.json(await exportSettingsStorage(scope.storage, name))
          if (path === "/tenancy/import") {
            const body = await new Request("https://settings/tenancy/import", init).json() as
              { entries: BackfillEntry[]; digest: string; apply?: boolean }
            try {
              return Response.json(await importSettingsEntries(scope.storage, body, { apply: body.apply }))
            } catch (error) {
              return Response.json({ error: String(error) }, { status: 409 })
            }
          }
          throw new Error(`unexpected Settings route ${path}`)
        },
      }
    },
  }
}

describe("whole backfill", () => {
  it("refuses every surface when the seed differs, leaving settings untouched", async () => {
    const source = memoryScope({ settings: { version: 2 } })
    const target = memoryScope()
    const settings = memorySettings({ global: source, [DEFAULT_AGENT]: target })
    await env.CHECKPOINTS.put(SEED_SOURCE_KEY, "source-seed")
    await env.CHECKPOINTS.put(SEED_TARGET_KEY, "target-seed")

    const report = await runTenancyBackfill({ settings, checkpoints: env.CHECKPOINTS }, { apply: true })
    expect(report.refused).toBe(true)
    expect(report.seed.conflicts).toHaveLength(1)
    expect([...target.data.keys()]).toEqual([])
  })

  it("applies settings and seed together when the plan is clean", async () => {
    const source = memoryScope({ settings: { version: 2 } })
    const target = memoryScope()
    const settings = memorySettings({ global: source, [DEFAULT_AGENT]: target })
    await env.CHECKPOINTS.put(SEED_SOURCE_KEY, "source-seed")

    const report = await runTenancyBackfill({ settings, checkpoints: env.CHECKPOINTS }, { apply: true })
    expect(report.refused).toBe(false)
    expect(report.settings.verified).toBe(true)
    expect(report.seed.verified).toBe(true)
    expect(target.data.get("settings")).toEqual({ version: 2 })
  })
})

describe("cutover rehearsal", () => {
  it("prints the dry-run, apply and verify transcript for the local scope", async () => {
    await seed(GLOBAL, { settings: { model: "opencode/x", version: 4 }, "usage:2026-12-09:C1": { costUSD: 1.5 } })
    await putSecret(GLOBAL, "github.token", "synthetic-legacy-token")
    await env.CHECKPOINTS.put(SEED_SOURCE_KEY, "legacy-account-state", { customMetadata: { encrypted: "1" } })

    const exported = await exportGlobal()
    const dryRun = {
      settings: await importIntoDefault(exported, false),
      vault: await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT)),
      seed: await backfillAccountSeed(env.CHECKPOINTS),
    }
    const apply = {
      settings: await importIntoDefault(exported, true),
      vault: await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT), { apply: true }),
      seed: await backfillAccountSeed(env.CHECKPOINTS, { apply: true }),
    }
    const verify = {
      settings: await importIntoDefault(exported, false),
      vault: await backfillVaultSecrets(settings(GLOBAL), settings(DEFAULT_AGENT)),
      seed: await backfillAccountSeed(env.CHECKPOINTS),
    }
    console.log(JSON.stringify({ dryRun, apply, verify }, null, 2))

    expect(dryRun.settings.copies).toEqual(["settings", "usage:2026-12-09:C1"])
    expect(apply.settings.verified).toBe(true)
    expect(apply.vault.verified).toBe(true)
    expect(apply.seed.verified).toBe(true)
    expect(verify.settings.copies).toEqual([])
    expect(verify.vault.copies).toEqual([])
    expect(verify.seed.target).toBe("identical")
  })
})