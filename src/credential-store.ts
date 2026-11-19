import type { Vault } from "@chester-hill-solutions/vault/core"
import type { Env } from "./env"
import { isRecord, readJsonObject } from "./api-json"
import { vaultOrErrorResponse } from "./vault-access"
import { workspaceID } from "./vault"
import {
  credentialGrants,
  publicCredential,
  validateCredentialInput,
  validateCredentialName,
  validateServiceName,
  type Credential,
  type PublicCredential,
  type WorkspacePolicy,
} from "./workspace-credentials"
import { parseAgentID } from "./agent-records"

export interface CredentialStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  list<T>(options: { prefix: string }): Promise<Map<string, T>>
}

type CredentialRouteOptions = {
  storage: CredentialStorage
  env: Pick<Env, "VAULT_MASTER_KEY" | "WORKSPACE_ID">
}

type StoredCredential = PublicCredential & { grantedTo: string[] }

const CREDENTIAL_PREFIX = "credential:"
const POLICY_KEY = "credential-policy"
const CREDENTIAL_LINK_PREFIX = "credential-link:"
const CREDENTIAL_LINK_TTL_MS = 10 * 60 * 1000

interface CredentialLink {
  name: string
  service: string
  baseUrl: string
  agent: string
  expiresAt: number
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

const readBody = readJsonObject

function currentPolicy(policy: WorkspacePolicy | undefined): WorkspacePolicy {
  return policy ?? { version: 1, agents: {} }
}

async function storedCredential(
  storage: CredentialStorage,
  name: string,
): Promise<Credential | undefined> {
  return storage.get<Credential>(`${CREDENTIAL_PREFIX}${name}`)
}

function withGrants(record: Credential, policy: WorkspacePolicy): StoredCredential {
  return { ...publicCredential(record), grantedTo: credentialGrants(policy, record.name) }
}

function vaultFor(options: CredentialRouteOptions): Vault | Response {
  return vaultOrErrorResponse(options.env, options.storage)
}

function credentialFailure(status: number, code: string): Response {
  return json({ code }, status)
}

async function listCredentials(storage: CredentialStorage): Promise<Response> {
  const [records, savedPolicy] = await Promise.all([
    storage.list<Credential>({ prefix: CREDENTIAL_PREFIX }),
    storage.get<WorkspacePolicy>(POLICY_KEY),
  ])
  const policy = currentPolicy(savedPolicy)
  const credentials = [...records.values()]
    .map((record) => withGrants(record, policy))
    .sort((left, right) => left.name.localeCompare(right.name))
  return json({ credentials })
}

/** The named record and the policy that grants it, or the refusal to return. */
async function readCredential(
  storage: CredentialStorage,
  request: Request,
): Promise<{ record: Credential; policy: WorkspacePolicy } | Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  if (!validateCredentialName(body.name)) return credentialFailure(404, "UNKNOWN_CREDENTIAL")
  const record = await storedCredential(storage, body.name)
  if (!record) return credentialFailure(404, "UNKNOWN_CREDENTIAL")
  return { record, policy: currentPolicy(await storage.get<WorkspacePolicy>(POLICY_KEY)) }
}

async function getCredential(storage: CredentialStorage, request: Request): Promise<Response> {
  const found = await readCredential(storage, request)
  return found instanceof Response ? found : json({ credential: withGrants(found.record, found.policy) })
}

async function putCredential(
  request: Request,
  options: CredentialRouteOptions,
): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  if (!isRecord(body.credential) || !validateCredentialName(body.credential.name) ||
    typeof body.secret !== "string" || body.secret.length === 0) {
    return credentialFailure(400, "INVALID_CREDENTIAL")
  }
  const key = `${CREDENTIAL_PREFIX}${body.credential.name}`
  if (await options.storage.get<Credential>(key)) return credentialFailure(409, "CREDENTIAL_EXISTS")
  const result = validateCredentialInput(body.credential, { existing: [], now: Date.now() })
  if (!result.ok) return credentialFailure(400, "INVALID_CREDENTIAL")
  const vault = vaultFor(options)
  if (vault instanceof Response) return vault
  return storeNewCredential(options, vault, result.value, body.secret)
}

