import { ApiError } from "../shared/api"
import { scopeKey } from "../shared/agent-scope"
import { sessionSnapshot } from "../shared/session"
import { agentApi } from "./agent-api"
import type { ProviderTarget } from "../../src/provider-channel/types"

export type Mode = ProviderTarget["mode"]
export type KeyView = ProviderTarget & {
  id: string
  name: string
  createdAt: number
  expiresAt: number
  dailyRequests: number
  usedToday: number
}
export type KeyList = {
  revision: string
  keys: KeyView[]
  enabled: Record<Mode, boolean>
  modelAvailable: boolean
  aliases: Record<Mode, string>
}
export type CreateKey = {
  name: string
  mode: Mode
  dailyRequests: number
  expiresDays: number
}
export type Operation =
  | { method: "GET" }
  | { method: "DELETE"; body: { id: string; expectedRevision: string } }
  | { method: "POST"; body: CreateKey & { expectedRevision: string } }

const path = "/api/agent/provider-keys"

function checkScope(scope: string) {
  const session = sessionSnapshot()
  if (session.status !== "signed-in" || !session.session.agentScope || scopeKey(session.session) !== scope) {
    throw new ApiError(403, "Agent changed")
  }
}

function metadata(response: KeyList): KeyList {
  const { revision, keys, aliases, enabled, modelAvailable } = response
  if (typeof enabled?.agent !== "boolean" || typeof enabled.model !== "boolean") throw new Error("Invalid deployment modes")
  if (!revision || !Array.isArray(keys) || !aliases?.model || !aliases.agent || typeof modelAvailable !== "boolean") {
    throw new Error("Invalid key list")
  }
  return { revision, keys, aliases, enabled, modelAvailable }
}

export async function updateKeys(scope: string, operation: Operation) {
  checkScope(scope)
  const response = await agentApi<KeyList & { secret?: string }>(path, operation)
  checkScope(scope)
  const list = metadata(response)
  if (operation.method !== "POST") return { list }
  if (typeof response.secret !== "string" || !response.secret) throw new Error("Key unavailable")
  return { list, secret: response.secret }
}

export function keyFailure(error: unknown, method: Operation["method"]) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return "Check the key settings, request limit and provider connection before trying again."
      case 401: return "Your session expired. Sign in again."
      case 409: return "API keys changed elsewhere. Reload keys before trying again."
    }
  }
  if (method === "POST") return "Couldn’t confirm creation. Reload keys and revoke any new key you didn’t receive."
  if (method === "DELETE") return "Couldn’t confirm revocation. Reload keys to check whether the key is still active."
  return "API keys are unavailable. Check your connection and try again."
}
