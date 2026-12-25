import { callJson, wasm, writeText } from "./runtime.js"
import { callBoolJson } from "./stored-json.js"

export interface WorkspaceAccessRootConstants {
  action: string
  connectPath: string
  accessInternalPath: string
  migratePath: string
  statusAgentPath: string
  turnIdPattern: string
  capabilityPattern: string
  actorIdPattern: string
  workspaceSlugPattern: string
  safeFieldPattern: string
  workspaceIdPattern: string
  statusTimeoutMs: number
  statusMaxBytes: number
  projectionMaxBytes: number
  projectionRows: number
  catalogLimit: number
  fieldsMin: number
  fieldsMax: number
  labelMax: number
  providerLabelMax: number
  urlMax: number
  workspacePathMax: number
  statusPathMax: number
}

export interface WorkspaceAccessRootResolvePlan {
  kind: "connection" | "provider" | "none"
  index?: number
  workspace?: string
  label?: string
  url?: string
}

export interface WorkspaceAccessRootStatusPlan {
  url: string
  method: "GET"
  headers: Record<string, string>
  redirect: "manual"
  timeoutMs: number
  byteLimit: number
}

interface SlackWorkspaceActor {
  user: string
  team: string
  channel: string
  thread: string
  origin: string
  workspaceURL?: string
}

interface SlackWorkspacePlan {
  turns: { digest: string; url: string | null }[]
  links: { index: number; url: string }[]
}

export const workspaceAccessRootBackend = {
  slackWorkspaceRetry(text: string): boolean {
    const { pointer, length } = writeText(text)
    return wasm.slack_workspace_retry(pointer, length) === 1
  },
  slackWorkspaceContextPlan(input: {
    turns?: { id: string; sessionID?: string; digest: string; slackAccessRequester?: SlackWorkspaceActor }[]
    turnID?: string
    sessionID?: string
    requester: SlackWorkspaceActor
    messages: { type?: string; text?: string }[]
    catalog?: string
  }): SlackWorkspacePlan {
    return callJson(input, (p, l, o, ol) => wasm.slack_workspace_context_plan(p, l, o, ol))
  },
  slackWorkspaceContextResult(input: SlackWorkspacePlan & { digests: string[] }): string | null {
    return callJson(input, (p, l, o, ol) => wasm.slack_workspace_context_result(p, l, o, ol))
  },
  workspaceAccessRootConstants(): WorkspaceAccessRootConstants {
    return callJson({}, (p, l, o, ol) => wasm.workspace_access_root_constants(p, l, o, ol))
  },
  workspaceAccessRootSlackEnvironment(): { fields: string[] } {
    return callJson({}, (p, l, o, ol) => wasm.workspace_access_root_slack_environment(p, l, o, ol))
  },
  workspaceAccessRootProviders<T = unknown>(input: { raw: unknown }): T[] {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_providers(p, l, o, ol))
  },
  workspaceAccessRootConnections<T = unknown>(input: { raw: unknown }): T[] {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_connections(p, l, o, ol))
  },
  workspaceAccessRootResolve(input: { lookup: string; connections: unknown[]; providers: unknown[] }): WorkspaceAccessRootResolvePlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_resolve(p, l, o, ol))
  },
  workspaceAccessRootUrlFromSlack(input: { text: string; catalog: unknown }): { url: string | null } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_url_from_slack(p, l, o, ol))
  },
  workspaceAccessRootValidKey(input: { key: string }): boolean {
    return callBoolJson(input, wasm.workspace_access_root_valid_key)
  },
  workspaceAccessRootStatusPlan(input: { connection: unknown; key: string }): WorkspaceAccessRootStatusPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_status_plan(p, l, o, ol))
  },
  workspaceAccessRootStatusResponse(input: { ok: boolean; status: number }): { kind: "read" | "denied" | "unavailable" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_status_response(p, l, o, ol))
  },
  workspaceAccessRootStatusBody(input: { text: string; key: string; projection: unknown }): { ok: boolean; data: unknown } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_root_status_body(p, l, o, ol))
  },
}