async function storeNewCredential(
  options: CredentialRouteOptions,
  vault: Vault,
  credential: Credential,
  secret: string,
): Promise<Response> {
  const key = `${CREDENTIAL_PREFIX}${credential.name}`
  try {
    await vault.setSecret(workspaceID(options.env), key, secret)
    await options.storage.put(key, credential)
    const policy = currentPolicy(await options.storage.get<WorkspacePolicy>(POLICY_KEY))
    return json({ credential: withGrants(credential, policy) }, 201)
  } catch {
    try {
      await vault.deleteSecret(workspaceID(options.env), key)
    } catch {
      // The metadata write still fails closed; no request value is returned.
    }
    return credentialFailure(503, "CREDENTIAL_STORE_FAILED")
  }
}

async function rotateCredential(
  request: Request,
  options: CredentialRouteOptions,
): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  if (typeof body.name !== "string" || typeof body.secret !== "string" || body.secret.length === 0) {
    return credentialFailure(400, "INVALID_CREDENTIAL")
  }
  const record = validateCredentialName(body.name)
    ? await storedCredential(options.storage, body.name)
    : undefined
  if (!record) return credentialFailure(404, "UNKNOWN_CREDENTIAL")
  const vault = vaultFor(options)
  if (vault instanceof Response) return vault
  const next = { ...record, version: record.version + 1, updatedAt: Date.now() }
  try {
    await vault.setSecret(workspaceID(options.env), `${CREDENTIAL_PREFIX}${record.name}`, body.secret)
    await options.storage.put(`${CREDENTIAL_PREFIX}${record.name}`, next)
    const policy = currentPolicy(await options.storage.get<WorkspacePolicy>(POLICY_KEY))
    return json({ credential: withGrants(next, policy) })
  } catch {
    return credentialFailure(503, "CREDENTIAL_STORE_FAILED")
  }
}

async function deleteCredential(
  request: Request,
  options: CredentialRouteOptions,
): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  if (!validateCredentialName(body.name)) return credentialFailure(404, "UNKNOWN_CREDENTIAL")
  const record = await storedCredential(options.storage, body.name)
  if (!record) return credentialFailure(404, "UNKNOWN_CREDENTIAL")
  const policy = currentPolicy(await options.storage.get<WorkspacePolicy>(POLICY_KEY))
  const agents = credentialGrants(policy, record.name)
  if (agents.length && body.cascade !== true) return json({ code: "CREDENTIAL_IN_USE", agents }, 409)
  const vault = vaultFor(options)
  if (vault instanceof Response) return vault
  return deleteStoredCredential(options, vault, { record, policy, cascade: body.cascade === true })
}

async function deleteStoredCredential(
  options: CredentialRouteOptions,
  vault: Vault,
  deletion: { record: Credential; policy: WorkspacePolicy; cascade: boolean },
): Promise<Response> {
  const { record, policy, cascade } = deletion
  try {
    if (cascade) {
      const agents = Object.fromEntries(Object.entries(policy.agents).map(([agent, grant]) => [
        agent,
        { credentials: grant.credentials.filter((name) => name !== record.name) },
      ]))
      await options.storage.put(POLICY_KEY, { version: policy.version + 1, agents })
    }
    await vault.deleteSecret(workspaceID(options.env), `${CREDENTIAL_PREFIX}${record.name}`)
    await options.storage.delete(`${CREDENTIAL_PREFIX}${record.name}`)
    return json({ ok: true })
  } catch {
    return credentialFailure(503, "CREDENTIAL_STORE_FAILED")
  }
}

async function verifyCredential(storage: CredentialStorage, request: Request): Promise<Response> {
  const found = await readCredential(storage, request)
  return found instanceof Response
    ? found
    : json({ credential: withGrants(found.record, found.policy), probed: false })
}

async function getPolicy(storage: CredentialStorage): Promise<Response> {
  return json({ policy: currentPolicy(await storage.get<WorkspacePolicy>(POLICY_KEY)) })
}

async function putPolicy(storage: CredentialStorage, request: Request): Promise<Response> {
  const body = await readBody(request)
  if (body instanceof Response) return body
  const current = currentPolicy(await storage.get<WorkspacePolicy>(POLICY_KEY))
  if (body.expectedVersion !== current.version) {
    return json({ code: "POLICY_CONFLICT", policy: current }, 409)
  }
  if (!isRecord(body.policy) || !isRecord(body.policy.agents)) {
    return json({ code: "INVALID_POLICY" }, 400)
  }
  const policy: WorkspacePolicy = {
    version: current.version + 1,
    agents: body.policy.agents as WorkspacePolicy["agents"],
  }
  await storage.put(POLICY_KEY, policy)
  return json({ policy })
}

async function credentialLinkBody(request: Request): Promise<Record<string, unknown> | Response> {
  const body = await readBody(request)
  return body instanceof Response ? body : body
}

