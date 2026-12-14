import { expect, vi } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { ConversationStore } from "../../src/state"
import { admitRepository, reviewRepository } from "../../src/provider-channel/repository-admission"
import { saveRepositoryGoal } from "./repository-objective"
import { approvedTask } from "./repository-verdict"
import { ACCOUNTING_POLICY_ID } from "../../src/accounting-policy"
import { AgentProviderStore } from "../../src/agent-provider-store"
import { branchScope } from "../../src/branch-grant"
import { sha256Hex } from "../../src/control-auth"
import { prepareRepositoryBroker, confirmRepositoryBroker, repositoryBrokerRequest } from "../../src/provider-channel/repository-broker"
import type { RepositoryHost, RepositoryTurn } from "../../src/provider-channel/repository-broker-authority"
import { channelModel } from "../../src/provider-channel/types"
import { ownerIdentity } from "../../src/workspace-owner-identity"

const image = "fixture@sha256:" + "a".repeat(64)
export const secret = 'synthetic-"upstream"-' + crypto.randomUUID()
const origin = "http://provider.aboiteau/v1/chat/completions"
const model = "openai/" + channelModel

async function authority(actor: AgentRef) {
  const owner = await ownerIdentity(env, actor)
  const token = crypto.randomUUID()
  if (!owner) throw new Error("owner required")
  const expiresAt = Date.now() + 900_000
  const repository = "https://github.com/example/synthetic"
  const resource = { repository, runID: crypto.randomUUID(), slots: ["worker"], expectedBaseCommit: "a".repeat(40), baseBranch: "main" }
  const bearer = { ...actor, ...resource, expiresAt: new Date(expiresAt).toISOString(), tokenSHA256: await sha256Hex(token) }
  const target = (await branchScope(bearer)).branches[0]
  if (!target) throw new Error("missing target")
  const grant = {
    actor, subjectID: owner.hash, policyRevision: "one", objectiveID: resource.runID, budgetUSD: 1,
    expiresAt, revoked: false, audience: "repository-broker",
  }
  const goal = await saveRepositoryGoal(actor, owner, resource.runID, grant.budgetUSD)
  const intent = { objectiveID: grant.objectiveID, audience: grant.audience, slot: target.slot, taskID: "task", digest: await approvedTask(goal.record) }
  const current: RepositoryTurn = {
    authorization: new Request("https://fixture.invalid", { headers: { authorization: "Bearer " + token } }),
    snapshot: {
      parent: { ...grant, ...resource, id: "parent", operations: ["dispatch"] },
      grant: { ...grant, ...intent, id: "child", parentID: "parent", operations: ["dispatch"] },
      policyRevision: "one", budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0 },
    },
    intent: { ...intent, grantID: "child", operation: "dispatch" },
    repository: { ...target.selection, bindingID: crypto.randomUUID(), status: "bound", schemaVersion: 1, baseCommit: resource.expectedBaseCommit },
    key: target.key, turnID: "turn_synthetic",
  }
  return { current, bearer, token, goal, owner }
}

export async function repositoryFixture({ tenantID, agentID }: AgentRef) {
  const actor = { tenantID, agentID }
  const settings = env.SETTINGS.getByName(agentSettingsName(actor))
  const { current, bearer, token, goal, owner } = await authority(actor)
  const stub = () => env.CONVERSATION.getByName(current.key)
  const storage: RepositoryHost["storage"] = {
    get: <T>(key: string) => runInDurableObject(stub(), (_instance, ctx) => ctx.storage.get<T>(key)),
    transaction: fn => runInDurableObject(stub(), (_instance, ctx) => ctx.storage.transaction(fn)),
  }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    choices: [{ message: { role: "assistant", content: "Done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  })))
  const store = new AgentProviderStore(settings, actor, env.VAULT_MASTER_KEY)
  const save = async (key: string) => store.save(await store.load(), "openai", {
    id: "cred_test", integrationID: "openai", active: true, label: "test", value: { type: "key", key },
  })
  await save(secret)
  await storage.transaction(async txn => {
    const work = new ConversationStore(txn)
    const { repository, baseBranch, workingBranch, expectedBaseCommit, bindingID } = current.repository
    await work.selectWorkspaceRepository({ repository, baseBranch, workingBranch, expectedBaseCommit }, bindingID)
    expect(await work.acknowledgeWorkspaceRepository(current.repository)).toBe(true)
  })
  const body = JSON.stringify({ model, workspaceRepo: current.repository.repository, dailyBudgetUSD: 1 })
  expect((await settings.fetch("https://settings/put", { method: "POST", body })).ok).toBe(true)
  const labels: Record<string, string> = {}
  const container = { running: false, inspect: async () => ({ image, labels }), interceptOutboundHttp: vi.fn(async () => {}) }
  const host: RepositoryHost = {
    env: { ...env, TENANCY: env.TENANCY, TENANCY_MODE: "strict", WORKSPACE_PINNED_STARTS: "true",
      PROVIDER_CHANNEL_MODES: "brokered-agent", BRANCH_MCP_GRANTS: JSON.stringify([bearer]) },
    storage, container, current: async () => current,
  }
  const intercept: Fetcher = {
    fetch: async request => repositoryBrokerRequest(host, new Request(request)),
    connect() { throw new Error("unexpected socket") },
  }
  const review = { sessionID: "ses_synthetic", userID: owner.userID, expectedRevision: goal.record.current.revision }
  const admit = async () => admitRepository(host, await reviewRepository(host, review))
  const prepare = async (pin = image) => {
    await admit()
    return prepareRepositoryBroker(host, pin, intercept)
  }
  const start = async () => {
    const { startup, configure } = await prepare()
    Object.assign(labels, startup.labels)
    container.running = true
    current.generation = crypto.randomUUID()
    const confirm = (broker = "v1", workspaceRepository = configure.workspaceRepository) =>
      confirmRepositoryBroker(host, Response.json({ ok: true, broker }), Response.json({
        ok: true, opencodeGeneration: current.generation, workspaceRepository, accountingPolicy: ACCOUNTING_POLICY_ID,
      }))
    const call = (text = "hello", credential = configure.brokerToken, extra = {}) => intercept.fetch(new Request(origin, {
      method: "POST", headers: { authorization: "Bearer " + credential, "content-type": "application/json", "x-secret": "untrusted" },
      body: JSON.stringify({ model: channelModel, messages: [{ role: "user", content: text }], ...extra }),
    }))
    return { startup, configure, confirm, call }
  }
  return { host, stub, container, current, labels, save, prepare, start, token, intercept, goal, owner, review, admit }
}
