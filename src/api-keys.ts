/**
 * R1-6 API keys: pure storage and validation core.
 *
 * Tokens have the form `ska_v1_<kid>_<secret>`: a public 96-bit key id and a
 * 256-bit random base64url secret. Only the SHA-256 digest of the full token
 * is persisted; the plaintext is returned once by create/rotate and never
 * stored or logged. Authentication reads the live row on every call (no
 * positive cache) and re-checks tenant, agent and channel-binding ownership.
 *
 * This module owns no routes, cookies or env bindings: R1-6b wires it into
 * request authentication and tenant-key management.
 */

import { fromBase64Url, toBase64Url } from "@chester-hill-solutions/encoding"
import { bytesToHex, constantTimeEqual, sha256Hex } from "./control-auth"
import {
  changedRows,
  validTenantID,
  type TenancyBoundStatement,
  type TenancyDatabase,
} from "./tenancy"

export const API_KEY_CAPABILITIES = [
  "conversations:read",
  "conversations:submit",
  "conversations:control",
  "settings:write",
  "usage:read",
  "keys:manage",
] as const
export type ApiKeyCapability = (typeof API_KEY_CAPABILITIES)[number]
const CAPABILITY_SET: ReadonlySet<string> = new Set(API_KEY_CAPABILITIES)

export const API_KEY_SCOPE_KINDS = ["tenant", "agent", "channel"] as const
export type ApiKeyScopeKind = (typeof API_KEY_SCOPE_KINDS)[number]

export const API_KEY_TOKEN_VERSION = "ska_v1"
export const API_KEY_LAST_USED_THROTTLE_MS = 60_000

const API_KEY_ID_PATTERN = /^[0-9a-f]{24}$/
const API_KEY_TOKEN_PATTERN = /^ska_v1_([0-9a-f]{24})_([A-Za-z0-9_-]{43})$/
const SLACK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const ACTOR_PATTERN = /^[A-Za-z0-9:_.@/-]{1,128}$/
const TOKEN_PREFIX_LENGTH = 16
const KEY_ID_BYTES = 12
const SECRET_BYTES = 32

const API_KEY_COLUMNS =
  "id, token_sha256, token_prefix, tenant_id, agent_id, scope_kind, slack_team_id, channel_id, " +
  "capabilities, name, created_by, created_at, expires_at, revoked_at, revoked_by, rotated_from, last_used_at"

const INSERT_KEY_COLUMNS =
  "INSERT INTO api_keys (id, token_sha256, token_prefix, tenant_id, agent_id, scope_kind, " +
  "slack_team_id, channel_id, capabilities, name, created_by, created_at, expires_at, rotated_from) "
const INSERT_KEY_VALUES = "?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14"
const INSERT_KEY_SQL = `${INSERT_KEY_COLUMNS}VALUES (${INSERT_KEY_VALUES})`
const ROTATE_INSERT_SQL = `${INSERT_KEY_COLUMNS}SELECT ${INSERT_KEY_VALUES} WHERE changes() = 1`

export interface ApiKeysDatabase extends TenancyDatabase {
  batch(statements: TenancyBoundStatement[]): Promise<readonly unknown[]>
}

/** Narrow the bound D1 surface without an unsafe double cast. */
export function asApiKeysDatabase(db: TenancyDatabase): ApiKeysDatabase {
  const candidate: Partial<ApiKeysDatabase> = db
  if (typeof candidate.batch !== "function") {
    throw new Error("API key storage does not support atomic batches")
  }
  return candidate as ApiKeysDatabase
}

export interface ApiKeyScope {
  kind: ApiKeyScopeKind
  tenantID: string
  agentID: string | null
  slackTeamID: string | null
  channelID: string | null
}

export interface ApiKeyPrincipal {
  scope: ApiKeyScope
  capabilities: readonly ApiKeyCapability[]
}

export interface ApiKeyCreator extends ApiKeyPrincipal {
  /** Audit identity written to created_by/revoked_by. */
  actorID: string
}

