import { githubAccountLogin } from "@chester-hill-solutions/credential-catalog"
import { currentGithubAccess, githubResponse, type GithubCommand } from "./agent-github"
import { bytesToHex, constantTimeEqual, sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { githubApp, githubAppAuthorize, githubAppExchange, githubAppSelected } from "./github-app"
import type { AgentRef } from "./tenancy"

const pendingKey = "github:pending"
const metadataKey = "github:metadata"
const lifetime = 5 * 60_000
type Pending = { digest: string; resource: string; revision: string; expiresAt: number; used: boolean }
type Broker = { env: Env; agent: AgentRef; command: GithubCommand; storage: DurableObjectStorage }
type Start = Extract<GithubCommand["action"], { method: "START" }>
type Callback = Extract<GithubCommand["action"], { method: "CALLBACK" }>
export type GithubAppBinding = { installationID: number; repositoryID: number; appID: string }
const stale = () => githubResponse(409, { error: "Authorization changed." })
const unavailable = () => githubResponse(503, { error: "GitHub App unavailable." })

/** Challenge and PKCE verifier never go to storage. The single pending
 * slot is agent-local and session-bound. Starting over supersedes it. */
async function proof({ env, agent, command: { authority } }: Broker, state: string) {
  const { userID, sessionID, agentScope } = authority
  const digest = await sha256Hex(JSON.stringify(["github-connect-v1", state, agent.tenantID, agent.agentID,
    userID, sessionID, agentScope, env.APP_ORIGIN, env.GITHUB_APP_ID, env.GITHUB_APP_CLIENT_ID]))
  const verifier = await sha256Hex(JSON.stringify(["github-pkce-v1", env.GITHUB_APP_CLIENT_SECRET, digest]))
  return { digest, verifier }
}

export async function beginGithubFlow(broker: Broker, { resource, expectedRevision }: Start) {
  const { env, storage } = broker
  if (!githubApp(env)) return unavailable()
  const state = bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
  const { digest, verifier } = await proof(broker, state)
  const created = await storage.transaction(async txn => {
    const stored = await txn.get<{ revision: string }>(metadataKey)
    if ((stored?.revision ?? "initial") !== expectedRevision) return false
    await txn.put(pendingKey, {
      digest, resource, revision: expectedRevision, expiresAt: Date.now() + lifetime, used: false,
    } satisfies Pending)
    return true
  })
  if (!created) return stale()
  return githubResponse(200, { url: await githubAppAuthorize(env, state, verifier) })
}

async function consume(storage: DurableObjectStorage, digest: string, revision: string) {
  return storage.transaction(async txn => {
    const pending = await txn.get<Pending>(pendingKey)
    if (!pending || pending.used || !constantTimeEqual(pending.digest, digest) ||
        pending.revision !== revision || pending.expiresAt <= Date.now()) return
    await txn.put(pendingKey, { ...pending, used: true })
    return pending
  })
}

async function active(broker: Broker, digest: string) {
  const pending = await broker.storage.get<Pending>(pendingKey)
  return pending?.used && pending.digest === digest && pending.expiresAt > Date.now() &&
    currentGithubAccess(broker.env, broker.agent, broker.command)
}

/** The final mutation and the challenge fence share one transaction. Manual
 * replacement or disconnect invalidate any outstanding exchange as well. */
export async function clearGithubFlow(txn: DurableObjectTransaction, digest?: string) {
  if (digest) {
    const pending = await txn.get<Pending>(pendingKey)
    if (!pending?.used || pending.digest !== digest || pending.expiresAt <= Date.now()) return false
  }
  await txn.delete(pendingKey)
  return true
}

export async function finishGithubFlow(broker: Broker, { state, code, cancelled }: Callback, revision: string) {
  const { env, storage } = broker
  if (!githubApp(env) || !env.GITHUB_APP_ID) return unavailable()
  const { digest, verifier } = await proof(broker, state)
  const pending = await consume(storage, digest, revision)
  if (!pending) return stale()
  if (!code) return new Response(null, { status: cancelled ? 204 : 422 })
  const credential = await githubAppExchange(env, code, verifier)
  if (!credential) return githubResponse(422, { error: "Authorization failed." })
  if (!await active(broker, digest)) return stale()
  return select(broker, credential, pending, env.GITHUB_APP_ID)
}

async function select(broker: Broker, credential: { token: string; expiresAt: number }, { digest, resource }: Pending, appID: string) {
  const { token, expiresAt } = credential
  const account = await githubAccountLogin(token)
  if (!account.ok) return githubResponse(422, { error: "Account verification failed." })
  if (!await active(broker, digest)) return stale()
  const binding = await githubAppSelected(broker.env, token, resource)
  if (!binding || expiresAt <= Date.now()) return githubResponse(424, { error: "Repository not selected." })
  return { connection: { login: account.login, resource, expiresAt }, token, digest, binding: { ...binding, appID } }
}
