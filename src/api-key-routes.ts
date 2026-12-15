/**
 * Tenant API-key management: /api/tenants/:tenantID/keys
 *
 * Callers: the operator token, a bound owner session, or a tenant-scoped
 * tenant key carrying keys:manage. Every minted/rotated/revoked key must be a
 * subset of the caller's scope and capabilities (enforced by src/api-keys.ts).
 * The plaintext token is returned exactly once from create/rotate.
 */

import {
  API_KEY_CAPABILITIES,
  ApiKeyError,
  apiKeyScope,
  asApiKeysDatabase,
  capabilitiesCover,
  createApiKey,
  getApiKey,
  hasCapability,
  listApiKeys,
  revokeApiKey,
  rotateApiKey,
  scopeCovers,
  type ApiKeyCapability,
  type ApiKeyCreator,
  type ApiKeyRecord,
  type ApiKeyScope,
  type ApiKeyScopeKind,
  type ApiKeysDatabase,
} from "./api-keys"
import { authenticateRequest, type AuthActor, type ApiAuthEnv } from "./auth-session"
import { parseObjectJson } from "./http-json"
import { requireTenantRole, validTenantID, type TenancyDatabase } from "./tenancy"

export interface TenantKeysEnv extends ApiAuthEnv {
  TENANCY?: TenancyDatabase
}

const headers = { "cache-control": "private, no-store" }
const KEY_PATH = /^\/api\/tenants\/([^/]+)\/keys(?:\/([^/]+)(?:\/(rotate|revoke))?)?\/?$/

const keyErrorStatus: Record<string, number> = {
  invalid_actor: 400,
  invalid_scope: 400,
  invalid_capabilities: 400,
  invalid_name: 400,
  invalid_expiry: 400,
  missing_capability: 403,
  scope_exceeded: 403,
  capability_exceeded: 403,
  ownership_unavailable: 404,
  key_revoked: 409,
}

function errorResponse(status: number, error: string, code?: string): Response {
  return Response.json({ error, ...(code ? { code } : {}) }, { status, headers })
}

function apiKeyErrorResponse(error: unknown, fallback: string): Response {
  if (error instanceof ApiKeyError) {
    return errorResponse(keyErrorStatus[error.code] ?? 400, fallback, error.code)
  }
  return errorResponse(503, fallback, "api_keys_unavailable")
}

export function apiKeyView(record: ApiKeyRecord) {
  return {
    id: record.id,
    tokenPrefix: record.tokenPrefix,
    tenantID: record.tenantID,
    agentID: record.agentID,
    scopeKind: record.scopeKind,
    slackTeamID: record.slackTeamID,
    channelID: record.channelID,
    capabilities: record.capabilities,
    name: record.name,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    revokedBy: record.revokedBy,
    rotatedFrom: record.rotatedFrom,
    lastUsedAt: record.lastUsedAt,
  }
}

function fullTenantScope(tenantID: string): ApiKeyScope {
  return { kind: "tenant", tenantID, agentID: null, slackTeamID: null, channelID: null }
}

interface KeyManagementCaller {
  creator: ApiKeyCreator
  operator: boolean
}

async function authorizeKeysCaller(
  env: TenantKeysEnv,
  tenantID: string,
  actor: AuthActor,
): Promise<KeyManagementCaller | Response> {
  if (actor.kind === "operator") return operatorCaller(tenantID)
  if (actor.kind === "session") return sessionCaller(env, tenantID, actor)
  return apiKeyCaller(tenantID, actor)
}

function operatorCaller(tenantID: string): KeyManagementCaller {
  return {
    operator: true,
    creator: {
      actorID: "operator",
      scope: fullTenantScope(tenantID),
      capabilities: [...API_KEY_CAPABILITIES],
    },
  }
}

async function sessionCaller(
  env: TenantKeysEnv,
  tenantID: string,
  actor: Extract<AuthActor, { kind: "session" }>,
): Promise<KeyManagementCaller | Response> {
  const role = await requireTenantRole(env, { kind: "session", userID: actor.userID }, tenantID, "owner")
  if (role) return role
  return {
    operator: true,
    creator: {
      actorID: `owner:${actor.userID}`.slice(0, 128),
      scope: fullTenantScope(tenantID),
      capabilities: [...API_KEY_CAPABILITIES],
    },
  }
}

function apiKeyCaller(tenantID: string, actor: Extract<AuthActor, { kind: "apiKey" }>): KeyManagementCaller | Response {
  const { apiKey, principal } = actor
  if (apiKey.tenantID !== tenantID || principal.scope.tenantID !== tenantID) {
    return errorResponse(403, "key tenant does not match the requested tenant", "scope_exceeded")
  }
  if (principal.scope.kind !== "tenant") {
    return errorResponse(403, "tenant-scoped keys:manage is required to manage keys", "scope_exceeded")
  }
  if (!hasCapability(principal, "keys:manage")) {
    return errorResponse(403, "API key lacks the keys:manage capability", "insufficient_capability")
  }
  return {
    operator: false,
    creator: {
      actorID: `key:${apiKey.id}`,
      scope: principal.scope,
      capabilities: principal.capabilities,
    },
  }
}

