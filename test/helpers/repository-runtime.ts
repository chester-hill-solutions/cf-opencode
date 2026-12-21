import { env, runInDurableObject } from "cloudflare:test"
import { expect } from "vitest"
import { AgentProviderStore } from "../../src/agent-provider-store"
import { branchScope } from "../../src/branch-grant"
import { sha256Hex } from "../../src/control-auth"
import { ACCOUNTING_POLICY_ID } from "../../src/accounting-policy"
import { agentSettingsName } from "../../src/vault"
import { ConversationStore } from "../../src/state"
import { ConversationDeliveryControls } from "../../src/conversation/delivery-controls"
import { cancelTurn } from "../../src/conversation/turn-replies"
import { admitRepository, reviewRepository } from "../../src/provider-channel/repository-admission"
import { ownerIdentity } from "../../src/workspace-owner-identity"
import { confirmRepositoryBroker, prepareRepositoryBroker, repositoryBrokerRequest } from "../../src/provider-channel/repository-broker"
import type { RepositoryHost, RepositoryTurn } from "../../src/provider-channel/repository-broker-authority"
import { channelModel } from "../../src/provider-channel/types"
import { saveRepositoryGoal } from "./repository-objective"
import { approvedTask } from "./repository-verdict"
import { pilot } from "../../integrations/harness/objective-spec"

export const db = env.TENANCY as D1Database
const actor = { tenantID: "runtime", agentID: "bound" }
const settings = () => env.SETTINGS.getByName(agentSettingsName(actor))
const image = "fixture@sha256:" + "a".repeat(64)
export const secret = crypto.randomUUID()

export async function prepareTenant() {
  await db.prepare('INSERT INTO "user" (id,name,email,email_verified) VALUES (?,?,?,1)').bind("user", "Owner", "owner@example.test").run()
  await db.prepare("INSERT INTO tenants (id,name,created_at,owner_user_id) VALUES ('runtime','Synthetic',1,'user')").run()
  await db.prepare("INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('bound','runtime','Fixture',1)").run()
}

export async function budget() {
  return (await settings().fetch("https://settings/usage/today")).json<{ costUSD: number; reservedUSD: number }>()
}

export async function grant() {
  await runInDurableObject(settings(), (_, ctx) => ctx.storage.deleteAll())
  const vault = new AgentProviderStore(settings(), actor, env.VAULT_MASTER_KEY)
  await vault.save(await vault.load(), "openai", { id: "cred_loop", integrationID: "openai", active: true,
    label: "Synthetic", value: { type: "key", key: secret } })
  const { expectedBaseCommit, repository, baseBranch } = pilot
  const config = { model: "openai/" + channelModel, dailyBudgetUSD: 1, workspaceRepo: repository }
  expect((await settings().fetch("https://settings/put", { method: "POST", body: JSON.stringify(config) })).ok).toBe(true)
  const owner = await ownerIdentity(env, actor)
  if (!owner) throw new Error("Missing owner")
  const runID = crypto.randomUUID()
  const resource = { runID, expectedBaseCommit, repository, baseBranch, slots: ["contract"] }
  const token = crypto.randomUUID()
  const expiresAt = Date.now() + 300_000
  const bearer = { ...resource, ...actor, tokenSHA256: await sha256Hex(token), expiresAt: new Date(expiresAt).toISOString() }
  const target = (await branchScope(bearer)).branches[0]
  if (!target) throw new Error("Missing checkout")
  const goal = await saveRepositoryGoal(actor, owner, runID, 0.798)
  const { record } = goal
  const intent = { objectiveID: runID, audience: "repository-broker", taskID: "edit", slot: target.slot, digest: await approvedTask(record) }
  const approved = { objectiveID: runID, actor, subjectID: owner.hash, operations: ["dispatch"] as ["dispatch"], audience: intent.audience,
    policyRevision: "one", expiresAt, budgetUSD: record.current.spendCeilingUSD, revoked: false }
  const current: RepositoryTurn = {
    key: target.key, turnID: "turn_" + crypto.randomUUID(),
    intent: { ...intent, operation: "dispatch", grantID: "slot" },
    snapshot: { budget: { reservedUSD: 0, requestedUSD: 0, spentUSD: 0 }, policyRevision: "one",
      parent: { ...approved, ...resource, id: "all" }, grant: { ...approved, ...intent, parentID: "all", id: "slot" } },
    authorization: new Request("https://fixture.invalid", { headers: { authorization: "Bearer " + token } }),
    repository: { ...target.selection, bindingID: crypto.randomUUID(), status: "bound", schemaVersion: 1, baseCommit: expectedBaseCommit },
  }
  const labels: Record<string, string> = {}
  const container = { running: false, inspect: async () => ({ image, labels }), interceptOutboundHttp: async () => {} }
  const host = (storage: DurableObjectStorage): RepositoryHost => ({
    storage, current: async () => current, container,
    env: { ...env, TENANCY: db, WORKSPACE_PINNED_STARTS: "true",
      PROVIDER_CHANNEL_MODES: "brokered-agent", BRANCH_MCP_GRANTS: JSON.stringify([bearer]) },
  })
  return { host, current, container, labels, goal, record, userID: owner.userID }
}

export async function boot(granted: Awaited<ReturnType<typeof grant>>, storage: DurableObjectStorage) {
  const { current, container, labels } = granted
  const host = granted.host(storage)
  const store = new ConversationStore(storage)
  const { repository, baseBranch, workingBranch, expectedBaseCommit, bindingID } = current.repository
  await store.selectWorkspaceRepository({ repository, baseBranch, workingBranch, expectedBaseCommit }, bindingID)
  expect(await store.acknowledgeWorkspaceRepository(current.repository)).toBe(true)
  const sessionID = "ses_" + crypto.randomUUID().replaceAll("-", "")
  const approval = await reviewRepository(host, { sessionID, userID: granted.userID, expectedRevision: granted.record.current.revision })
  const admitted = await admitRepository(host, approval)
  expect(admitted).toMatchObject({ created: true, turnID: current.turnID, sessionID })
  expect(await store.getTurn(admitted.turnID)).toMatchObject({ state: "running", sessionID })
  const intercept: Fetcher = {
    fetch: request => repositoryBrokerRequest(host, new Request(request)),
    connect() { throw new Error("Unexpected socket") },
  }
  const { startup, configure } = await prepareRepositoryBroker(host, image, intercept)
  expect(startup.enableInternet).toBe(false)
  Object.assign(labels, startup.labels)
  container.running = true
  current.generation = crypto.randomUUID()
  await confirmRepositoryBroker(host, Response.json({ ok: true, broker: "v1" }), Response.json({
    ok: true, opencodeGeneration: current.generation, workspaceRepository: current.repository, accountingPolicy: ACCOUNTING_POLICY_ID,
  }))
  const controls = new ConversationDeliveryControls({
    storage, store, withLock: task => task(), unavailable: async () => false,
    runtimeAvailable: () => false, admitting: () => false, queueLimit: 1,
    steer: async () => { throw new Error("Unexpected steer") },
    interrupt: async () => { throw new Error("Sender disconnected") },
    schedule: async () => {}, cancelAdmission: async () => {}, event: async () => {},
  })
  const cancel = async () => {
    const reply = await cancelTurn(controls, current.turnID)
    expect(reply.status).toBe(202)
    expect(await reply.json()).toMatchObject({ cancellation: { requested: true, settled: false, observedStop: false } })
  }
  return { host, token: configure.brokerToken, current, sessionID, cancel, store, record: granted.record, approval, userID: granted.userID }
}
