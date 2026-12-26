/**
 * R1-6b identity and scope enforcement for hashed API keys.
 *
 * Authentication lives in src/api-keys.ts: every request resolves the live D1
 * row and re-checks tenant/agent/channel ownership. This module adds the
 * request-level contract on top of that row:
 * - conversation keys must be tenant-namespaced for tenant API-key actors;
 * - the key's scope must contain the addressed tenant and agent (and channel
 *   suffix for channel keys);
 * - each operation requires a closed-vocabulary capability.
 *
 * Pure functions keep the rules testable without a Worker, DO or network.
 */

import {
  hasCapability,
  type ApiKeyCapability,
  type ApiKeyPrincipal,
  type ApiKeyScope,
} from "./api-keys"
import { safeDecode, KEY_PATTERN } from "./conversation-key"
import { agentKeyPrefix, parseConversationKey, type AgentRef } from "./tenancy"

export type ApiKeyDenialCode =
  | "operator_token_not_allowed"
  | "operator_required"
  | "conversation_key_not_tenant_scoped"
  | "conversation_scope_denied"
  | "insufficient_capability"
  | "tenant_scope_required"
  | "key_not_found"
  | "invalid_request"
  | "api_keys_unavailable"
  | "api_key_invalid"

export interface ApiKeyDenial {
  status: 400 | 401 | 403 | 404 | 409 | 503
  error: string
  code: ApiKeyDenialCode
  capability?: ApiKeyCapability
}

export function denialResponse(denial: ApiKeyDenial): Response {
  return Response.json(
    {
      error: denial.error,
      code: denial.code,
      ...(denial.capability ? { capability: denial.capability } : {}),
    },
    { status: denial.status, headers: { "cache-control": "private, no-store" } },
  )
}

export const operatorTokenNotAllowed = (): ApiKeyDenial => ({
  status: 403,
  error: "operator token is not allowed on tenant routes",
  code: "operator_token_not_allowed",
})

export const operatorRequired = (): ApiKeyDenial => ({
  status: 403,
  error: "operator authorization required",
  code: "operator_required",
})

export const scopeDenied = (): ApiKeyDenial => ({
  status: 403,
  error: "conversation is outside this key's scope",
  code: "conversation_scope_denied",
})

export const legacyConversationDenied = (): ApiKeyDenial => ({
  status: 403,
  error: "tenant-namespaced conversation key required",
  code: "conversation_key_not_tenant_scoped",
})

export const insufficientCapability = (capability: ApiKeyCapability): ApiKeyDenial => ({
  status: 403,
  error: "API key lacks the required capability",
  code: "insufficient_capability",
  capability,
})

export interface ScopedKeyPrincipal extends ApiKeyPrincipal {
  scope: ApiKeyScope
}

function scopeAllowsConversation(scope: ApiKeyScope, key: string, agent: AgentRef): boolean {
  if (agent.tenantID !== scope.tenantID) return false
  if (scope.kind === "tenant") return true
  if (agent.agentID !== scope.agentID) return false
  if (scope.kind !== "channel") return true
  const suffix = key.slice(agentKeyPrefix(agent).length)
  return Boolean(scope.channelID && suffix.startsWith(`${scope.channelID}:`))
}

/**
 * A tenant API key may address only namespaced conversations inside its
 * tenant/agent scope. A channel key is additionally restricted to the Slack
 * channel prefix (the legacy-looking suffix after the agent prefix must start
 * with `<channelID>:`, which covers both thread keys and `:dm`).
 */
export function authorizeConversationKey(
  key: string | undefined,
  principal: Pick<ScopedKeyPrincipal, "scope" | "capabilities">,
  capability?: ApiKeyCapability,
): ApiKeyDenial | undefined {
  if (!key || !KEY_PATTERN.test(key)) {
    return { status: 400, error: "invalid conversation key", code: "invalid_request" }
  }
  const agent = parseConversationKey(key)
  if (!agent) return legacyConversationDenied()
  if (!scopeAllowsConversation(principal.scope, key, agent)) return scopeDenied()
  if (capability && !hasCapability(principal, capability)) return insufficientCapability(capability)
  return undefined
}

/** The agent a tenant-scoped key addresses. Channel/agent keys are pinned; tenant keys name one. */
export function principalAgent(
  scope: Pick<ApiKeyScope, "kind" | "tenantID" | "agentID">,
  requestedAgentID?: string | null,
): AgentRef | undefined {
  if (scope.kind === "tenant") {
    return requestedAgentID ? { tenantID: scope.tenantID, agentID: requestedAgentID } : undefined
  }
  return scope.agentID ? { tenantID: scope.tenantID, agentID: scope.agentID } : undefined
}