function creatorCovers(caller: KeyManagementCaller, record: ApiKeyRecord): boolean {
  if (caller.operator) return true
  const scope = caller.creator.scope
  const target = apiKeyScope(record)
  return scope.tenantID === target.tenantID && scopeCovers(scope, target) &&
    capabilitiesCover(caller.creator.capabilities, record.capabilities)
}

function stringOrNull(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  return typeof value === "string" ? value : undefined
}

interface ScopeInput {
  kind: unknown
  tenantID?: unknown
  agentID?: unknown
  slackTeamID?: unknown
  channelID?: unknown
}

function scopeSource(body: Record<string, unknown>): ScopeInput | Response {
  const nested = body.scope
  if (nested === undefined) {
    return {
      kind: body.scopeKind ?? body.kind,
      tenantID: body.tenantID,
      agentID: body.agentID,
      slackTeamID: body.slackTeamID,
      channelID: body.channelID,
    }
  }
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) {
    return errorResponse(400, "scope must be an object", "invalid_scope")
  }
  return nested as ScopeInput
}

function scopeFromBody(body: Record<string, unknown>, tenantID: string): ApiKeyScope | Response {
  const source = scopeSource(body)
  if (source instanceof Response) return source
  if (source.tenantID !== undefined && source.tenantID !== null && source.tenantID !== tenantID) {
    return errorResponse(403, "key scope tenant must match the route tenant", "scope_exceeded")
  }
  if (typeof source.kind !== "string" || !["tenant", "agent", "channel"].includes(source.kind)) {
    return errorResponse(400, "scope.kind must be tenant, agent or channel", "invalid_scope")
  }
  const agentID = stringOrNull(source.agentID)
  const slackTeamID = stringOrNull(source.slackTeamID)
  const channelID = stringOrNull(source.channelID)
  if (agentID === undefined || slackTeamID === undefined || channelID === undefined) {
    return errorResponse(400, "scope fields must be strings or null", "invalid_scope")
  }
  return { kind: source.kind as ApiKeyScopeKind, tenantID, agentID, slackTeamID, channelID }
}

function expiresAtInput(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value === "number" && Number.isSafeInteger(value)) return value
  if (typeof value !== "string") return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

async function optionalObjectJson(request: Request): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  if (request.body === null) return { ok: true, value: {} }
  const parsed = await parseObjectJson(request)
  return parsed.ok ? parsed : { ok: false, response: errorResponse(400, parsed.error, "invalid_request") }
}

interface KeyRouteTarget {
  tenantID: string
  action: "collection" | "get" | "rotate" | "revoke"
  keyID?: string
}

function decodedPathID(raw: string | undefined): string | Response | undefined {
  if (raw === undefined) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return errorResponse(400, "invalid key id", "invalid_request")
  }
}

function targetFor(url: URL): KeyRouteTarget | Response | undefined {
  const match = KEY_PATH.exec(url.pathname)
  if (!match) return undefined
  let tenantID: string
  try { tenantID = decodeURIComponent(match[1] ?? "") } catch { return errorResponse(400, "invalid tenant id", "invalid_scope") }
  if (!validTenantID(tenantID)) return errorResponse(400, "invalid tenant id", "invalid_scope")
  const keyID = decodedPathID(match[2])
  if (keyID instanceof Response) return keyID
  if (keyID === undefined) return { tenantID, action: "collection" }
  const action = match[3]
  if (action === "rotate" || action === "revoke") return { tenantID, action, keyID }
  if (action !== undefined) return errorResponse(404, "not found")
  return { tenantID, action: "get", keyID }
}

interface KeyActionContext {
  request: Request
  env: TenantKeysEnv
  db: TenancyDatabase
  keysDb: ApiKeysDatabase
  target: KeyRouteTarget
  caller: KeyManagementCaller
}

/** Handle /api/tenants/:tenantID/keys routes, or undefined for other paths. */
export async function tenantKeysRoute(request: Request, env: TenantKeysEnv, url: URL): Promise<Response | undefined> {
  const target = targetFor(url)
  if (target === undefined) return undefined
  if (target instanceof Response) return target
  const auth = await authenticateRequest(request, env, { tenantID: target.tenantID })
  if (!auth.ok) return auth.response
  const caller = await authorizeKeysCaller(env, target.tenantID, auth.actor)
  if (caller instanceof Response) return caller
  const db = env.TENANCY
  if (!db) return errorResponse(503, "tenancy database is not configured", "api_keys_unavailable")
  try {
    return await keysAction({ request, env, db, keysDb: asApiKeysDatabase(db), target, caller })
  } catch (error) {
    return apiKeyErrorResponse(error, "API key operation failed")
  }
}

async function keysAction(context: KeyActionContext): Promise<Response> {
  switch (context.target.action) {
    case "collection": return keysCollection(context)
    case "get": return context.request.method === "DELETE" ? revokeKeyResponse(context) : keyViewResponse(context)
    case "rotate": return rotateKeyResponse(context)
    case "revoke": return revokeKeyResponse(context)
  }
}