export interface ApiKeyRecord {
  id: string
  tokenPrefix: string
  tenantID: string
  agentID: string | null
  scopeKind: ApiKeyScopeKind
  slackTeamID: string | null
  channelID: string | null
  capabilities: ApiKeyCapability[]
  name: string
  createdBy: string
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
  revokedBy: string | null
  rotatedFrom: string | null
  lastUsedAt: number | null
}

export interface CreateApiKeyInput {
  name: string
  scope: ApiKeyScope
  capabilities: readonly ApiKeyCapability[]
  expiresAt?: number | null
}

export interface CreateApiKeyResult {
  apiKey: ApiKeyRecord
  /** Plaintext token, returned exactly once at creation or rotation. */
  token: string
}

export interface ListApiKeysFilter {
  tenantID: string
  agentID?: string | null
  includeRevoked?: boolean
}

export interface RevokeApiKeyInput {
  tenantID: string
  id: string
}

export interface RotateApiKeyInput {
  tenantID: string
  id: string
  /** Omit to preserve the old expiry; null clears it. */
  expiresAt?: number | null
}

export interface ApiKeyOptions {
  now?: number
}

export type ApiKeyAuthFailure =
  | "malformed"
  | "unknown"
  | "mismatch"
  | "revoked"
  | "expired"
  | "invalid_record"
  | "ownership_unavailable"

export type ApiKeyAuthResult =
  | { ok: true; key: ApiKeyRecord; principal: ApiKeyPrincipal }
  | { ok: false; reason: ApiKeyAuthFailure }

export type ApiKeyErrorCode =
  | "invalid_actor"
  | "invalid_scope"
  | "invalid_capabilities"
  | "invalid_name"
  | "invalid_expiry"
  | "missing_capability"
  | "scope_exceeded"
  | "capability_exceeded"
  | "ownership_unavailable"
  | "key_revoked"

export class ApiKeyError extends Error {
  readonly code: ApiKeyErrorCode

  constructor(code: ApiKeyErrorCode) {
    super(code)
    this.name = "ApiKeyError"
    this.code = code
  }
}

interface ApiKeyRow {
  id: string
  token_sha256: string
  token_prefix: string
  tenant_id: string
  agent_id: string | null
  scope_kind: string
  slack_team_id: string | null
  channel_id: string | null
  capabilities: string
  name: string
  created_by: string
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  revoked_by: string | null
  rotated_from: string | null
  last_used_at: number | null
}

interface ValidatedCreator {
  actorID: string
  scope: ApiKeyScope
  capabilities: ApiKeyCapability[]
}

export interface ParsedApiKeyToken {
  kid: string
  secret: string
}

export interface ApiKeyTokenMaterial {
  kid: string
  token: string
  tokenPrefix: string
  tokenSHA256: string
}

function validApiKeySecret(secret: string): boolean {
  try {
    const decoded = fromBase64Url(secret)
    return decoded.length === SECRET_BYTES && toBase64Url(decoded) === secret
  } catch {
    return false
  }
}

/** Parse the public kid and secret without consulting storage. */
export function parseApiKeyToken(token: string): ParsedApiKeyToken | null {
  if (typeof token !== "string") return null
  const match = API_KEY_TOKEN_PATTERN.exec(token)
  if (!match) return null
  const kid = match[1]
  const secret = match[2]
  if (!kid || !secret || !validApiKeySecret(secret)) return null
  return { kid, secret }
}

/** Generate a fresh token and its persisted digest/display prefix. */
export async function generateApiKeyToken(): Promise<ApiKeyTokenMaterial> {
  const kid = bytesToHex(crypto.getRandomValues(new Uint8Array(KEY_ID_BYTES)))
  const secret = toBase64Url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))
  const token = `${API_KEY_TOKEN_VERSION}_${kid}_${secret}`
  return {
    kid,
    token,
    tokenPrefix: token.slice(0, TOKEN_PREFIX_LENGTH),
    tokenSHA256: await sha256Hex(token),
  }
}

