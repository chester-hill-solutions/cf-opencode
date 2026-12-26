import { env, runInDurableObject } from "cloudflare:test"
import { beforeEach, describe, expect, it } from "vitest"
import { AgentProviderStore } from "../src/agent-provider-store"
import { ConversationCheckpoints } from "../src/conversation/checkpoints"
import type { ConversationState } from "../src/state"
import { accountStateKey } from "../src/tenancy"
import { agentSettingsName, agentVaultWorkspace, seedAgent, settingsVaultWorkspace } from "../src/vault"
import { ownerIdentity } from "../src/workspace-owner-identity"
import { workspaceCredentialOwner, workspaceCredentialStub } from "../src/workspace-credential-vault"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import {
  A1, A2, B1, CHANNEL_A1, CHANNEL_A2, CHANNEL_B1, FULL_CAPABILITIES, TENANT_A, TEAM_A,
  bearer, callWorker, conversation, conversationPath, conversationSpy, issueKey,
  prepareIsolationMatrix, tenantScope, type ConversationCall,
} from "./helpers/isolation-matrix"

const KEY_A1 = conversation(A1, `${CHANNEL_A1}:thread-1`)
const KEY_B1 = conversation(B1, `${CHANNEL_B1}:thread-1`)
const KEY_A1_REPO = conversation(A1, `${CHANNEL_A1}:repo`)
const KEY_B1_REPO = conversation(B1, `${CHANNEL_B1}:repo`)
const BINDING = {
  repository: "https://github.com/example/repo",
  baseBranch: "main",
  workingBranch: "feature",
  schemaVersion: 1 as const,
  bindingID: "123e4567-e89b-42d3-a456-426614174000",
  status: "bound" as const,
  baseCommit: "a".repeat(40),
}

beforeEach(async () => {
  await prepareIsolationMatrix()
})

function settings(agent: typeof A1) {
  return env.SETTINGS.getByName(agentSettingsName(agent))
}

async function putSecret(agent: typeof A1, key: string, value: string): Promise<void> {
  const response = await settings(agent).fetch("https://settings/secrets/put", {
    method: "POST", body: JSON.stringify({ key, value }),
  })
  expect(response.status).toBe(200)
}