async function keyViewResponse(context: KeyActionContext): Promise<Response> {
  if (context.request.method !== "GET") return methodNotAllowed("GET, DELETE")
  const { keysDb, target, caller } = context
  const record = target.keyID ? await getApiKey(keysDb, target.tenantID, target.keyID) : null
  if (!record || !creatorCovers(caller, record)) return errorResponse(404, "not found", "key_not_found")
  return Response.json({ apiKey: apiKeyView(record) }, { headers })
}

async function authorizeExistingKey(context: KeyActionContext): Promise<ApiKeyRecord | Response> {
  const { keysDb, target, caller } = context
  if (!target.keyID) return errorResponse(404, "not found", "key_not_found")
  const existing = await getApiKey(keysDb, target.tenantID, target.keyID)
  if (!existing) return errorResponse(404, "not found", "key_not_found")
  if (!creatorCovers(caller, existing)) {
    return errorResponse(403, "key is outside the caller's scope or capabilities", "scope_exceeded")
  }
  return existing
}

async function rotateKeyResponse(context: KeyActionContext): Promise<Response> {
  const { request, keysDb, target, caller } = context
  if (request.method !== "POST") return methodNotAllowed("POST")
  const body = await optionalObjectJson(request)
  if (!body.ok) return body.response
  if (Object.keys(body.value).some(key => key !== "expiresAt")) {
    return errorResponse(400, "only expiresAt may be supplied when rotating a key", "invalid_request")
  }
  const expiresAt = expiresAtInput(body.value.expiresAt)
  if (expiresAt === undefined) return errorResponse(400, "expiresAt must be an ISO date or epoch milliseconds", "invalid_expiry")
  const existing = await authorizeExistingKey(context)
  if (existing instanceof Response) return existing
  const rotated = await rotateApiKey(keysDb, caller.creator, {
    tenantID: target.tenantID, id: existing.id, ...(body.value.expiresAt === undefined ? {} : { expiresAt }),
  })
  if (!rotated) return errorResponse(404, "not found", "key_not_found")
  return Response.json({ apiKey: apiKeyView(rotated.apiKey), token: rotated.token }, { status: 200, headers })
}

async function revokeKeyResponse(context: KeyActionContext): Promise<Response> {
  const { request, keysDb, target, caller } = context
  if (request.method !== "POST" && request.method !== "DELETE") return methodNotAllowed("POST, DELETE")
  const existing = await authorizeExistingKey(context)
  if (existing instanceof Response) return existing
  const revoked = await revokeApiKey(keysDb, caller.creator, { tenantID: target.tenantID, id: existing.id })
  if (!revoked) return errorResponse(404, "not found", "key_not_found")
  return Response.json({ apiKey: apiKeyView(revoked) }, { headers })
}

async function keysCollection(context: KeyActionContext): Promise<Response> {
  const { request } = context
  if (request.method === "GET") return listKeysResponse(context)
  if (request.method !== "POST") return methodNotAllowed("GET, POST")
  return createKeyResponse(context)
}

async function listKeysResponse({ request, keysDb, target, caller }: KeyActionContext): Promise<Response> {
  const url = new URL(request.url)
  const agentID = url.searchParams.get("agentID") ?? undefined
  if (agentID !== undefined && !validTenantID(agentID)) {
    return errorResponse(400, "invalid agentID", "invalid_scope")
  }
  const includeRevoked = url.searchParams.get("includeRevoked") === "true" || url.searchParams.get("includeRevoked") === "1"
  const listed = await listApiKeys(keysDb, { tenantID: target.tenantID, ...(agentID ? { agentID } : {}), includeRevoked })
  const visible = listed.filter(record => creatorCovers(caller, record))
  return Response.json({ keys: visible.map(apiKeyView) }, { headers })
}

const DEFAULT_CREATED_CAPABILITIES: readonly ApiKeyCapability[] = [
  "conversations:read", "conversations:submit", "conversations:control", "usage:read",
]

async function createKeyResponse({ request, keysDb, target, caller }: KeyActionContext): Promise<Response> {
  const parsed = await parseObjectJson(request)
  if (!parsed.ok) return errorResponse(400, parsed.error, "invalid_request")
  const body = parsed.value
  const scope = scopeFromBody(body, target.tenantID)
  if (scope instanceof Response) return scope
  const expiresAt = expiresAtInput(body.expiresAt)
  if (expiresAt === undefined) return errorResponse(400, "expiresAt must be an ISO date or epoch milliseconds", "invalid_expiry")
  const capabilities = body.capabilities === undefined ? DEFAULT_CREATED_CAPABILITIES : body.capabilities
  if (!Array.isArray(capabilities)) {
    return errorResponse(400, "capabilities must be a non-empty array", "invalid_capabilities")
  }
  const created = await createApiKey(keysDb, caller.creator, {
    name: typeof body.name === "string" ? body.name : "",
    scope,
    capabilities: capabilities as ApiKeyCapability[],
    expiresAt,
  })
  return Response.json({ apiKey: apiKeyView(created.apiKey), token: created.token }, { status: 201, headers })
}

function methodNotAllowed(allow: string): Response {
  return new Response("method not allowed", { status: 405, headers: { allow } })
}