/** Validate a capability list and return the canonical vocabulary order. */
export function normalizeApiKeyCapabilities(value: unknown): ApiKeyCapability[] {
  if (!Array.isArray(value) || value.length === 0) throw new ApiKeyError("invalid_capabilities")
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string" || !CAPABILITY_SET.has(entry) || seen.has(entry)) {
      throw new ApiKeyError("invalid_capabilities")
    }
    seen.add(entry)
  }
  return API_KEY_CAPABILITIES.filter(capability => seen.has(capability))
}

function parseStoredCapabilities(raw: string): ApiKeyCapability[] | null {
  try {
    const normalized = normalizeApiKeyCapabilities(JSON.parse(raw) as unknown)
    return JSON.stringify(normalized) === raw ? normalized : null
  } catch {
    return null
  }
}

function scopeShapeValid(scope: ApiKeyScope): boolean {
  if (scope.kind === "tenant") {
    return scope.agentID === null && scope.slackTeamID === null && scope.channelID === null
  }
  if (scope.kind === "agent") {
    return scope.agentID !== null && scope.slackTeamID === null && scope.channelID === null
  }
  if (scope.kind === "channel") {
    return scope.agentID !== null && scope.slackTeamID !== null && scope.channelID !== null
  }
  return false
}

export function validApiKeyScope(scope: ApiKeyScope): boolean {
  if (!validTenantID(scope.tenantID) || !scopeShapeValid(scope)) return false
  if (scope.agentID !== null && !validTenantID(scope.agentID)) return false
  if (scope.slackTeamID !== null && !SLACK_ID_PATTERN.test(scope.slackTeamID)) return false
  if (scope.channelID !== null && !SLACK_ID_PATTERN.test(scope.channelID)) return false
  return true
}

/** True when the granted scope contains the requested scope inside one tenant. */
export function scopeCovers(granted: ApiKeyScope, requested: ApiKeyScope): boolean {
  if (!validApiKeyScope(granted) || !validApiKeyScope(requested)) return false
  if (granted.tenantID !== requested.tenantID) return false
  if (granted.kind === "tenant") return true
  if (granted.kind === "agent") return granted.agentID === requested.agentID
  return requested.kind === "channel" &&
    requested.agentID === granted.agentID &&
    requested.slackTeamID === granted.slackTeamID &&
    requested.channelID === granted.channelID
}

export function capabilitiesCover(
  granted: readonly ApiKeyCapability[],
  requested: readonly ApiKeyCapability[],
): boolean {
  const grantedSet = new Set(granted)
  return requested.every(capability => CAPABILITY_SET.has(capability) && grantedSet.has(capability))
}

export function hasCapability(
  principal: Pick<ApiKeyPrincipal, "capabilities">,
  capability: ApiKeyCapability,
): boolean {
  return principal.capabilities.includes(capability)
}

export function apiKeyScope(
  record: Pick<ApiKeyRecord, "scopeKind" | "tenantID" | "agentID" | "slackTeamID" | "channelID">,
): ApiKeyScope {
  return {
    kind: record.scopeKind,
    tenantID: record.tenantID,
    agentID: record.agentID,
    slackTeamID: record.slackTeamID,
    channelID: record.channelID,
  }
}

function rowScope(row: ApiKeyRow): ApiKeyScope | null {
  if (row.scope_kind !== "tenant" && row.scope_kind !== "agent" && row.scope_kind !== "channel") return null
  const scope: ApiKeyScope = {
    kind: row.scope_kind,
    tenantID: row.tenant_id,
    agentID: row.agent_id,
    slackTeamID: row.slack_team_id,
    channelID: row.channel_id,
  }
  return validApiKeyScope(scope) ? scope : null
}

function rowToRecord(row: ApiKeyRow): ApiKeyRecord | null {
  const scope = rowScope(row)
  const capabilities = parseStoredCapabilities(row.capabilities)
  if (!scope || !capabilities || !API_KEY_ID_PATTERN.test(row.id)) return null
  return {
    id: row.id,
    tokenPrefix: row.token_prefix,
    tenantID: scope.tenantID,
    agentID: scope.agentID,
    scopeKind: scope.kind,
    slackTeamID: scope.slackTeamID,
    channelID: scope.channelID,
    capabilities,
    name: row.name,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    rotatedFrom: row.rotated_from,
    lastUsedAt: row.last_used_at,
  }
}