async function getSecret(agent: typeof A1, key: string): Promise<unknown> {
  const response = await settings(agent).fetch("https://settings/secrets/get", {
    method: "POST", body: JSON.stringify({ key }),
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { value: unknown }).value
}

function checkpointsFor(conversationID: string, state: Partial<ConversationState>) {
  const options = {
    conversationID,
    workspaceID: "default",
    store: {
      async get() { return { seen: [], pending: {}, ...state } },
      async patch() { throw new Error("not used") },
    },
    storage: {} as DurableObjectStorage,
    bucket: env.CHECKPOINTS,
    archiveEnv: { ...env, ALLOW_PLAINTEXT_ARCHIVES: "1" },
    getControl: async () => { throw new Error("no runtime") },
    retry: { schedule: async () => {}, cancel: async () => {} },
    count: async () => {},
    deliverError: async () => {},
  }
  return new ConversationCheckpoints(options as unknown as ConstructorParameters<typeof ConversationCheckpoints>[0])
}

describe("R1-9 settings, vault, provider and seed isolation", () => {
  it("keeps settings and vault records per agent and tenant, with no cross-tenant or sibling read/write", async () => {
    expect(settingsVaultWorkspace(agentSettingsName(A1))).toBe(`${TENANT_A}:${A1.agentID}`)
    expect(settingsVaultWorkspace(agentSettingsName(A2))).toBe(`${TENANT_A}:${A2.agentID}`)
    expect(settingsVaultWorkspace(agentSettingsName(B1))).toBe(`iso-b:${B1.agentID}`)
    expect(agentVaultWorkspace(A1)).not.toBe(agentVaultWorkspace(A2))
    expect(agentVaultWorkspace(A1)).not.toBe(agentVaultWorkspace(B1))

    for (const [agent, marker] of [[A1, "marker-settings-a1"], [A2, "marker-settings-a2"], [B1, "marker-settings-b1"]] as const) {
      const saved = await settings(agent).fetch("https://settings/put", {
        method: "POST", body: JSON.stringify({ workspaceBranch: marker }),
      })
      expect(saved.status).toBe(200)
    }
    const readBranch = async (agent: typeof A1) =>
      (await (await settings(agent).fetch("https://settings/get")).json() as { workspaceBranch: string }).workspaceBranch
    expect(await readBranch(A1)).toBe("marker-settings-a1")
    expect(await readBranch(A2)).toBe("marker-settings-a2")
    expect(await readBranch(B1)).toBe("marker-settings-b1")

    await putSecret(A1, "github.token", "secret-marker-a1")
    await putSecret(A2, "github.token", "secret-marker-a2")
    await putSecret(B1, "github.token", "secret-marker-b1")
    await putSecret({ tenantID: "default", agentID: "default" }, "github.token", "secret-marker-global")
    expect(await getSecret(A1, "github.token")).toBe("secret-marker-a1")
    expect(await getSecret(A2, "github.token")).toBe("secret-marker-a2")
    expect(await getSecret(B1, "github.token")).toBe("secret-marker-b1")
    expect(await getSecret(A1, "slack.client_secret")).toBeNull()

    const listKeys = async (agent: typeof A1) =>
      (await (await settings(agent).fetch("https://settings/secrets")).json() as { keys: string[] }).keys
    expect(await listKeys(A1)).toEqual(["github.token"])

    const raw = await runInDurableObject(settings(A1), async (_instance, state) => ({
      keys: [...(await state.storage.list()).keys()],
      values: [...(await state.storage.list()).values()],
    }))
    expect(raw.keys.some(key => key.includes(`${TENANT_A}:${A1.agentID}`))).toBe(true)
    const serialized = JSON.stringify(raw)
    expect(serialized).not.toContain("secret-marker-a1")
    expect(serialized).not.toContain("secret-marker-a2")
    expect(serialized).not.toContain("secret-marker-b1")
    expect(serialized).not.toContain("secret-marker-global")
  })

  it("keeps provider connection ciphertext and provider accounts per agent", async () => {
    const marker = "synthetic-provider-secret-a1"
    const storeA1 = new AgentProviderStore(settings(A1), A1, env.VAULT_MASTER_KEY)
    expect(await storeA1.load()).toEqual({ revision: 0, credentials: [], managed: [] })
    const current = await storeA1.load()
    await storeA1.save(current, "openai", {
      id: "cred_a1", integrationID: "openai", active: true, label: "A1",
      value: { type: "key", key: marker },
    })
    const loaded = await storeA1.load()
    expect(loaded.credentials).toMatchObject([{ id: "cred_a1", integrationID: "openai", value: { type: "key", key: marker } }])
    expect(loaded.managed).toEqual(["openai"])

    const storeA2 = new AgentProviderStore(settings(A2), A2, env.VAULT_MASTER_KEY)
    const storeB1 = new AgentProviderStore(settings(B1), B1, env.VAULT_MASTER_KEY)
    expect(await storeA2.load()).toEqual({ revision: 0, credentials: [], managed: [] })
    expect(await storeB1.load()).toEqual({ revision: 0, credentials: [], managed: [] })

    const raw = await settings(A1).fetch("https://settings/agent-providers")
    expect(raw.status).toBe(200)
    expect(await raw.text()).not.toContain(marker)
    const global = env.SETTINGS.getByName("global").fetch("https://settings/agent-providers")
    expect((await global).status).toBe(403)
    const crossHandle = new AgentProviderStore(settings(A1), B1, env.VAULT_MASTER_KEY)
    await expect(crossHandle.load()).rejects.toThrow()
  })

  it("scopes account seeds, owner identity and workspace credential namespaces by tenant and agent", async () => {
    const strict = { TENANCY: env.TENANCY }
    expect(seedAgent(strict, KEY_A1)).toEqual(A1)
    expect(seedAgent(strict, KEY_B1)).toEqual(B1)
    const keyA1 = accountStateKey(seedAgent(strict, KEY_A1))
    const keyA2 = accountStateKey(seedAgent(strict, conversation(A2, "CISOA2:x")))
    const keyB1 = accountStateKey(seedAgent(strict, KEY_B1))
    expect(new Set([keyA1, keyA2, keyB1]).size).toBe(3)
    expect(keyA1).toBe(`tenants/${TENANT_A}/agents/${A1.agentID}/account/state.tar.gz`)

    await env.CHECKPOINTS.put(keyB1, new TextEncoder().encode("seed-b1"))
    await env.CHECKPOINTS.put("account/state.tar.gz", new TextEncoder().encode("seed-legacy"))
    expect(await env.CHECKPOINTS.get(keyA1)).toBeNull()
    expect(await env.CHECKPOINTS.get(keyA2)).toBeNull()
    expect(await env.CHECKPOINTS.get(keyB1)).not.toBeNull()

    const ownerA1 = await ownerIdentity({ TENANCY: env.TENANCY }, A1)
    const ownerA2 = await ownerIdentity({ TENANCY: env.TENANCY }, A2)
    const ownerB1 = await ownerIdentity({ TENANCY: env.TENANCY }, B1)
    expect(ownerA1?.userID).toBe("iso-owner-a")
    expect(ownerB1?.userID).toBe("iso-owner-b")
    expect(new Set([ownerA1?.hash, ownerA2?.hash, ownerB1?.hash]).size).toBe(3)
    expect(await ownerIdentity({ TENANCY: env.TENANCY }, { tenantID: "iso-a", agentID: "missing" })).toBeUndefined()

    const ownerA1Cred = workspaceCredentialOwner(env as never, KEY_A1, { team: TEAM_A, user: "U1" })
    const ownerA2Cred = workspaceCredentialOwner(env as never, conversation(A2, "CISOA2:x"), { team: TEAM_A, user: "U1" })
    const ownerB1Cred = workspaceCredentialOwner(env as never, KEY_B1, { team: "TISOB", user: "U1" })
    expect(ownerA1Cred.namespace).toBe(`${TENANT_A}:${A1.agentID}`)
    expect(ownerB1Cred.namespace).toBe(`iso-b:${B1.agentID}`)
    const stubA1 = await workspaceCredentialStub(env as never, ownerA1Cred)
    const stubA2 = await workspaceCredentialStub(env as never, ownerA2Cred)
    const stubB1 = await workspaceCredentialStub(env as never, ownerB1Cred)
    expect(new Set([stubA1, stubA2, stubB1]).size).toBe(3)
  })
})

describe("R1-9 checkpoint, recovery and workspace isolation", () => {
  it("never reads, lists or deletes another conversation's checkpoint objects and refuses foreign manifests", async () => {
    const aConv = "iso-conv-a-" + crypto.randomUUID()
    const bConv = "iso-conv-b-" + crypto.randomUUID()
    const bObjectKey = `workspaces/${bConv}/workspace-1.tar.gz`
    const aObjectKey = `workspaces/${aConv}/workspace-1.tar.gz`
    await env.CHECKPOINTS.put(bObjectKey, new Uint8Array([9, 9, 9]))
    await env.CHECKPOINTS.put(aObjectKey, new Uint8Array([1, 2, 3]))

    const foreignManifest = checkpointsFor(aConv, {
      checkpointManifest: {
        workspace: { key: bObjectKey, size: 3, encrypted: false },
        createdAt: 1,
      },
    })
    await expect(foreignManifest.latest()).rejects.toThrow(/does not belong/)

    const foreignLegacy = checkpointsFor(aConv, { checkpointKey: bObjectKey })
    await expect(foreignLegacy.latest()).rejects.toThrow(/does not belong/)

    const own = checkpointsFor(aConv, {
      checkpointManifest: {
        workspace: { key: aObjectKey, size: 3, encrypted: false },
        createdAt: 1,
      },
    })
    const latest = await own.latest()
    expect(latest?.split).toBe(true)
    expect(latest?.workspace.key).toBe(aObjectKey)

    const objects = await own.objects()
    expect(objects.map(object => object.key)).toEqual([aObjectKey])
    await own.deleteAll()
    expect(await env.CHECKPOINTS.get(aObjectKey)).toBeNull()
    expect(await env.CHECKPOINTS.get(bObjectKey)).not.toBeNull()

    const foreignSource = checkpointsFor(aConv, {
      workspaceRepository: BINDING,
      sourceCheckpoint: {
        base: BINDING.baseCommit, commit: "b".repeat(40), tree: "c".repeat(40),
        bindingID: BINDING.bindingID, capturedAt: 1, sha256: "d".repeat(64),
        bytes: 8, key: `workspaces/${bConv}/source-b.patch`, encrypted: true,
      },
    })
    await expect(foreignSource.source.restorable()).rejects.toMatchObject({ code: "checkpoint_invalid" })
  })

  it("keeps workspace repository bindings scoped to the owning tenant and agent", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const tenantA = await issueKey(tenantScope(TENANT_A), FULL_CAPABILITIES)
    const tenantB = await issueKey(tenantScope("iso-b"), FULL_CAPABILITIES)
    const selectionA = { repository: "https://github.com/example/project-a", baseBranch: "main", workingBranch: "task/a" }
    const selectionB = { repository: "https://github.com/example/project-b", baseBranch: "main", workingBranch: "task/b" }

    const [putA, putB] = await Promise.all([
      callWorker(conversationPath(KEY_A1_REPO, "workspace/repository"), bearer(tenantA, "PUT", selectionA)),
      callWorker(conversationPath(KEY_B1_REPO, "workspace/repository"), bearer(tenantB, "PUT", selectionB)),
    ])
    expect(putA.status, await putA.clone().text()).toBe(201)
    expect(putB.status).toBe(201)
    const bindingA = (await putA.json() as { workspaceRepository: { bindingID: string; repository: string } }).workspaceRepository
    const bindingB = (await putB.json() as { workspaceRepository: { bindingID: string; repository: string } }).workspaceRepository
    expect(bindingA.repository).toBe(selectionA.repository)
    expect(bindingB.repository).toBe(selectionB.repository)
    expect(bindingA.bindingID).not.toBe(bindingB.bindingID)

    calls.length = 0
    for (const [method, suffix, body] of [
      ["GET", "workspace/repository", undefined],
      ["PUT", "workspace/repository", { repository: "https://github.com/example/steal", baseBranch: "main", workingBranch: "task/steal" }],
      ["POST", "workspace/publish", { requestID: crypto.randomUUID() }],
      ["POST", "workspace/publish", { requestID: crypto.randomUUID(), resolveDraftRejection: true }],
      ["POST", "workspace/review/restore", {}],
      ["POST", "workspace-access/migrate", undefined],
      ["GET", "recovery", undefined],
      ["GET", "workspace/review/source-checkpoint", undefined],
    ] as const) {
      const response = await callWorker(
        conversationPath(KEY_B1_REPO, suffix),
        bearer(tenantA, method, body),
        spy,
      )
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain("project-b")
    }
    expect(calls).toHaveLength(0)

    const ownB = await callWorker(conversationPath(KEY_B1_REPO, "workspace/repository"), bearer(tenantB))
    expect(ownB.status).toBe(200)
    const receiptB = await ownB.json() as { workspaceRepository: { repository: string } }
    expect(receiptB.workspaceRepository.repository).toBe(selectionB.repository)

    const ownA = await callWorker(conversationPath(KEY_A1_REPO, "workspace/repository"), bearer(tenantA))
    expect(await ownA.json()).toMatchObject({ workspaceRepository: { repository: selectionA.repository } })

    // Direct DO access is namespaced too: B's state is not visible from A's conversation.
    const stateB = await runInDurableObject(env.CONVERSATION.getByName(KEY_B1_REPO), async (_instance, state) =>
      (await state.storage.get<{ workspaceRepository?: unknown }>("state"))?.workspaceRepository)
    const stateA = await runInDurableObject(env.CONVERSATION.getByName(KEY_A1_REPO), async (_instance, state) =>
      (await state.storage.get<{ workspaceRepository?: unknown }>("state"))?.workspaceRepository)
    expect(stateB).toMatchObject({ repository: selectionB.repository })
    expect(stateA).toMatchObject({ repository: selectionA.repository })
    expect(JSON.stringify(stateA)).not.toContain("project-b")
  })

  it("injects only the conversation agent's own account seed into the container", async () => {
    const suffix = crypto.randomUUID()
    const keyA1 = conversation(A1, `${CHANNEL_A1}:seed-${suffix}`)
    const keyA2 = conversation(A2, `${CHANNEL_A2}:seed-${suffix}`)
    const keyB1 = conversation(B1, `${CHANNEL_B1}:seed-${suffix}`)
    await env.CHECKPOINTS.put(accountStateKey(A1), "seed-only-a1")
    await env.CHECKPOINTS.put(accountStateKey(A2), "seed-only-a2")
    await env.CHECKPOINTS.put(accountStateKey(B1), "seed-only-b1")
    await env.CHECKPOINTS.put("account/state.tar.gz", "seed-legacy")

    async function injectedSeed(key: string): Promise<string> {
      const seen = { body: "" }
      const transport = (port: number) => ({
        async fetch(input: Request | string | URL): Promise<Response> {
          const request = input instanceof Request ? input : new Request(input)
          const url = new URL(request.url)
          const json = (body: unknown, status = 200) => Response.json(body, { status })
          if (port === 4001) {
            if (url.pathname === "/seed-state" && request.method === "POST") {
              seen.body = await request.text()
              return json({ ok: true })
            }
            const routes: Record<string, () => Response> = {
              "/status": () => json({ initialized: false }),
              "/configure": () => json({ ok: true }),
              "/start": () => json(accountingPolicyStart),
              "/checkpoint": () => new Response(null, { status: 204 }),
              "/restore": () => json({ error: "unexpected restore" }, 500),
            }
            return routes[url.pathname]?.() ?? json({ error: "not found" }, 404)
          }
          const routes: Record<string, () => Response> = {
            "/api/config": () => json(accountingPolicyConfig),
            "/api/info": () => json({ data: {} }),
          }
          return routes[url.pathname]?.() ?? json({ error: "not found" }, 404)
        },
      })
      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance) => {
        instance.transport = transport
        await (instance as unknown as { ensureReady(): Promise<unknown> }).ensureReady()
      })
      return seen.body
    }

    expect(await injectedSeed(keyA1)).toBe("seed-only-a1")
    expect(await injectedSeed(keyA2)).toBe("seed-only-a2")
    expect(await injectedSeed(keyB1)).toBe("seed-only-b1")
    expect(await injectedSeed(conversation({ tenantID: TENANT_A, agentID: "iso-aseedless" }, `${CHANNEL_A2}:no-seed-${suffix}`))).toBe("")
  })
})
