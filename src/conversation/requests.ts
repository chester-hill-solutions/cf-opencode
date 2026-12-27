import { grantsBackend as backend } from "../blood/api-grants"
import type { SlackEventEnvelope } from "../adapters/slack"
import type { SlackTarget, Transport } from "../state"

const GRANT_CONSTANTS = backend.nativeCheckGrantConstants()

export const NATIVE_CHECK_WRITE_SCOPE: "workspace-write-v1" = GRANT_CONSTANTS.writeScope
export const NATIVE_CHECK_WRITE_PATH_LIMIT = GRANT_CONSTANTS.writePathLimit as 64
export type NativeCheckGrantRequest = "workspace-test-v1" | {
  scope: typeof NATIVE_CHECK_WRITE_SCOPE
  paths: readonly string[]
}

type NativeCheckGrantParse = { ok: true; value: NativeCheckGrantRequest } | { ok: false }

/** Canonical operator grant parser shared by the HTTP and Conversation boundaries. */
export function parseNativeCheckGrant(value: unknown): NativeCheckGrantRequest | undefined {
  const parsed = backend.nativeCheckGrantParse<NativeCheckGrantParse>(value)
  return parsed.ok ? parsed.value : undefined
}

/** Parse a request body as JSON, or return the shared 400 response. */
export async function jsonBody(request: Request): Promise<unknown> {
  try { return await request.json() }
  catch { return Response.json({ error: "valid JSON is required" }, { status: 400 }) }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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