async function createCredentialLink(
  request: Request,
  storage: CredentialStorage,
): Promise<Response> {
  const body = await credentialLinkBody(request)
  if (body instanceof Response) return body
  const validated = validateCredentialInput(
    { name: body.name, service: body.service, baseUrl: body.baseUrl },
    { existing: [], now: Date.now() },
  )
  const agent = parseAgentID(body.agent)
  if (!validated.ok || !agent.ok || !validateServiceName(body.service)) {
    return credentialFailure(400, "INVALID_CREDENTIAL_LINK")
  }
  const now = Date.now()
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
  const expiresAt = now + CREDENTIAL_LINK_TTL_MS
  const record: CredentialLink = {
    name: validated.value.name,
    service: validated.value.service,
    baseUrl: validated.value.baseUrl,
    agent: agent.value,
    expiresAt,
  }
  await pruneExpiredLinks(storage, now)
  await storage.put(`${CREDENTIAL_LINK_PREFIX}${await tokenDigest(token)}`, record)
  return json({ token, expiresAt }, 201)
}

/**
 * Links are short-lived and single-use, but one that is never opened would sit
 * in storage forever. Creating a link is the natural, bounded moment to sweep.
 */
async function pruneExpiredLinks(storage: CredentialStorage, now: number): Promise<void> {
  const links = await storage.list<CredentialLink>({ prefix: CREDENTIAL_LINK_PREFIX })
  // Deletes are independent keys, so one round trip is safe and bounded.
  await Promise.all([...links]
    .filter(([, record]) => record.expiresAt <= now)
    .map(([key]) => storage.delete(key)))
}

async function tokenDigest(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function readCredentialLink(
  request: Request,
  storage: CredentialStorage,
  consume: boolean,
): Promise<Response> {
  const body = await credentialLinkBody(request)
  if (body instanceof Response) return body
  if (typeof body.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.token)) {
    return credentialFailure(404, "UNKNOWN_LINK")
  }
  const key = `${CREDENTIAL_LINK_PREFIX}${await tokenDigest(body.token)}`
  const record = await storage.get<CredentialLink>(key)
  if (!record) return credentialFailure(404, "UNKNOWN_LINK")
  if (consume) await storage.delete(key)
  if (record.expiresAt <= Date.now()) return credentialFailure(410, "EXPIRED_LINK")
  return consume
    ? json({ name: record.name, service: record.service, baseUrl: record.baseUrl, agent: record.agent })
    : json({ name: record.name, service: record.service, expiresAt: record.expiresAt })
}

async function credentialLinkRoute(
  request: Request,
  storage: CredentialStorage,
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname === "/credential-link/create" && request.method === "POST") {
    return createCredentialLink(request, storage)
  }
  if (pathname === "/credential-link/peek" && request.method === "POST") {
    return readCredentialLink(request, storage, false)
  }
  if (pathname === "/credential-link/consume" && request.method === "POST") {
    return readCredentialLink(request, storage, true)
  }
  return undefined
}

async function credentialPostReadRoute(
  request: Request,
  storage: CredentialStorage,
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname === "/credentials/get") return getCredential(storage, request)
  if (pathname === "/credentials/verify") return verifyCredential(storage, request)
  return undefined
}

async function credentialPostWriteRoute(
  request: Request,
  options: CredentialRouteOptions,
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname === "/credentials/put" && request.method === "POST") return putCredential(request, options)
  if (pathname === "/credentials/rotate" && request.method === "POST") return rotateCredential(request, options)
  if (pathname === "/credentials/delete" && request.method === "POST") return deleteCredential(request, options)
  return undefined
}

async function credentialsRoute(
  request: Request,
  options: CredentialRouteOptions,
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname === "/credentials" && request.method === "GET") return listCredentials(options.storage)
  if (request.method !== "POST") return undefined
  const readResponse = await credentialPostReadRoute(request, options.storage)
  return readResponse ?? credentialPostWriteRoute(request, options)
}

async function policyRoute(request: Request, storage: CredentialStorage): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname === "/policy" && request.method === "GET") return getPolicy(storage)
  if (pathname === "/policy" && request.method === "POST") return putPolicy(storage, request)
  return undefined
}

export async function credentialStoreRoute(
  request: Request,
  options: CredentialRouteOptions,
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url)
  if (pathname.startsWith("/credential-link/")) {
    return credentialLinkRoute(request, options.storage)
  }
  if (pathname.startsWith("/credentials")) return credentialsRoute(request, options)
  if (pathname === "/policy") return policyRoute(request, options.storage)
  return undefined
}