function validateCreator(creator: ApiKeyCreator): ValidatedCreator {
  if (typeof creator.actorID !== "string" || !ACTOR_PATTERN.test(creator.actorID)) {
    throw new ApiKeyError("invalid_actor")
  }
  if (!validApiKeyScope(creator.scope)) throw new ApiKeyError("invalid_scope")
  const capabilities = normalizeApiKeyCapabilities(creator.capabilities)
  if (!capabilities.includes("keys:manage")) throw new ApiKeyError("missing_capability")
  return { actorID: creator.actorID, scope: creator.scope, capabilities }
}

function authorizeManagedKey(creator: ValidatedCreator, record: ApiKeyRecord): void {
  if (!scopeCovers(creator.scope, apiKeyScope(record))) throw new ApiKeyError("scope_exceeded")
  if (!capabilitiesCover(creator.capabilities, record.capabilities)) throw new ApiKeyError("capability_exceeded")
}

function validateName(value: unknown): string {
  if (typeof value !== "string") throw new ApiKeyError("invalid_name")
  const name = value.trim()
  if (name.length === 0 || name.length > 120) throw new ApiKeyError("invalid_name")
  return name
}

function validateExpiresAt(value: number | null | undefined, now: number): number | null {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value <= now) throw new ApiKeyError("invalid_expiry")
  return value
}

async function scopeIsLive(db: ApiKeysDatabase, scope: ApiKeyScope): Promise<boolean> {
  if (scope.kind === "tenant") {
    const row = await db.prepare("SELECT id FROM tenants WHERE id = ?1").bind(scope.tenantID).first()
    return Boolean(row)
  }
  if (scope.kind === "agent") {
    const row = await db.prepare(
      "SELECT a.id FROM agents a JOIN tenants t ON t.id = a.tenant_id WHERE t.id = ?1 AND a.id = ?2",
    ).bind(scope.tenantID, scope.agentID).first()
    return Boolean(row)
  }
  const row = await db.prepare(
    `SELECT b.agent_id
       FROM channel_bindings b
       JOIN agents a ON a.id = b.agent_id
       JOIN tenants t ON t.id = a.tenant_id
      WHERE t.id = ?1 AND a.id = ?2 AND b.slack_team_id = ?3 AND b.channel_id = ?4
        AND t.slack_team_id = b.slack_team_id`,
  ).bind(scope.tenantID, scope.agentID, scope.slackTeamID, scope.channelID).first()
  return Boolean(row)
}

