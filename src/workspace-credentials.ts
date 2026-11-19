/**
 * Workspace credentials and per-agent access grants.
 *
 * A key belongs to the workspace, not to an agent: it is stored once under a
 * scoped, immutable name (`callcaster.live`) and granted to agents by a policy
 * document. That separation is what stops an agent editor widening its own
 * access, and it is why this module has no secret field at all — values live in
 * the vault and reach a runtime through the egress proxy, never through state.
 *
 * Everything here is pure: validation, policy normalisation, the effective
 * access projection and the bounded enrichment a service probe may contribute.
 */
export type CredentialStatus = "unverified" | "verified" | "rejected" | "unreachable"

export interface CredentialNotice {
  text: string
  source: "probe" | "observed"
  at: number
}

export interface CredentialEnrichment {
  status: CredentialStatus
  handle?: string
  scope?: Record<string, string>
  capabilities?: string[]
  notices: CredentialNotice[]
  verifiedAt?: number
}

export type CredentialAuth = { scheme: "bearer" } | { scheme: "header"; name: string }

export interface Credential {
  name: string
  service: string
  baseUrl: string
  hosts: string[]
  auth: CredentialAuth
  enrichment: CredentialEnrichment
  createdAt: number
  updatedAt: number
  version: number
}

export interface AgentGrant {
  credentials: string[]
}

export interface WorkspacePolicy {
  version: number
  agents: Record<string, AgentGrant>
}

export interface PublicCredential {
  name: string
  service: string
  baseUrl: string
  auth: CredentialAuth
  enrichment: CredentialEnrichment
}

export interface AccessView {
  agent: string
  delivery: "proxy" | "unavailable"
  credentials: PublicCredential[]
}

export interface ProbeObservation {
  handle?: string
  scope?: Record<string, string>
  capabilities?: string[]
  notices?: string[]
}

export type Result<T> = { ok: true; value: T } | { ok: false; code: string; error: string }

const CREDENTIAL_NAME = /^[a-z][a-z0-9-]{0,31}(\.[a-z][a-z0-9-]{0,31}){0,2}$/
const SERVICE_NAME = /^[a-z][a-z0-9-]{0,31}$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function failure<T>(code: string, error: string): Result<T> {
  return { ok: false, code, error }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

export function validateCredentialName(value: unknown): value is string {
  return typeof value === "string" && CREDENTIAL_NAME.test(value)
}

export function validateServiceName(value: unknown): value is string {
  return typeof value === "string" && SERVICE_NAME.test(value)
}

function normalizeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value !== value.trim() || /[?#@]/.test(value)) return undefined
  try {
    const url = new URL(value)
    return isHttpsOrigin(url) ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** An HTTPS origin with no path, query, fragment or embedded credentials. */
function isHttpsOrigin(url: URL): boolean {
  return [
    url.protocol === "https:",
    url.username === "",
    url.password === "",
    url.search === "",
    url.hash === "",
    url.pathname === "/",
    url.hostname !== "",
  ].every(Boolean)
}

function validHost(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false
  const host = (value.startsWith("*.") ? value.slice(2) : value).toLowerCase()
  if (!host || host.includes("*") || host.length > 253) return false
  return host.split(".").every((label) => HOST_LABEL.test(label))
}

function validateHosts(value: unknown, fallback: string): string[] | undefined {
  if (value === undefined) return [fallback]
  if (!Array.isArray(value) || value.length === 0) return undefined
  const hosts: string[] = []
  for (const host of value) {
    if (!validHost(host)) return undefined
    hosts.push(host.toLowerCase())
  }
  return hosts
}

function validateAuth(value: unknown): CredentialAuth | undefined {
  if (value === undefined) return { scheme: "bearer" }
  if (!isRecord(value)) return undefined
  if (value.scheme === "bearer" && hasOnlyKeys(value, ["scheme"])) return { scheme: "bearer" }
  if (
    value.scheme === "header" &&
    hasOnlyKeys(value, ["scheme", "name"]) &&
    typeof value.name === "string" &&
    HEADER_NAME.test(value.name)
  ) {
    return { scheme: "header", name: value.name }
  }
  return undefined
}

export function validateCredentialInput(
  input: unknown,
  options: { existing: readonly string[]; now: number },
): Result<Credential> {
  if (!isRecord(input)) return failure("INVALID_CREDENTIAL", "Credential must be an object")
  if (!hasOnlyKeys(input, ["name", "service", "baseUrl", "hosts", "auth"])) {
    return failure("UNKNOWN_FIELD", "Credential contains an unknown field")
  }
  if (!validateCredentialName(input.name)) return failure("INVALID_NAME", "Credential name is invalid")
  if (options.existing.includes(input.name)) return failure("CREDENTIAL_EXISTS", "Credential name already exists")
  if (!validateServiceName(input.service)) return failure("INVALID_SERVICE", "Service name is invalid")
  const baseUrl = normalizeBaseUrl(input.baseUrl)
  if (!baseUrl) return failure("INVALID_BASE_URL", "Base URL must be an HTTPS origin")
  const hosts = validateHosts(input.hosts, new URL(baseUrl).hostname)
  if (!hosts) return failure("INVALID_HOST", "Credential hosts must be hostnames")
  const auth = validateAuth(input.auth)
  if (!auth) return failure("INVALID_AUTH", "Credential authentication is invalid")
  return {
    ok: true,
    value: {
      name: input.name,
      service: input.service,
      baseUrl,
      hosts,
      auth,
      enrichment: { status: "unverified", notices: [] },
      createdAt: options.now,
      updatedAt: options.now,
      version: 1,
    },
  }
}

export function validatePolicy(
  input: unknown,
  options: { agents: readonly string[]; credentials: readonly string[] },
): Result<WorkspacePolicy> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["version", "agents"])) {
    return failure("INVALID_POLICY", "Policy must contain only version and agents")
  }
  if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 1) {
    return failure("INVALID_POLICY", "Policy version must be a positive integer")
  }
  if (!isRecord(input.agents)) return failure("INVALID_POLICY", "Policy agents must be an object")
  const agents: Record<string, AgentGrant> = {}
  for (const agent of Object.keys(input.agents).sort()) {
    if (!options.agents.includes(agent)) return failure("UNKNOWN_AGENT", `Unknown agent: ${agent}`)
    const grant = validateGrant(agent, input.agents[agent], options)
    if (!grant.ok) return grant
    agents[agent] = grant.value
  }
  return { ok: true, value: { version: input.version, agents } }
}

