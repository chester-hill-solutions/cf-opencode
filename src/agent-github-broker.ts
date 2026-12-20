import { githubAccountLogin, inspectGitHubRepository } from "@chester-hill-solutions/credential-catalog"
import { createCredentialOperation, type Vault } from "@chester-hill-solutions/vault/core"
import {
  currentGithubAccess, githubBrokerPrefix, githubBrokerURL, githubCodeBrokerURL, githubRefusal, githubResponse, type GithubCommand, type GithubConnection,
} from "./agent-github"
import { githubConsentBrokerURL } from "./agent-credential-consent"
import { handleGithubCodeCommand } from "./agent-github-code-broker"
import { githubConsentMode } from "./github-consent-mode"
import { handleGithubConsentBroker, inspectGrant, type StoredGithubConnection } from "./agent-github-consent-broker"
import { beginGithubFlow, clearGithubFlow, finishGithubFlow, type GithubAppBinding } from "./agent-github-flow"
import { githubApp } from "./github-app"
import type { Env } from "./env"
import { logEvent } from "./log"
import type { AgentRef } from "./tenancy"
import { accountVault, agentVaultWorkspace, settingsAgent } from "./vault"

// This dedicated Settings instance has no raw read, write, checkout or export
// paths. Its identity is fixed by the verified agent before the body arrives.
const credentialRef = "connection.github"
const metadataKey = "github:metadata"
const stale = () => githubResponse(409, { error: "Reload the GitHub connection before continuing." })
const denied = () => githubResponse(403, { error: "GitHub access denied." })
const unavailable = () => githubResponse(503, { error: "GitHub connection unavailable." })

interface Broker {
  command: GithubCommand
  agent: AgentRef
  workspaceId: string
  storage: DurableObjectStorage
  env: Env
}

type Stored = StoredGithubConnection

async function metadata(storage: Pick<DurableObjectStorage, "get">): Promise<Stored> {
  return await storage.get<Stored>(metadataKey) ?? { revision: "initial", connection: null }
}

async function authorized({ env, agent, command }: Broker) {
  return currentGithubAccess(env, agent, command)
}

async function inspect(broker: Broker, vault: Vault, saved: Stored, resource: string) {
  const { revision } = saved
  const { workspaceId, storage, command: { authority } } = broker
  const request = { actorId: authority.userID, workspaceId, operation: "github.repository.inspect", credentialRef, resource, revision }
  const current = async () => {
    if (!await authorized(broker)) return false
    const stored = await metadata(storage)
    return stored.revision === revision && stored.connection?.resource === resource
  }
  const operation = createCredentialOperation({
    vault, grant: { ...request, expiresAt: authority.expiresAt }, authorize: current,
    audit: event => logEvent("github.connection.use", { ...event }),
    execute: secret => inspectGrant(broker.env, saved, secret),
  })
  const result = await operation(request)
  if (!result.ok) return result.reason === "denied" ? stale() : unavailable()
  if (!await current()) return stale()
  if (!result.value.ok) return githubRefusal(result.value.reason)
  return githubResponse(200, { revision, accessible: true })
}

/** Compare and mutate in one storage transaction. A disconnect leaves a new
 * revision, so a tab from before the first connection cannot resurrect it. */
type Change = { connection: GithubConnection["connection"]; token?: string; binding?: GithubAppBinding; digest?: string }

function connectionResponse(env: Env, { revision, connection }: GithubConnection) {
  const mode = githubConsentMode(env)
  return githubResponse(200, {
    revision, connection, app: githubApp(env),
    ...(mode !== "off" ? { inspectionApprovals: true } : {}),
    ...(mode === "paused" ? { inspectionPaused: true } : {}),
  })
}

async function commit(broker: Broker, expected: string, { connection, token, binding, digest }: Change) {
  const { env, storage, workspaceId } = broker
  if (!await authorized(broker)) return denied()
  const next = { revision: crypto.randomUUID(), connection }
  const changed = await storage.transaction(async txn => {
    const vault = accountVault(env, txn)
    if (!vault || (await metadata(txn)).revision !== expected) return false
    if (!await clearGithubFlow(txn, digest)) return false
    if (token) await vault.setSecret(workspaceId, credentialRef, token)
    else await vault.deleteSecret(workspaceId, credentialRef)
    await txn.put(metadataKey, { ...next, binding })
    return true
  })
  if (!changed) return stale()
  logEvent("github.connection.changed", { workspaceId, actorId: broker.command.authority.userID, revision: next.revision, connected: !!connection })
  return connectionResponse(env, next)
}

async function handle(broker: Broker) {
  const { env, storage, command: { action } } = broker
  if (!await authorized(broker)) return denied()
  const vault = accountVault(env, storage)
  if (!vault) return unavailable()
  const saved = await metadata(storage)
  const { revision } = saved
  if (action.method === "GET") return connectionResponse(env, saved)
  if (action.method === "CALLBACK") {
    const verified = await finishGithubFlow(broker, action, revision)
    return verified instanceof Response ? verified : commit(broker, revision, verified)
  }
  return mutate(broker, saved, vault)
}

function mutate(broker: Broker, saved: Stored, vault: Vault) {
  const { action } = broker.command
  const { revision, connection } = saved
  if (!("expectedRevision" in action)) return denied()
  if (action.method === "START") return beginGithubFlow(broker, action)
  if (action.expectedRevision !== revision) return stale()
  if (action.method === "PUT") return replace(broker, revision, action)
  if (!connection) return stale()
  if (action.method === "DELETE") return commit(broker, revision, { connection: null })
  if (action.method === "POST") return inspect(broker, vault, saved, connection.resource)
  return denied()
}

const BROKER_URLS = new Set([githubBrokerURL, githubCodeBrokerURL, githubConsentBrokerURL])

async function dispatchBroker(input: {
  request: Request
  ctx: DurableObjectState
  env: Env
  agent: AgentRef
  value: unknown
}): Promise<Response> {
  const { request, ctx, env, agent, value } = input
  const workspaceId = agentVaultWorkspace(agent)
  if (request.url === githubConsentBrokerURL) {
    return handleGithubConsentBroker({ env, agent, workspaceId, storage: ctx.storage, value })
  }
  const command = value as GithubCommand
  if (command.scope === "code") return handleGithubCodeCommand({ env, agent, workspaceId, command }, request.url)
  if (request.url !== githubBrokerURL) return denied()
  return handle({ env, storage: ctx.storage, agent, workspaceId, command })
}

export async function githubBroker(request: Request, ctx: DurableObjectState, env: Env): Promise<Response> {
  const agent = settingsAgent(ctx.id.name?.slice(githubBrokerPrefix.length))
  if (!agent || request.method !== "POST" || !BROKER_URLS.has(request.url)) return denied()
  try {
    return await dispatchBroker({ request, ctx, env, agent, value: await request.json() })
  } catch { return unavailable() }
}

async function replace(broker: Broker, revision: string, { token, resource }: Extract<GithubCommand["action"], { method: "PUT" }>) {
  const account = await githubAccountLogin(token)
  if (!account.ok) return githubRefusal(account.reason)
  if (!await authorized(broker) || (await metadata(broker.storage)).revision !== revision) return stale()
  const repository = await inspectGitHubRepository(token, resource)
  if (!repository.ok) return githubRefusal(repository.reason)
  return commit(broker, revision, { connection: { login: account.login, resource }, token })
}
