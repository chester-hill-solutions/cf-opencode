import { describe, expect, test } from "vitest"
import type { CredentialStorage } from "../src/credential-store"
import { credentialStoreRoute } from "../src/credential-store"
import { decideSecretRead } from "../src/secret-read-policy"
import { accountVault } from "../src/vault"

const MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const credential = {
  name: "service.live",
  service: "service",
  baseUrl: "https://api.example.test",
}

function fakeStorage(): CredentialStorage & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>()
  return {
    entries,
    async get<T>(key: string): Promise<T | undefined> {
      return entries.get(key) as T | undefined
    },
    async put(key: string, value: unknown): Promise<void> {
      entries.set(key, value)
    },
    async delete(key: string): Promise<boolean> {
      return entries.delete(key)
    },
    async list<T>({ prefix }: { prefix: string }): Promise<Map<string, T>> {
      return new Map([...entries].filter(([key]) => key.startsWith(prefix)) as Array<[string, T]>)
    },
  }
}

const env = { VAULT_MASTER_KEY: MASTER_KEY, WORKSPACE_ID: "workspace-a" }

function call(
  storage: CredentialStorage,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<Response | undefined> {
  return credentialStoreRoute(
    new Request(`https://settings.test${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }),
    { storage, env },
  )
}

async function payload(response: Response | undefined): Promise<Record<string, unknown>> {
  if (!response) throw new Error("expected a matched credential route")
  return response.json() as Promise<Record<string, unknown>>
}

async function expectNoSecret(response: Response | undefined, secret: string): Promise<void> {
  if (!response) throw new Error("expected a matched credential route")
  expect(await response.clone().text()).not.toContain(secret)
}

describe("credential storage routes", () => {
  test("put, get, list, and rotate return metadata only", async () => {
    const storage = fakeStorage()
    const secret = "do-not-return-this-secret"
    const created = await call(storage, "/credentials/put", { credential, secret })
    await expectNoSecret(created, secret)
    expect(created?.status).toBe(201)
    const fetched = await call(storage, "/credentials/get", { name: credential.name })
    await expectNoSecret(fetched, secret)
    expect(await payload(fetched)).toMatchObject({
      credential: { name: credential.name, grantedTo: [] },
    })
    const listed = await call(storage, "/credentials")
    await expectNoSecret(listed, secret)
    expect(await payload(listed)).toMatchObject({
      credentials: [{ name: credential.name, grantedTo: [] }],
    })
    const rotated = await call(storage, "/credentials/rotate", { name: credential.name, secret: "rotated-secret" })
    await expectNoSecret(rotated, "rotated-secret")
    expect(rotated?.status).toBe(200)
    expect(await payload(rotated)).toMatchObject({ credential: { name: credential.name } })
    expect(decideSecretRead(`credential:${credential.name}`).allowed).toBe(false)
    expect((await payload(await call(storage, "/credentials"))).credentials).toBeDefined()
    const disclosures = await Promise.all([
      call(storage, "/credentials/put", {
        credential: { ...credential, name: "service.other" },
        secret,
      }),
      call(storage, "/credentials/get", { name: credential.name }),
      call(storage, "/credentials"),
      call(storage, "/credentials/rotate", { name: credential.name, secret: "rotated-secret" }),
    ])
    for (const response of disclosures) {
      const text = await response?.text()
      expect(text).not.toContain(secret)
      expect(text).not.toContain("rotated-secret")
    }
    const sorted = await payload(await call(storage, "/credentials"))
    expect((sorted.credentials as Array<{ name: string }>).map(({ name }) => name))
      .toEqual(["service.live", "service.other"])
    expect(await storage.get("credential:service.live")).toBeDefined()
    const vault = accountVault(env, storage)
    expect(await vault?.listSecrets("workspace-a")).toContain(`credential:${credential.name}`)
  })

  test("rejects duplicates and unknown names", async () => {
    const storage = fakeStorage()
    await call(storage, "/credentials/put", { credential, secret: "first-secret" })
    const duplicate = await call(storage, "/credentials/put", { credential, secret: "second-secret" })
    await expectNoSecret(duplicate, "second-secret")
    expect(duplicate?.status).toBe(409)
    expect(await payload(duplicate)).toEqual({ code: "CREDENTIAL_EXISTS" })
    for (const path of ["/credentials/get", "/credentials/rotate", "/credentials/delete", "/credentials/verify"]) {
      expect((await call(storage, path, { name: "missing.name", secret: "unused" }))?.status).toBe(404)
    }
    expect((await call(storage, "/credentials/put", { credential: {}, secret: "secret" }))?.status).toBe(400)
  })

  test("delete refuses active grants and cascade removes them with a policy version bump", async () => {
    const storage = fakeStorage()
    await call(storage, "/credentials/put", { credential, secret: "in-use-secret" })
    await storage.put("credential-policy", {
      version: 3,
      agents: { alpha: { credentials: [credential.name, "other.key"] }, beta: { credentials: [credential.name] } },
    })
    const refused = await call(storage, "/credentials/delete", { name: credential.name })
    await expectNoSecret(refused, "in-use-secret")
    expect(refused?.status).toBe(409)
    expect(await payload(refused)).toEqual({ code: "CREDENTIAL_IN_USE", agents: ["alpha", "beta"] })
    const cascaded = await call(storage, "/credentials/delete", { name: credential.name, cascade: true })
    await expectNoSecret(cascaded, "in-use-secret")
    expect(cascaded?.status).toBe(200)
    expect(await storage.get("credential:service.live")).toBeUndefined()
    expect(await storage.get("vault:workspace-a:credential:service.live")).toBeUndefined()
    expect(await storage.get("credential-policy")).toEqual({
      version: 4,
      agents: { alpha: { credentials: ["other.key"] }, beta: { credentials: [] } },
    })
  })

  test("policy uses compare-and-swap and starts with the default", async () => {
    const storage = fakeStorage()
    expect(await payload(await call(storage, "/policy"))).toEqual({ policy: { version: 1, agents: {} } })
    const saved = await call(storage, "/policy", {
      expectedVersion: 1,
      policy: { version: 99, agents: { alpha: { credentials: [] } } },
    })
    expect(await payload(saved)).toEqual({ policy: { version: 2, agents: { alpha: { credentials: [] } } } })
    const conflict = await call(storage, "/policy", { expectedVersion: 1, policy: { agents: {} } })
    expect(conflict?.status).toBe(409)
    expect(await payload(conflict)).toEqual({
      code: "POLICY_CONFLICT",
      policy: { version: 2, agents: { alpha: { credentials: [] } } },
    })
  })

  test("verify remains unverified when no service probe exists", async () => {
    const storage = fakeStorage()
    await call(storage, "/credentials/put", { credential, secret: "never-probe-secret" })
    const response = await call(storage, "/credentials/verify", { name: credential.name })
    await expectNoSecret(response, "never-probe-secret")
    expect(await payload(response)).toMatchObject({
      credential: { enrichment: { status: "unverified" } },
      probed: false,
    })
  })

  test("a metadata write failure rolls back the vault secret", async () => {
    const storage = fakeStorage()
    const put = storage.put.bind(storage)
    storage.put = async (key, value) => {
      if (key === "credential:service.live") throw new Error("simulated metadata failure")
      await put(key, value)
    }
    const secret = "rollback-secret"
    const response = await call(storage, "/credentials/put", { credential, secret })
    await expectNoSecret(response, secret)
    expect(response?.status).toBe(503)
    const vault = accountVault(env, storage)
    expect(await vault?.listSecrets("workspace-a")).not.toContain("credential:service.live")
  })

  test("unmatched paths fall through and a missing vault key returns its 503", async () => {
    const storage = fakeStorage()
    expect(await credentialStoreRoute(new Request("https://settings.test/other"), { storage, env })).toBeUndefined()
    const response = await credentialStoreRoute(
      new Request("https://settings.test/credentials/put", {
        method: "POST",
        body: JSON.stringify({ credential, secret: "safe-secret" }),
      }),
      { storage, env: { WORKSPACE_ID: "workspace-a" } },
    )
    expect(response?.status).toBe(503)
  })
})
