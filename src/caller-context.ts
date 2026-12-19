import { z } from "zod"

/**
 * Trusted internal caller context stamped by the Worker/MCP route after bearer
 * authentication. The Conversation DO never derives authority from a request
 * body, prompt or client-supplied header. Only exact producer values are read.
 */

export const CALLER_CONTEXT_HEADER = "x-aboiteau-caller-context"
export const CALLER_CONTEXT_MAX_LENGTH = 2048
export type CallerRoute = "http" | "mcp" | "browser" | "slack" | "unknown"
export type CallerKind = "api_key" | "session" | "operator" | "unknown"

export interface TrustedCallerScope {
  kind: "tenant" | "agent" | "channel"
  tenantID: string
  agentID: string | null
  channelID: string | null
}

export interface TrustedCaller {
  schemaVersion: 1
  kind: CallerKind
  route: CallerRoute
  id: string | null
  createdBy: string | null
  scope: TrustedCallerScope | null
}

export interface ApiKeyCaller extends TrustedCaller {
  kind: "api_key"
  id: string
  createdBy: string
  scope: TrustedCallerScope
}

export const UNKNOWN_CALLER: TrustedCaller = {
  schemaVersion: 1, kind: "unknown", route: "unknown", id: null, createdBy: null, scope: null,
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

const boundedId = z.string().min(1).max(256).refine(value => !hasControlChar(value))
const scopeSchema = z.strictObject({
  kind: z.enum(["tenant", "agent", "channel"]),
  tenantID: boundedId,
  agentID: boundedId.nullable(),
  channelID: boundedId.nullable(),
})
const callerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.enum(["api_key", "session", "operator", "unknown"]),
  route: z.enum(["http", "mcp", "browser", "slack", "unknown"]),
  id: boundedId.nullable(),
  createdBy: boundedId.nullable(),
  scope: scopeSchema.nullable(),
})

export function isApiKeyCaller(caller: TrustedCaller | undefined): caller is ApiKeyCaller {
  return caller?.kind === "api_key" && Boolean(caller.id && caller.createdBy && caller.scope)
}

export type AuthActorLike =
  | { kind: "operator" }
  | {
    kind: "apiKey"
    apiKey: { id: string; createdBy: string }
    principal: { scope: TrustedCallerScope }
  }
  | { kind: "session"; userID: string }

export function callerFromAuthActor(actor: AuthActorLike, route: "http" | "mcp"): TrustedCaller {
  if (actor.kind === "apiKey") {
    const { scope } = actor.principal
    return {
      schemaVersion: 1,
      kind: "api_key",
      route,
      id: actor.apiKey.id,
      createdBy: actor.apiKey.createdBy,
      scope: { kind: scope.kind, tenantID: scope.tenantID, agentID: scope.agentID, channelID: scope.channelID },
    }
  }
  if (actor.kind === "session") {
    return { schemaVersion: 1, kind: "session", route, id: actor.userID, createdBy: null, scope: null }
  }
  return { schemaVersion: 1, kind: actor.kind, route, id: null, createdBy: null, scope: null }
}

export function encodeCallerContext(caller: TrustedCaller): string {
  return encodeURIComponent(JSON.stringify(caller))
}

export function callerContextHeaders(actor: AuthActorLike, route: "http" | "mcp"): Record<string, string> {
  return { [CALLER_CONTEXT_HEADER]: encodeCallerContext(callerFromAuthActor(actor, route)) }
}

export function parseCallerContext(value: string | null | undefined): TrustedCaller {
  if (!value || value.length > CALLER_CONTEXT_MAX_LENGTH) return UNKNOWN_CALLER
  try {
    const parsed = callerSchema.safeParse(JSON.parse(decodeURIComponent(value)))
    return parsed.success ? parsed.data : UNKNOWN_CALLER
  } catch {
    return UNKNOWN_CALLER
  }
}

export function callerFromRequest(request: Request): TrustedCaller {
  return parseCallerContext(request.headers.get(CALLER_CONTEXT_HEADER))
}