/** Filter a conversation registry/list for a tenant key. */
export function filterConversationsForScope<T extends { key?: unknown }>(
  scope: ApiKeyScope,
  conversations: T[],
): T[] {
  return conversations.filter(item => {
    if (typeof item.key !== "string") return false
    const agent = parseConversationKey(item.key)
    return Boolean(agent && scopeAllowsConversation(scope, item.key, agent))
  })
}

function pathOf(suffix: string[]): string {
  return suffix.map(segment => safeDecode(segment) ?? segment).join("/")
}

const EXACT_CAPABILITIES: Readonly<Record<string, ApiKeyCapability>> = {
  "messages/replay": "conversations:read",
  "workspace/publish": "conversations:submit",
  "workspace/checks": "conversations:submit",
  "workspace/automation/run": "conversations:submit",
  "workspace/review": "conversations:control",
  "workspace/automation/github/preview": "conversations:read",
  "workspace/sync": "conversations:control",
  "workspace/providers/repair": "conversations:control",
  "workspace/automation": "settings:write",
  "workspace/profile": "settings:write",
  "workspace/discard": "settings:write",
  "workspace/repository": "settings:write",
  "workspace-access/migrate": "settings:write",
  "providers/repair": "settings:write",
  "native-check/grant/revoke": "settings:write",
  "recycle": "conversations:control",
  "": "conversations:control",
  "questions": "conversations:control",
  "permissions": "conversations:control",
  "slack-intake": "conversations:read",
}

const PREFIX_CAPABILITIES: ReadonlyArray<readonly [string, ApiKeyCapability]> = [
  ["workspace/review/", "conversations:control"],
  ["workspace/automation/", "settings:write"],
  ["questions/", "conversations:control"],
  ["permissions/", "conversations:control"],
]

const TURN_CANCEL = /^turns\/[^/]+\/cancel$/

function writeCapability(path: string): ApiKeyCapability {
  if (Object.hasOwn(EXACT_CAPABILITIES, path)) return EXACT_CAPABILITIES[path] ?? "settings:write"
  const prefix = PREFIX_CAPABILITIES.find(([candidate]) => path.startsWith(candidate))
  if (prefix) return prefix[1]
  if (TURN_CANCEL.test(path)) return "conversations:control"
  return "settings:write"
}

/**
 * Operation capability for a conversation route. Steer/interrupt are control
 * operations; queue submissions are submit; reads and passive inspections are
 * read; configuration writes require settings:write. Unknown writes fail
 * closed as settings:write so new routes cannot silently become read-open.
 */
export function conversationCapability(
  method: string,
  suffix: string[],
  delivery?: unknown,
): ApiKeyCapability {
  const verb = method.toUpperCase()
  if (verb === "GET" || verb === "HEAD") return "conversations:read"
  const path = pathOf(suffix)
  if (path === "messages") {
    return delivery === "steer" || delivery === "interrupt" ? "conversations:control" : "conversations:submit"
  }
  return writeCapability(path)
}

/** Parse only the delivery field needed to classify a message POST. */
export async function messageDelivery(request: Request): Promise<unknown> {
  if (request.method.toUpperCase() !== "POST") return undefined
  const contentType = request.headers.get("content-type") ?? ""
  if (!/application\/json/i.test(contentType)) return undefined
  try {
    const body = await request.clone().json() as { delivery?: unknown } | null
    return body && typeof body === "object" ? body.delivery : undefined
  } catch {
    return undefined
  }
}

/** MCP tool names share the exact capability function used by HTTP routes. */
export const MCP_TOOL_CAPABILITIES: Readonly<Record<string, ApiKeyCapability>> = {
  preview_github_review: "conversations:read",
  status: "conversations:read",
  wait: "conversations:read",
  read: "conversations:read",
  questions: "conversations:read",
  cancel: "conversations:control",
  answer: "conversations:control",
}

export function mcpToolCapability(tool: string, delivery?: unknown): ApiKeyCapability | undefined {
  if (tool === "submit") {
    return delivery === "steer" || delivery === "interrupt" ? "conversations:control" : "conversations:submit"
  }
  return MCP_TOOL_CAPABILITIES[tool]
}

export async function requiredConversationCapability(request: Request, suffix: string[]): Promise<ApiKeyCapability> {
  const path = pathOf(suffix)
  if (request.method.toUpperCase() === "POST" && (path === "messages" || path === "messages/replay")) {
    return conversationCapability(request.method, suffix, path === "messages" ? await messageDelivery(request) : undefined)
  }
  return conversationCapability(request.method, suffix)
}

/** Conversation key decoded from /api/conversations/:key/...; undefined for other paths. */
export function conversationKeyFromPath(parts: string[]): string | undefined {
  if (parts[0] !== "api" || parts[1] !== "conversations" || !parts[2]) return undefined
  return safeDecode(parts[2])
}