/** One agent's grant: known credential names only, no duplicates. */
function validateGrant(
  agent: string,
  value: unknown,
  options: { credentials: readonly string[] },
): Result<AgentGrant> {
  if (!isRecord(value) || !hasOnlyKeys(value, ["credentials"]) || !Array.isArray(value.credentials)) {
    return failure("INVALID_POLICY", `Grant for ${agent} is invalid`)
  }
  const granted: string[] = []
  const seen = new Set<string>()
  for (const credential of value.credentials) {
    if (typeof credential !== "string") return failure("INVALID_POLICY", `Grant for ${agent} is invalid`)
    if (seen.has(credential)) return failure("DUPLICATE_GRANT", `Duplicate credential grant: ${credential}`)
    if (!options.credentials.includes(credential)) {
      return failure("UNKNOWN_CREDENTIAL", `Unknown credential: ${credential}`)
    }
    seen.add(credential)
    granted.push(credential)
  }
  return { ok: true, value: { credentials: granted.sort() } }
}

export function credentialGrants(policy: WorkspacePolicy, name: string): string[] {
  return Object.keys(policy.agents)
    .filter((agent) => policy.agents[agent]?.credentials.includes(name))
    .sort()
}

export function effectiveAccess(
  policy: WorkspacePolicy,
  agent: string,
  credentials: readonly PublicCredential[],
  options: { delivery: "proxy" | "unavailable" },
): AccessView {
  const grant = policy.agents[agent]
  if (!grant) return { agent, delivery: options.delivery, credentials: [] }
  const byName = new Map(credentials.map((credential) => [credential.name, credential]))
  const visible = grant.credentials.flatMap((name) => {
    const credential = byName.get(name)
    return credential ? [publicView(credential)] : []
  })
  return { agent, delivery: options.delivery, credentials: visible.sort((left, right) => left.name.localeCompare(right.name)) }
}

