import type { VaultKeyValueStorage } from "@chester-hill-solutions/vault/core"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import type { AgentRef } from "./tenancy"
import { parseWorkspaceRepositoryURL } from "./workspace-repository"
import { GITHUB_TOKEN_KEY, accountVault, agentSettingsName, agentVaultWorkspace, settingsAgent } from "./vault"
import type { GithubCodeConnection } from "./agent-github-contract"

export const githubCodeStorePath = "/github/code"
export const githubCodeCredentialPath = "/github/code/credential"
export const githubCodeStoreURL = "https://settings" + githubCodeStorePath

const metadataKey = "github:code"
const revisionPattern = /^(?:initial|[a-f0-9-]{36})$/
const tokenPattern = /^[A-Za-z0-9_]{20,255}$/
const loginPattern = /^[a-z0-9][a-z0-9_-]{0,38}$/i

export interface GithubCodeStored {
  revision: string
  connection: { login: string; resource: string; verifiedAt: number } | null
  reviewEvidence: boolean
}

type StoreRequest = { expectedRevision: string; action: "put"; token: string; login: string; resource: string }
  | { expectedRevision: string; action: "delete" }
  | { expectedRevision: string; action: "evidence"; enabled: boolean }

function response(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "private, no-store" } })
}

/** Canonical owner/name used by the connection metadata and exact-repository use checks. */
export function githubCodeResource(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  try {
    const url = parseWorkspaceRepositoryURL(value.startsWith("https://") ? value : "https://github.com/" + value)
    const resource = url.slice("https://github.com/".length)
    return resource.includes("/") ? resource : undefined
  } catch { return undefined }
}

function validConnection(connection: unknown): connection is NonNullable<GithubCodeConnection["connection"]> {
  if (!connection || typeof connection !== "object" || Array.isArray(connection)) return false
  const value = connection as Record<string, unknown>
  if (Object.keys(value).length !== 3) return false
  const resource = githubCodeResource(value.resource)
  return typeof value.login === "string" && loginPattern.test(value.login) &&
    resource === value.resource && typeof value.verifiedAt === "number" &&
    Number.isSafeInteger(value.verifiedAt) && value.verifiedAt > 0
}

function storedReviewEvidence(record: Record<string, unknown>): boolean | null {
  const keys = Object.keys(record)
  const hasEvidence = Object.hasOwn(record, "reviewEvidence")
  if (![2, 3].includes(keys.length) || hasEvidence !== (keys.length === 3)) return null
  if (!hasEvidence) return false
  return typeof record.reviewEvidence === "boolean" ? record.reviewEvidence : null
}

export function parseGithubCodeConnection(value: unknown): GithubCodeConnection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const reviewEvidence = storedReviewEvidence(record)
  if (reviewEvidence === null || typeof record.revision !== "string" || !revisionPattern.test(record.revision)) return undefined
  if (record.connection === null) return { revision: record.revision, connection: null, reviewEvidence }
  if (!validConnection(record.connection)) return undefined
  return { revision: record.revision, connection: { ...record.connection }, reviewEvidence }
}

async function readCode(storage: Pick<VaultKeyValueStorage, "get">): Promise<GithubCodeStored> {
  const stored = parseGithubCodeConnection(await storage.get(metadataKey))
  return stored ?? { revision: "initial", connection: null, reviewEvidence: false }
}

function putRequest(record: Record<string, unknown>, expectedRevision: string): StoreRequest | undefined {
  if (Object.keys(record).length !== 5 || typeof record.token !== "string" || !tokenPattern.test(record.token)) return undefined
  if (typeof record.login !== "string" || !loginPattern.test(record.login)) return undefined
  const resource = githubCodeResource(record.resource)
  return resource && resource === record.resource
    ? { expectedRevision, action: "put", token: record.token, login: record.login, resource } : undefined
}

function evidenceRequest(record: Record<string, unknown>, expectedRevision: string): StoreRequest | undefined {
  if (record.action !== "evidence" || Object.keys(record).length !== 3 || typeof record.enabled !== "boolean") return undefined
  return { expectedRevision, action: "evidence", enabled: record.enabled }
}

