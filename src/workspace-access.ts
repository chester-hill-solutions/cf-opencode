import { bytesToHex } from "./control-auth"
import { readBoundedResponseBytes } from "./http-json"
import { workspaceAccessRootBackend as backend } from "./blood/api-workspace-access-root"

const CONSTANTS = backend.workspaceAccessRootConstants()

export const WORKSPACE_ACCESS_ACTION = CONSTANTS.action as "connect_workspace"
export const WORKSPACE_CONNECT_PATH = CONSTANTS.connectPath as "/connect/workspace"
export const WORKSPACE_ACCESS_INTERNAL_PATH = CONSTANTS.accessInternalPath as "/workspace-access"
export const WORKSPACE_ACCESS_MIGRATE_PATH = CONSTANTS.migratePath as "/workspace-access/migrate"
export const WORKSPACE_STATUS_AGENT_PATH = CONSTANTS.statusAgentPath as "/agent/workspace-status"
export const WORKSPACE_ACCESS_TURN_ID = new RegExp(CONSTANTS.turnIdPattern)
export const WORKSPACE_ACCESS_CAPABILITY = new RegExp(CONSTANTS.capabilityPattern)
export const SLACK_ACTOR_ID = new RegExp(CONSTANTS.actorIdPattern)
export const WORKSPACE_SLUG = new RegExp(CONSTANTS.workspaceSlugPattern)

export interface WorkspaceStatusConnection {
  workspace: string
  label: string
  url: string
  auth: "bearer" | "api-key"
  projection?: { collection: string; fields: string[] }
}

interface WorkspaceStatusProvider {
  id: string
  label: string
  origin: string
  workspacePath: string
  statusPath: string
  auth: "bearer" | "api-key"
  projection?: { collection: string; fields: string[] }
}

export function slackWorkspaceEnvironment(env: { SLACK_BOT_TOKEN?: string; SLACK_BOT_USER_ID?: string; WORKSPACE_STATUS_ORIGIN?: string; WORKSPACE_STATUS_PROVIDERS?: string }) {
  const out: Record<string, string | undefined> = {}
  for (const key of backend.workspaceAccessRootSlackEnvironment().fields) {
    out[key] = env[key as keyof typeof env]
  }
  return out as {
    SLACK_BOT_TOKEN: string | undefined
    SLACK_BOT_USER_ID: string | undefined
    WORKSPACE_STATUS_ORIGIN: string | undefined
    WORKSPACE_STATUS_PROVIDERS: string | undefined
  }
}

export function workspaceStatusProviders(raw?: string): WorkspaceStatusProvider[] {
  return backend.workspaceAccessRootProviders<WorkspaceStatusProvider>({ raw: raw ?? null })
}

export function resolveWorkspaceStatus(lookup: string, connections: WorkspaceStatusConnection[], providers: WorkspaceStatusProvider[]): WorkspaceStatusConnection | undefined {
  const plan = backend.workspaceAccessRootResolve({ lookup, connections, providers })
  if (plan.kind === "connection") return connections[plan.index ?? -1]
  if (plan.kind === "provider") {
    const entry = providers[plan.index ?? -1]
    if (!entry) return undefined
    return { workspace: plan.workspace ?? "", label: plan.label ?? "", url: plan.url ?? "", auth: entry.auth, projection: entry.projection }
  }
  return undefined
}

/** Only unambiguous, configured workspace links can initiate access by themselves. */
export function workspaceURLFromSlack(text: string, catalog?: string): string | undefined {
  const result = backend.workspaceAccessRootUrlFromSlack({ text, catalog: catalog ?? null })
  return result.url ?? undefined
}

export function workspaceStatusConnections(raw?: string): WorkspaceStatusConnection[] {
  return backend.workspaceAccessRootConnections<WorkspaceStatusConnection>({ raw: raw ?? null })
}

export function randomWorkspaceAccessCapability(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
}

export function validWorkspaceKey(key: string): boolean {
  return backend.workspaceAccessRootValidKey({ key })
}

export type WorkspaceStatusResult = { kind: "ok"; data: unknown } | { kind: "denied" | "unavailable" }

export async function readWorkspaceStatus(connection: WorkspaceStatusConnection, key: string): Promise<WorkspaceStatusResult> {
  try {
    const plan = backend.workspaceAccessRootStatusPlan({ connection, key })
    const response = await fetch(plan.url, {
      method: plan.method, headers: plan.headers, redirect: plan.redirect, signal: AbortSignal.timeout(plan.timeoutMs),
    })
    const outcome = backend.workspaceAccessRootStatusResponse({ ok: response.ok, status: response.status })
    if (outcome.kind !== "read") {
      void response.body?.cancel().catch(() => {})
      return { kind: outcome.kind }
    }
    const bytes = await readBoundedResponseBytes(response, plan.byteLimit, plan.timeoutMs)
    const text = new TextDecoder().decode(bytes)
    const body = backend.workspaceAccessRootStatusBody({ text, key, projection: connection.projection ?? null })
    return body.ok ? { kind: "ok", data: body.data } : { kind: "unavailable" }
  } catch { return { kind: "unavailable" } }
}
