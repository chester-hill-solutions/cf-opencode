import { z } from "zod"
import { bytesToHex } from "./control-auth"
import { readBoundedResponseBytes } from "./http-json"

export const WORKSPACE_ACCESS_ACTION = "connect_workspace"
export const WORKSPACE_CONNECT_PATH = "/connect/workspace"
export const WORKSPACE_ACCESS_INTERNAL_PATH = "/workspace-access"
export const WORKSPACE_ACCESS_MIGRATE_PATH = `${WORKSPACE_ACCESS_INTERNAL_PATH}/migrate`
export const WORKSPACE_STATUS_AGENT_PATH = "/agent/workspace-status"
export const WORKSPACE_ACCESS_TURN_ID = /^turn_[a-f0-9-]{36}$/
export const WORKSPACE_ACCESS_CAPABILITY = /^[a-f0-9]{64}$/
export const SLACK_ACTOR_ID = /^[A-Z][A-Z0-9]{1,63}$/
export const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function slackWorkspaceEnvironment(env: { SLACK_BOT_TOKEN?: string; SLACK_BOT_USER_ID?: string; WORKSPACE_STATUS_ORIGIN?: string; WORKSPACE_STATUS_PROVIDERS?: string }) {
  return { SLACK_BOT_TOKEN: env.SLACK_BOT_TOKEN, SLACK_BOT_USER_ID: env.SLACK_BOT_USER_ID,
    WORKSPACE_STATUS_ORIGIN: env.WORKSPACE_STATUS_ORIGIN, WORKSPACE_STATUS_PROVIDERS: env.WORKSPACE_STATUS_PROVIDERS }
}

const safeField = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
const projection = z.object({ collection: safeField, fields: z.array(safeField).min(1).max(12) })
const connectionSchema = z.object({
  workspace: z.string().regex(WORKSPACE_SLUG),
  label: z.string().trim().min(1).max(100),
  url: z.url({ protocol: /^https$/ }).max(512),
  auth: z.enum(["bearer", "api-key"]).default("bearer"),
  projection: projection.optional(),
})
const catalogSchema = z.array(connectionSchema).max(32)
export type WorkspaceStatusConnection = z.infer<typeof connectionSchema>
const providerPath = /^\/(?:[A-Za-z0-9_-]+\/)+$/
const provider = z.object({
  id: z.string().regex(WORKSPACE_SLUG), label: z.string().trim().min(1).max(80),
  origin: z.url({ protocol: /^https$/ }).refine(value => new URL(value).origin === value),
  workspacePath: z.string().max(128).regex(providerPath),
  statusPath: z.string().max(256).regex(/^\/(?:[A-Za-z0-9_-]+\/)*\{workspace\}(?:\/[A-Za-z0-9_-]+)*$/),
  auth: z.enum(["bearer", "api-key"]).default("bearer"),
  projection: projection.optional(),
})
const providerCatalog = z.array(provider).max(32)
type WorkspaceStatusProvider = z.infer<typeof provider>
const workspaceIDPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/

export function workspaceStatusProviders(raw?: string): WorkspaceStatusProvider[] {
  try {
    const parsed = providerCatalog.parse(JSON.parse(raw ?? "[]"))
    return new Set(parsed.map(row => row.id)).size === parsed.length ? parsed : []
  } catch { return [] }
}

function providerWorkspaceID(lookup: string, entry: WorkspaceStatusProvider): string | undefined {
  if (lookup.startsWith(`${entry.id}/`)) return lookup.slice(entry.id.length + 1)
  const url = URL.parse(lookup)
  if (!url || url.origin !== entry.origin || !url.pathname.startsWith(entry.workspacePath) || url.username || url.password) return undefined
  return url.pathname.slice(entry.workspacePath.length).split("/")[0]
}

export function resolveWorkspaceStatus(lookup: string, connections: WorkspaceStatusConnection[], providers: WorkspaceStatusProvider[]): WorkspaceStatusConnection | undefined {
  const known = connections.find(entry => entry.workspace === lookup)
  if (known) return known
  for (const entry of providers) {
    const id = providerWorkspaceID(lookup, entry)
    if (!id || !workspaceIDPattern.test(id)) continue
    return { workspace: `${entry.id}/${id}`, label: `${entry.label} workspace`,
      url: `${entry.origin}${entry.statusPath.replace("{workspace}", id)}`, auth: entry.auth, projection: entry.projection }
  }
  return undefined
}

/** Only unambiguous, configured workspace links can initiate access by themselves. */
export function workspaceURLFromSlack(text: string, catalog?: string): string | undefined {
  const providers = workspaceStatusProviders(catalog)
  if (!providers.length) return undefined
  const matches = new Map<string, string>()
  for (const [link] of text.matchAll(/https:\/\/[^\s|<>()]+/g)) {
    const url = URL.parse(link.replace(/[.,!?]+$/, ""))
    if (!url) continue
    const canonical = url.origin + url.pathname
    const connection = resolveWorkspaceStatus(url.href, [], providers)
    if (connection) matches.set(connection.workspace, canonical)
  }
  if (matches.size === 1) return matches.values().next().value
  return undefined
}

function safeDestination(value: WorkspaceStatusConnection): boolean {
  const url = new URL(value.url)
  return !(url.username || url.password || url.hash)
}

export function workspaceStatusConnections(raw?: string): WorkspaceStatusConnection[] {
  try {
    const parsed = catalogSchema.parse(JSON.parse(raw ?? "[]"))
    if (new Set(parsed.map(row => row.workspace)).size !== parsed.length) return []
    return parsed.filter(safeDestination)
  } catch { return [] }
}

export function randomWorkspaceAccessCapability(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
}

export function validWorkspaceKey(key: string): boolean {
  return key.length >= 8 && key.length <= 2048 && /^[!-~]+$/.test(key)
}

function credentialHeaders(connection: WorkspaceStatusConnection, key: string): Record<string, string> {
  return connection.auth === "bearer" ? { authorization: `Bearer ${key}` } : { "x-api-key": key }
}

export type WorkspaceStatusResult = { kind: "ok"; data: unknown } | { kind: "denied" | "unavailable" }

function shapeStatus(data: unknown, selected: WorkspaceStatusConnection["projection"]): unknown {
  if (!selected) return data
  const rows = z.array(z.record(z.string(), z.unknown())).parse((data as Record<string, unknown>)[selected.collection])
  return { total: rows.length, [selected.collection]: rows.slice(0, 100).map(row => Object.fromEntries(selected.fields
    .map(field => [field, row[field]]).filter(([, value]) => value === null || ["boolean", "number", "string"].includes(typeof value)))) }
}

export async function readWorkspaceStatus(connection: WorkspaceStatusConnection, key: string): Promise<WorkspaceStatusResult> {
  try {
    const response = await fetch(connection.url, {
      method: "GET", headers: { ...credentialHeaders(connection, key), accept: "application/json" },
      redirect: "manual", signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return { kind: [401, 403].includes(response.status) ? "denied" : "unavailable" }
    }
    const bytes = await readBoundedResponseBytes(response, connection.projection ? 2 * 1024 * 1024 : 32_768, 8_000)
    const data = JSON.parse(new TextDecoder().decode(bytes), (name, value: unknown) => {
      if (name.includes(key)) throw new Error("Unexpected status field")
      return typeof value === "string" ? value.replaceAll(key, "[redacted]") : value
    }) as unknown
    const shaped = shapeStatus(data, connection.projection)
    return JSON.stringify(shaped).length <= 32_768 ? { kind: "ok", data: shaped } : { kind: "unavailable" }
  } catch { return { kind: "unavailable" } }
}
