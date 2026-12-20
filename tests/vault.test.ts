import { describe, expect, test } from "bun:test"
import { Vault, createKeyValueVaultStore, type VaultKeyValueStorage } from "@chester-hill-solutions/vault/core"
import { accountVault, GITHUB_TOKEN_KEY, workspaceID, type VaultEnv } from "../src/vault"

const MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

function fakeStorage(): VaultKeyValueStorage & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>()
  return {
    entries,
    async get<T>(key: string) {
      return entries.get(key) as T | undefined
    },
    async put(key: string, value: unknown) {
      entries.set(key, value)
    },
    async delete(key: string) {
      return entries.delete(key)
    },
    async list<T>(options: { prefix: string }) {
      const result = new Map<string, T>()
      for (const [key, value] of entries) {
        if (key.startsWith(options.prefix)) result.set(key, value as T)
      }
      return result
    },
  }
}

const env = (overrides: Partial<VaultEnv> = {}) => overrides

describe("workspaceID", () => {
  test("defaults to a single tenant", () => {
    expect(workspaceID(env())).toBe("default")
  })

  test("uses WORKSPACE_ID when set", () => {
    expect(workspaceID(env({ WORKSPACE_ID: "acme" }))).toBe("acme")
  })
})

describe("accountVault", () => {
  test("is unavailable without a master key", () => {
    expect(accountVault(env(), fakeStorage())).toBeUndefined()
  })

  test("rejects a master key that is not 32 bytes of hex", () => {
    expect(() => accountVault(env({ VAULT_MASTER_KEY: "too-short" }), fakeStorage())).toThrow(
      /Master key/
    )
  })

  test("round-trips a secret without storing plaintext", async () => {
    const storage = fakeStorage()
    const vault = accountVault(env({ VAULT_MASTER_KEY: MASTER_KEY }), storage)
    expect(vault).toBeDefined()

    await vault!.setSecret("default", GITHUB_TOKEN_KEY, "ghs_secret_value")
    expect(await vault!.getSecret("default", GITHUB_TOKEN_KEY)).toBe("ghs_secret_value")
    expect(JSON.stringify([...storage.entries])).not.toContain("ghs_secret_value")
  })

  test("writes new account-vault records in the reader-first v2 format", async () => {
    const storage = fakeStorage()
    const vault = accountVault(env({ VAULT_MASTER_KEY: MASTER_KEY }), storage)
    if (!vault) throw new Error("Missing fixture vault")

    await vault.setSecret("default", GITHUB_TOKEN_KEY, "reader-first-secret")

    const record = storage.entries.get(JSON.stringify(["vault:", "default", GITHUB_TOKEN_KEY])) as { encryptedValue: string }
    expect(record.encryptedValue).toStartWith("v2:")
    expect(await vault.getSecret("default", GITHUB_TOKEN_KEY)).toBe("reader-first-secret")
  })

  test("reads existing v3 records without migration and retains v3 on update", async () => {
    const storage = fakeStorage()
    const publishedVault = new Vault(createKeyValueVaultStore(storage), MASTER_KEY)
    await publishedVault.setSecret("default", GITHUB_TOKEN_KEY, "existing-v3-secret")
    const storageKey = JSON.stringify(["vault:", "default", GITHUB_TOKEN_KEY])
    const beforeRead = storage.entries.get(storageKey) as { encryptedValue: string }
    expect(beforeRead.encryptedValue).toStartWith("v3:")

    const vault = accountVault(env({ VAULT_MASTER_KEY: MASTER_KEY }), storage)
    if (!vault) throw new Error("Missing fixture vault")
    expect(await vault.getSecret("default", GITHUB_TOKEN_KEY)).toBe("existing-v3-secret")
    expect(storage.entries.get(storageKey)).toEqual(beforeRead)

    await vault.setSecret("default", GITHUB_TOKEN_KEY, "updated-v3-secret")
    const afterUpdate = storage.entries.get(storageKey) as { encryptedValue: string }
    expect(afterUpdate.encryptedValue).toStartWith("v3:")
    expect(await vault.getSecret("default", GITHUB_TOKEN_KEY)).toBe("updated-v3-secret")
  })
})