function parseStoreRequest(value: unknown): StoreRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const expectedRevision = record.expectedRevision
  if (typeof expectedRevision !== "string" || !revisionPattern.test(expectedRevision)) return undefined
  if (record.action === "delete") return Object.keys(record).length === 2 ? { expectedRevision, action: "delete" } : undefined
  if (record.action === "evidence") return evidenceRequest(record, expectedRevision)
  return record.action === "put" ? putRequest(record, expectedRevision) : undefined
}

async function commit(request: Request, ctx: DurableObjectState, env: Env, agent: AgentRef) {
  const value = await readBoundedJsonResponse(new Response(request.body), 16 * 1024, 5000).catch(() => undefined)
  const command = parseStoreRequest(value)
  if (!command) return response({ error: "invalid GitHub code credential write" }, 400)
  const workspace = agentVaultWorkspace(agent)
  const result = await ctx.storage.transaction(async txn => {
    const vault = accountVault(env, txn)
    if (!vault) return response({ error: "vault unavailable" }, 503)
    const current = await readCode(txn)
    if (current.revision !== command.expectedRevision) return response({ error: "GitHub code connection changed." }, 409)
    if (command.action === "evidence") {
      if (!current.connection) return response({ error: "GitHub code connection changed." }, 409)
      const next: GithubCodeStored = { revision: crypto.randomUUID(), connection: current.connection, reviewEvidence: command.enabled }
      await txn.put(metadataKey, next)
      return response(next)
    }
    const connection = command.action === "put"
      ? { login: command.login, resource: command.resource, verifiedAt: Date.now() } : null
    if (command.action === "put") await vault.setSecret(workspace, GITHUB_TOKEN_KEY, command.token)
    else await vault.deleteSecret(workspace, GITHUB_TOKEN_KEY)
    const next: GithubCodeStored = { revision: crypto.randomUUID(), connection, reviewEvidence: false }
    await txn.put(metadataKey, next)
    return response(next)
  })
  return result
}

async function credential(request: Request, ctx: DurableObjectState, env: Env, agent: AgentRef) {
  const value = await readBoundedJsonResponse(new Response(request.body), 2048, 5000).catch(() => undefined)
  const repository = value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 1 ? githubCodeResource((value as Record<string, unknown>).repository) : undefined
  if (!repository) return response({ error: "invalid repository" }, 400)
  const stored = await readCode(ctx.storage)
  const unavailable = () => response({ error: "GitHub code credential is unavailable for this repository." }, 404)
  if (!stored.connection || stored.connection.resource !== repository) return unavailable()
  const vault = accountVault(env, ctx.storage)
  if (!vault) return response({ error: "vault unavailable" }, 503)
  const token = await vault.getSecret(agentVaultWorkspace(agent), GITHUB_TOKEN_KEY)
  return token ? response({ token }) : unavailable()
}

/** Internal route on one agent's Settings DO. There is no global fallback. */
export async function agentGithubCodeRoute(request: Request, ctx: DurableObjectState, env: Env): Promise<Response> {
  const agent = settingsAgent(ctx.id.name)
  if (!agent) return response({ error: "not found" }, 404)
  const path = new URL(request.url).pathname
  if (path === githubCodeStorePath && request.method === "GET") return response(await readCode(ctx.storage))
  if (path === githubCodeStorePath && request.method === "POST") return commit(request, ctx, env, agent)
  if (path === githubCodeCredentialPath && request.method === "POST") return credential(request, ctx, env, agent)
  return response({ error: "not found" }, 404)
}

/** Broker-side calls into the selected agent's Settings DO. */
export function agentGithubCodeSettings(env: Env, agent: AgentRef) {
  return env.SETTINGS.getByName(agentSettingsName(agent))
}

export async function readAgentGithubCode(env: Env, agent: AgentRef): Promise<GithubCodeConnection | undefined> {
  try {
    const response = await agentGithubCodeSettings(env, agent).fetch(githubCodeStoreURL)
    if (!response.ok) return undefined
    return parseGithubCodeConnection(await response.json())
  } catch { return undefined }
}

export async function writeAgentGithubCode(env: Env, agent: AgentRef, body: StoreRequest): Promise<Response> {
  return agentGithubCodeSettings(env, agent).fetch(githubCodeStoreURL, { method: "POST", body: JSON.stringify(body) })
}

export type { GithubCodeConnection }