function stripControls(value: string): string {
  let output = ""
  for (const character of value) {
    if ((character.codePointAt(0) ?? 0) >= 0x20) output += character
  }
  return output
}

function cleanString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined
  const cleaned = stripControls(value).trim()
  return cleaned.length > 0 && cleaned.length <= maximum ? cleaned : undefined
}

function cleanStringList(value: unknown, maximumItems: number, maximumLength: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > maximumItems) return undefined
  const result: string[] = []
  for (const item of value) {
    const cleaned = cleanString(item, maximumLength)
    if (!cleaned) return undefined
    result.push(cleaned)
  }
  return result
}

function cleanScope(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value) || Object.keys(value).length > 8) return undefined
  const scope: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    const cleanKey = cleanString(key, 32)
    const cleanValue = cleanString(entry, 256)
    if (!cleanKey || !cleanValue || Object.hasOwn(scope, cleanKey)) return undefined
    scope[cleanKey] = cleanValue
  }
  return scope
}

function isObservationShape(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && hasOnlyKeys(value, ["handle", "scope", "capabilities", "notices"])
}

/** Absent stays absent; present-but-invalid is a refusal. */
function observationField<T>(value: unknown, parse: (input: unknown) => T | undefined): Result<T | undefined> {
  if (value === undefined) return { ok: true, value: undefined }
  const parsed = parse(value)
  if (parsed === undefined) return failure("INVALID_OBSERVATION", "Probe observation is invalid")
  return { ok: true, value: parsed }
}

export function validateProbeObservation(value: unknown): Result<ProbeObservation> {
  if (!isObservationShape(value)) {
    return failure("INVALID_OBSERVATION", "Probe observation is invalid")
  }
  const handle = observationField(value.handle, (input) => cleanString(input, 200))
  if (!handle.ok) return handle
  const scope = observationField(value.scope, cleanScope)
  if (!scope.ok) return scope
  const capabilities = observationField(value.capabilities, (input) => cleanStringList(input, 32, 64))
  if (!capabilities.ok) return capabilities
  const notices = observationField(value.notices, (input) => cleanStringList(input, 16, 500))
  if (!notices.ok) return notices
  const observation: ProbeObservation = {}
  if (handle.value !== undefined) observation.handle = handle.value
  if (scope.value !== undefined) observation.scope = scope.value
  if (capabilities.value !== undefined) observation.capabilities = capabilities.value
  if (notices.value !== undefined) observation.notices = notices.value
  return { ok: true, value: observation }
}

export function applyProbe(
  credential: Credential,
  observation: ProbeObservation,
  now: number,
): Credential {
  const scope = observation.scope ? { ...credential.enrichment.scope, ...observation.scope } : credential.enrichment.scope
  const notices = [
    ...credential.enrichment.notices,
    ...(observation.notices ?? []).map((text) => ({ text, source: "probe" as const, at: now })),
  ].slice(-16)
  return {
    ...credential,
    enrichment: {
      ...credential.enrichment,
      status: "verified",
      ...(observation.handle === undefined ? {} : { handle: observation.handle }),
      ...(scope === undefined ? {} : { scope }),
      ...(observation.capabilities === undefined ? {} : { capabilities: [...observation.capabilities] }),
      notices,
      verifiedAt: now,
    },
    updatedAt: now,
    version: credential.version + 1,
  }
}

export function applyProbeFailure(
  credential: Credential,
  status: "rejected" | "unreachable",
  now: number,
): Credential {
  return {
    ...credential,
    enrichment: { ...credential.enrichment, status },
    updatedAt: now,
    version: credential.version + 1,
  }
}

/** The fields a caller or runtime may see. Never a value, never internal state. */
export function publicView(credential: PublicCredential): PublicCredential {
  const enrichment = credential.enrichment
  return {
    name: credential.name,
    service: credential.service,
    baseUrl: credential.baseUrl,
    auth: { ...credential.auth },
    enrichment: {
      ...enrichment,
      ...(enrichment.scope === undefined ? {} : { scope: { ...enrichment.scope } }),
      ...(enrichment.capabilities === undefined ? {} : { capabilities: [...enrichment.capabilities] }),
      notices: enrichment.notices.map((notice) => ({ ...notice })),
    },
  }
}

export function publicCredential(credential: Credential): PublicCredential {
  return publicView(credential)
}