async function getApiKeyRow(
  db: ApiKeysDatabase,
  tenantID: string,
  id: string,
): Promise<ApiKeyRow | null> {
  return db.prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE tenant_id = ?1 AND id = ?2`)
    .bind(tenantID, id)
    .first<ApiKeyRow>()
}

async function loadManagedKey(
  db: ApiKeysDatabase,
  creator: ApiKeyCreator,
  input: Pick<RevokeApiKeyInput, "tenantID" | "id">,
): Promise<{ actor: ValidatedCreator; record: ApiKeyRecord } | null> {
  const actor = validateCreator(creator)
  if (!validTenantID(input.tenantID)) throw new ApiKeyError("invalid_scope")
  if (!API_KEY_ID_PATTERN.test(input.id)) return null
  const row = await getApiKeyRow(db, input.tenantID, input.id)
  const record = row ? rowToRecord(row) : null
  if (!row || !record) return null
  authorizeManagedKey(actor, record)
  return { actor, record }
}

async function touchLastUsed(db: ApiKeysDatabase, id: string, now: number): Promise<void> {
  try {
    await db.prepare(
      "UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at <= ?3)",
    ).bind(now, id, now - API_KEY_LAST_USED_THROTTLE_MS).run()
  } catch {
    // Best effort: a failed usage stamp never turns a valid key into a denial.
  }
}

export async function createApiKey(
  db: ApiKeysDatabase,
  creator: ApiKeyCreator,
  input: CreateApiKeyInput,
  options?: ApiKeyOptions,
): Promise<CreateApiKeyResult> {
  const actor = validateCreator(creator)
  const now = options?.now ?? Date.now()
  const name = validateName(input.name)
  if (!validApiKeyScope(input.scope)) throw new ApiKeyError("invalid_scope")
  if (!scopeCovers(actor.scope, input.scope)) throw new ApiKeyError("scope_exceeded")
  const capabilities = normalizeApiKeyCapabilities(input.capabilities)
  if (!capabilitiesCover(actor.capabilities, capabilities)) throw new ApiKeyError("capability_exceeded")
  const expiresAt = validateExpiresAt(input.expiresAt, now)
  if (!await scopeIsLive(db, input.scope)) throw new ApiKeyError("ownership_unavailable")
  const material = await generateApiKeyToken()
  await db.prepare(INSERT_KEY_SQL).bind(
    material.kid, material.tokenSHA256, material.tokenPrefix,
    input.scope.tenantID, input.scope.agentID, input.scope.kind,
    input.scope.slackTeamID, input.scope.channelID,
    JSON.stringify(capabilities), name, actor.actorID, now, expiresAt, null,
  ).run()
  const apiKey: ApiKeyRecord = {
    id: material.kid,
    tokenPrefix: material.tokenPrefix,
    tenantID: input.scope.tenantID,
    agentID: input.scope.agentID,
    scopeKind: input.scope.kind,
    slackTeamID: input.scope.slackTeamID,
    channelID: input.scope.channelID,
    capabilities,
    name,
    createdBy: actor.actorID,
    createdAt: now,
    expiresAt,
    revokedAt: null,
    revokedBy: null,
    rotatedFrom: null,
    lastUsedAt: null,
  }
  return { apiKey, token: material.token }
}

export async function listApiKeys(
  db: ApiKeysDatabase,
  filter: ListApiKeysFilter,
): Promise<ApiKeyRecord[]> {
  if (!validTenantID(filter.tenantID)) throw new ApiKeyError("invalid_scope")
  if (filter.agentID !== undefined && filter.agentID !== null && !validTenantID(filter.agentID)) {
    throw new ApiKeyError("invalid_scope")
  }
  const clauses = ["tenant_id = ?1"]
  const binds: unknown[] = [filter.tenantID]
  if (filter.agentID) {
    clauses.push("agent_id = ?2")
    binds.push(filter.agentID)
  }
  if (!filter.includeRevoked) clauses.push("revoked_at IS NULL")
  const { results } = await db.prepare(
    `SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC`,
  ).bind(...binds).all<ApiKeyRow>()
  return results.map(rowToRecord).filter((record): record is ApiKeyRecord => record !== null)
}

export async function getApiKey(
  db: ApiKeysDatabase,
  tenantID: string,
  id: string,
): Promise<ApiKeyRecord | null> {
  if (!validTenantID(tenantID) || !API_KEY_ID_PATTERN.test(id)) return null
  const row = await getApiKeyRow(db, tenantID, id)
  return row ? rowToRecord(row) : null
}

export async function revokeApiKey(
  db: ApiKeysDatabase,
  creator: ApiKeyCreator,
  input: RevokeApiKeyInput,
  options?: ApiKeyOptions,
): Promise<ApiKeyRecord | null> {
  const loaded = await loadManagedKey(db, creator, input)
  if (!loaded) return null
  const { actor, record } = loaded
  if (record.revokedAt !== null) return record
  const now = options?.now ?? Date.now()
  await db.prepare(
    "UPDATE api_keys SET revoked_at = ?1, revoked_by = ?2 WHERE tenant_id = ?3 AND id = ?4 AND revoked_at IS NULL",
  ).bind(now, actor.actorID, input.tenantID, input.id).run()
  return getApiKey(db, input.tenantID, input.id)
}

function rotatedRecord(
  old: ApiKeyRecord,
  material: ApiKeyTokenMaterial,
  meta: { actorID: string; now: number; expiresAt: number | null },
): ApiKeyRecord {
  return {
    id: material.kid,
    tokenPrefix: material.tokenPrefix,
    tenantID: old.tenantID,
    agentID: old.agentID,
    scopeKind: old.scopeKind,
    slackTeamID: old.slackTeamID,
    channelID: old.channelID,
    capabilities: old.capabilities,
    name: old.name,
    createdBy: meta.actorID,
    createdAt: meta.now,
    expiresAt: meta.expiresAt,
    revokedAt: null,
    revokedBy: null,
    rotatedFrom: old.id,
    lastUsedAt: null,
  }
}

function rotationExpiresAt(
  old: ApiKeyRecord,
  requested: number | null | undefined,
  now: number,
): number | null {
  const expiresAt = requested === undefined ? old.expiresAt : validateExpiresAt(requested, now)
  if (expiresAt !== null && expiresAt <= now) throw new ApiKeyError("invalid_expiry")
  return expiresAt
}

export async function rotateApiKey(
  db: ApiKeysDatabase,
  creator: ApiKeyCreator,
  input: RotateApiKeyInput,
  options?: ApiKeyOptions,
): Promise<CreateApiKeyResult | null> {
  const loaded = await loadManagedKey(db, creator, input)
  if (!loaded) return null
  const { actor, record: old } = loaded
  if (old.revokedAt !== null) throw new ApiKeyError("key_revoked")
  const now = options?.now ?? Date.now()
  const expiresAt = rotationExpiresAt(old, input.expiresAt, now)
  if (!await scopeIsLive(db, apiKeyScope(old))) throw new ApiKeyError("ownership_unavailable")
  const material = await generateApiKeyToken()
  const revoke = db.prepare(
    "UPDATE api_keys SET revoked_at = ?1, revoked_by = ?2 WHERE tenant_id = ?3 AND id = ?4 AND revoked_at IS NULL",
  ).bind(now, actor.actorID, input.tenantID, old.id)
  const insert = db.prepare(ROTATE_INSERT_SQL).bind(
    material.kid, material.tokenSHA256, material.tokenPrefix,
    old.tenantID, old.agentID, old.scopeKind, old.slackTeamID, old.channelID,
    JSON.stringify(old.capabilities), old.name, actor.actorID, now, expiresAt, old.id,
  )
  const results = await db.batch([revoke, insert])
  if (changedRows(results[0]) !== 1) throw new ApiKeyError("key_revoked")
  return {
    apiKey: rotatedRecord(old, material, { actorID: actor.actorID, now, expiresAt }),
    token: material.token,
  }
}

function rejectionFor(record: ApiKeyRecord, now: number): ApiKeyAuthFailure | undefined {
  if (record.revokedAt !== null) return "revoked"
  if (record.expiresAt !== null && record.expiresAt <= now) return "expired"
  return undefined
}

/**
 * Authenticate one bearer token against the live D1 row: kid lookup, digest
 * comparison, revocation/expiry, valid canonical capabilities and live
 * tenant/agent/binding ownership. Never caches a successful result.
 */
export async function authenticateApiKey(
  db: ApiKeysDatabase,
  token: string,
  options?: ApiKeyOptions,
): Promise<ApiKeyAuthResult> {
  const parsed = parseApiKeyToken(token)
  if (!parsed) return { ok: false, reason: "malformed" }
  const row = await db.prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE id = ?1`)
    .bind(parsed.kid)
    .first<ApiKeyRow>()
  if (!row) return { ok: false, reason: "unknown" }
  const digest = await sha256Hex(token)
  if (!constantTimeEqual(digest, row.token_sha256)) return { ok: false, reason: "mismatch" }
  const record = rowToRecord(row)
  if (!record) return { ok: false, reason: "invalid_record" }
  const now = options?.now ?? Date.now()
  const rejection = rejectionFor(record, now)
  if (rejection) return { ok: false, reason: rejection }
  const scope = apiKeyScope(record)
  if (!await scopeIsLive(db, scope)) return { ok: false, reason: "ownership_unavailable" }
  await touchLastUsed(db, record.id, now)
  return { ok: true, key: record, principal: { scope, capabilities: record.capabilities } }
}
