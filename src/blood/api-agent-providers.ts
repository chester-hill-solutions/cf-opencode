import { credentialSlots, credentialSnapshot, fields } from "./device-credentials.js"
import { callFlag } from "./stored-json.js"
import { callJson, wasm } from "./runtime.js"

export interface AgentProvidersReplyJson {
  status: number
  body: string
}

export interface AgentProvidersFetchGateJson {
  action: "reply" | "continue"
  status: number
  body: string
}

export interface AgentProvidersQueueAfterJson {
  queued: number
  release: boolean
}

export interface AgentProvidersCatalogueProjectionJson<T = unknown> {
  ok: boolean
  error: string
  data: T[]
}

export interface AgentProvidersModelProjectionJson<T = unknown> {
  ok: boolean
  error: string
  models: T[]
}

export type AgentProvidersHandleAction = "refresh" | "conflict" | "disconnect" | "connect" | "poll" | "catalogue"

export interface AgentProvidersHandlePlanJson {
  action: AgentProvidersHandleAction
  status: number
  body: string
  attempt: unknown | null
  integrationID: string
  pendingLabel: string | null
  checkEncryption: boolean
  clearAttemptAfterSave: boolean
}

export interface AgentProvidersReadPlanJson {
  action: "reply" | "fetch"
  status: number
  body: string
  kind: "models" | "integrations"
}

export type AgentProvidersConnectAction = "unavailable" | "conflict" | "key" | "oauth"

export interface AgentProvidersConnectPlanJson {
  action: AgentProvidersConnectAction
  status: number
  body: string
  clearAttempt: boolean
}

export interface AgentProvidersOauthResultJson {
  ok: boolean
  error: string
  status: number
  body: string
  attempt: unknown | null
}

export type AgentProvidersPollAction = "receipt" | "expired" | "recovered" | "conflict" | "cancel" | "complete" | "status"

export interface AgentProvidersPollPlanJson {
  action: AgentProvidersPollAction
  status: number
  body: string
  integrationID: string
  pending: unknown | null
  completed: unknown | null
  clearAttempt: boolean
}

export interface AgentProvidersPollStatusJson {
  commit: boolean
  setCompleted: boolean
  completed: unknown | null
  clearAttempt: boolean
  status: number
  body: string
}

export type AgentProvidersCommitPlanJson<TCredential = Record<string, unknown>> =
  | { ok: true; error: ""; credential: TCredential }
  | { ok: false; error: string; credential: null }

export const agentProvidersBackend = {
  agentProvidersFetchGate(input: { pathname: string; method: string; providerPath: string }): AgentProvidersFetchGateJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_fetch_gate(p, l, o, ol))
  },
  agentProvidersBrowseCommand(input: { command: unknown }): boolean {
    return callFlag(input, wasm.agent_providers_browse_command)
  },
  agentProvidersQueueAfter(input: { queued: number; hasAttempt: boolean }): AgentProvidersQueueAfterJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_queue_after(p, l, o, ol))
  },
  agentProvidersFailureReply(): AgentProvidersReplyJson {
    return callJson({}, (p, l, o, ol) => wasm.agent_providers_failure_reply(p, l, o, ol))
  },
  agentProvidersPageReady(input: { kind: "integrations" | "models" | "catalogue"; data: unknown }): boolean {
    return callFlag(input, wasm.agent_providers_page_ready)
  },
  agentProvidersProjectCatalogue<T = unknown>(input: {
    data: unknown
    credentials: unknown
  }): AgentProvidersCatalogueProjectionJson<T> {
    const { data, credentials } = credentialSnapshot(input)
    const ids = Array.isArray(credentials) ? credentials.map(entry => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null
      const { integrationID, id } = fields(entry)
      return { integrationID, id }
    }) : null
    return callJson({ data, credentials: ids }, wasm.agent_providers_project_catalogue)
  },
  agentProvidersProjectModels<T = unknown>(input: { data: unknown }): AgentProvidersModelProjectionJson<T> {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_project_models(p, l, o, ol))
  },
  agentProvidersLoadGate(input: { command: unknown; now: number; retryAfter: number }): boolean {
    return callFlag(input, wasm.agent_providers_load_gate)
  },
  agentProvidersRenewRetryAt(input: { now: number }): { retryAfter: number } {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_renew_retry_at(p, l, o, ol))
  },
  agentProvidersHandlePlan(input: {
    command: unknown
    snapshot: unknown
    now: number
    attempt: unknown | null
  }): AgentProvidersHandlePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_handle_plan(p, l, o, ol))
  },
  agentProvidersReadPlan(input: { command: unknown; hasAttempt: boolean }): AgentProvidersReadPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_read_plan(p, l, o, ol))
  },
  agentProvidersConnectPlan(input: { command: unknown; catalogue: unknown }): AgentProvidersConnectPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_connect_plan(p, l, o, ol))
  },
  agentProvidersOauthResult(input: {
    command: unknown
    attempt: unknown
    protocol: string
    username: string
    password: string
    now: number
    label: string
  }): AgentProvidersOauthResultJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_oauth_result(p, l, o, ol))
  },
  agentProvidersPollPlan(input: {
    command: unknown
    snapshot: unknown
    now: number
    attempt: unknown | null
    completed: unknown | null
  }): AgentProvidersPollPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_poll_plan(p, l, o, ol))
  },
  agentProvidersPollStatus(input: {
    status?: unknown
    pending: unknown
    now: number
  }): AgentProvidersPollStatusJson {
    return callJson(input, (p, l, o, ol) => wasm.agent_providers_poll_status(p, l, o, ol))
  },
  agentProvidersCommitPlan<TCredential = Record<string, unknown>>(input: {
    entries: unknown
    id: string
    label: string
    type: "key" | "oauth"
  }): AgentProvidersCommitPlanJson<TCredential> {
    const { entries, id, label, type } = credentialSnapshot(input)
    const slots = credentialSlots(entries)
    const plan = callJson<AgentProvidersCommitPlanJson>({
      entries: slots.projected, id, label, type,
    }, wasm.agent_providers_commit_plan)
    if (!plan.ok) return plan
    return { ...plan, credential: slots.restore(plan.credential) as TCredential }
  },
}
