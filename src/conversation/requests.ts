import type { SlackEventEnvelope } from "../adapters/slack"
import type { SlackTarget, Transport } from "../state"
import { validateWorkspaceRevisionPath } from "../workspace-revision-snapshot"

export const NATIVE_CHECK_WRITE_SCOPE = "workspace-write-v1" as const
export const NATIVE_CHECK_WRITE_PATH_LIMIT = 64
export type NativeCheckGrantRequest = "workspace-test-v1" | {
  scope: typeof NATIVE_CHECK_WRITE_SCOPE
  paths: readonly string[]
}

/** Canonical operator grant parser shared by the HTTP and Conversation boundaries. */
export function parseNativeCheckGrant(value: unknown): NativeCheckGrantRequest | undefined {
  if (value === "workspace-test-v1") return value
  if (!isRecord(value) || !exactWriteGrantShape(value)) return undefined
  return normalizedGrantPaths(value.paths)
}

/** Parse a request body as JSON, or return the shared 400 response. */
export async function jsonBody(request: Request): Promise<unknown> {
  try { return await request.json() }
  catch { return Response.json({ error: "valid JSON is required" }, { status: 400 }) }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function exactWriteGrantShape(record: Record<string, unknown>): boolean {
  return Object.keys(record).length === 2 && record.scope === NATIVE_CHECK_WRITE_SCOPE && Array.isArray(record.paths) &&
    record.paths.length >= 1 && record.paths.length <= NATIVE_CHECK_WRITE_PATH_LIMIT
}

function normalizedGrantPaths(value: unknown): NativeCheckGrantRequest | undefined {
  if (!Array.isArray(value)) return undefined
  try {
    const paths = value.map(path => validateWorkspaceRevisionPath(path))
    if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length || hasPathPrefixConflict(paths)) return undefined
    return { scope: NATIVE_CHECK_WRITE_SCOPE, paths: paths.sort() }
  } catch {
    return undefined
  }
}

function hasPathPrefixConflict(paths: string[]): boolean {
  const names = new Set(paths.map(path => path.toLowerCase()))
  for (const path of paths) {
    const parts = path.split("/")
    let prefix = ""
    for (const part of parts.slice(0, -1)) {
      prefix = prefix ? `${prefix}/${part}` : part
      if (names.has(prefix.toLowerCase())) return true
    }
  }
  return false
}

export interface MessageRequest {
  /** Set by the authenticated browser gateway only. */
  browserCreator?: string
  /** Internal only. Issued by the branch connector after selecting a workspace. */
  branchBindingID?: string
  text: string
  /** Optional context, constraints and acceptance for one independent turn. */
  workOrder?: unknown
  /** Optional structured, versioned delegation envelope (R1-4f). */
  delegation?: unknown
  delivery?: "queue" | "steer" | "interrupt"
  replaceQueue?: boolean
  user?: string
  transport?: Transport
  slack?: SlackTarget
  /** Optional client key; a retry with the same key is not a second turn. */
  idempotencyKey?: string
  /** Parsed only on the revision admission path. */
  revision?: unknown
  /** Optional model for a new queued turn. Validated at HTTP or MCP admission. */
  model?: unknown
  /** Explicit authenticated operator authorization for a native check or bounded file write. */
  nativeCheckGrant?: NativeCheckGrantRequest
}

export interface SlackEventRequest {
  eventID?: string
  teamID?: string
  replyTs?: string
  appUrl?: string
  event: NonNullable<SlackEventEnvelope["event"]>
}

export interface SlackAccessRequester {
  user: string
  team: string
  channel: string
  origin: string
  thread: string
  workspaceURL?: string
  retryWorkspace?: true
}
