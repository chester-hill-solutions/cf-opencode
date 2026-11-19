const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

export interface CreateAgentInput {
  id: string
  name: string
  description?: string
  default?: boolean
  tenant?: string
}

export interface UpdateAgentInput {
  name?: string
  description?: string
  enabled?: boolean
  default?: boolean
}

export type Parsed<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; error: string }

function failure(code: string, error: string): Parsed<never> {
  return { ok: false, code, error }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

export function parseAgentID(value: unknown): Parsed<string> {
  return typeof value === "string" && ID_PATTERN.test(value)
    ? { ok: true, value }
    : failure("INVALID_AGENT_ID", "invalid agent id")
}

export function parseTenantID(value: unknown): Parsed<string> {
  return typeof value === "string" && ID_PATTERN.test(value)
    ? { ok: true, value }
    : failure("INVALID_TENANT_ID", "invalid tenant id")
}

function parseName(value: unknown): Parsed<string> {
  if (typeof value !== "string") return failure("INVALID_AGENT_NAME", "invalid agent name")
  const name = value.trim()
  return name.length > 0 && name.length <= 80 && !hasC0Control(name)
    ? { ok: true, value: name }
    : failure("INVALID_AGENT_NAME", "invalid agent name")
}

function hasC0Control(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code <= 31 || code === 127) return true
  }
  return false
}

function parseDescription(value: unknown): Parsed<string> {
  return typeof value === "string" && value.length <= 280 && !hasC0Control(value)
    ? { ok: true, value }
    : failure("INVALID_DESCRIPTION", "invalid description")
}

function parseOptionalDescription(value: Record<string, unknown>): Parsed<string | undefined> {
  return value.description === undefined
    ? { ok: true, value: undefined }
    : parseDescription(value.description)
}

function parseOptionalName(body: Record<string, unknown>): Parsed<string | undefined> {
  if (body.name === undefined) return { ok: true, value: undefined }
  return parseName(body.name)
}

function parseOptionalBoolean(
  body: Record<string, unknown>,
  field: "enabled" | "default",
): Parsed<boolean | undefined> {
  const value = body[field]
  return value === undefined || typeof value === "boolean"
    ? { ok: true, value }
    : failure("INVALID_BODY", `${field} must be a boolean`)
}

function parseUpdateFlags(body: Record<string, unknown>): Parsed<Pick<UpdateAgentInput, "enabled" | "default">> {
  const enabled = parseOptionalBoolean(body, "enabled")
  if (!enabled.ok) return enabled
  const defaultValue = parseOptionalBoolean(body, "default")
  if (!defaultValue.ok) return defaultValue
  return { ok: true, value: {
    ...(enabled.value === undefined ? {} : { enabled: enabled.value }),
    ...(defaultValue.value === undefined ? {} : { default: defaultValue.value }),
  } }
}

export function parseCreateAgent(value: unknown): Parsed<CreateAgentInput> {
  const body = objectValue(value)
  if (!body) return failure("INVALID_BODY", "body must be an object")
  if (!hasOnlyKeys(body, ["id", "name", "description", "default", "tenant"])) {
    return failure("UNKNOWN_FIELD", "unknown field")
  }
  const id = parseAgentID(body.id)
  const name = parseName(body.name)
  const description = parseOptionalDescription(body)
  if (!id.ok) return id
  if (!name.ok) return name
  if (!description.ok) return description
  if (body.default !== undefined && typeof body.default !== "boolean") {
    return failure("INVALID_BODY", "default must be a boolean")
  }
  if (body.tenant !== undefined) {
    const tenant = parseTenantID(body.tenant)
    if (!tenant.ok) return tenant
    return { ok: true, value: { id: id.value, name: name.value, description: description.value,
      default: body.default as boolean | undefined, tenant: tenant.value } }
  }
  return { ok: true, value: { id: id.value, name: name.value, description: description.value,
    default: body.default as boolean | undefined } }
}

export function parseUpdateAgent(value: unknown): Parsed<UpdateAgentInput> {
  const body = objectValue(value)
  if (!body) return failure("INVALID_BODY", "body must be an object")
  if (!hasOnlyKeys(body, ["name", "description", "enabled", "default"])) {
    return failure("UNKNOWN_FIELD", "unknown field")
  }
  const name = parseOptionalName(body)
  if (!name.ok) return name
  const description = parseOptionalDescription(body)
  if (!description.ok) return description
  const flags = parseUpdateFlags(body)
  if (!flags.ok) return flags
  return { ok: true, value: {
    ...(name.value === undefined ? {} : { name: name.value }),
    ...(description.value === undefined ? {} : { description: description.value }),
    ...flags.value,
  } }
}
