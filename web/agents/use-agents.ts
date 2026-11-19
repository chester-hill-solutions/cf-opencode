import { useEffect, useReducer, useRef } from "react"
import type { Dispatch, MutableRefObject } from "react"
import { api, readToken, rememberToken } from "../shared/api"
import {
  initialAgentState,
  reduceAgents,
  type Agent,
  type AgentDraft,
  type AgentError,
  type AgentEvent,
  type AgentState,
} from "./machine"

type AgentListResponse = { agents: Agent[] }
type AgentResponse = { agent: Agent }
type AgentDispatch = Dispatch<AgentEvent>
type BusyRef = MutableRefObject<boolean>

export function useAgents() {
  const [state, dispatch] = useReducer(reduceAgents, readToken(), initialAgentState)
  const busy = useRef(false)
  const setToken = (token: string) => dispatch({ type: "token", token })
  const update = <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) =>
    dispatch({ type: "patch-draft", patch: { [key]: value } })

  /** @effect reads the remembered operator token and loads the initial list
   * @effect-deps none
   * @effect-side-effects performs one authenticated GET and may remember the token
   * @effect-why-not-loader this static client entry has no server loader or route data layer
   */
  useEffect(() => {
    const token = readToken()
    if (token) void loadAgents(token, busy, dispatch)
  }, [])

  return {
    state,
    setToken,
    update,
    load: (value = state.token) => loadAgents(value, busy, dispatch),
    create: () => createAgent(state, busy, dispatch),
    save: () => saveAgent(state, busy, dispatch),
    remove: (id: string) => deleteAgent(state, id, busy, dispatch),
    dispatch,
  }
}

async function loadAgents(value: string, busy: BusyRef, dispatch: AgentDispatch): Promise<void> {
  const token = value.trim()
  if (busy.current || !token) return
  busy.current = true
  dispatch({ type: "load-start" })
  try {
    const result = await api<AgentListResponse>(token, "/api/agents", {
      signal: AbortSignal.timeout(15000),
    })
    if (!isAgentList(result)) throw new Error("The agent list could not be read. Try again.")
    dispatch({ type: "load-success", agents: result.agents, token })
    if (!rememberToken(token)) dispatch({ type: "storage-unavailable" })
  } catch (cause) {
    dispatch({ type: "load-failure", error: failure("load", cause) })
  } finally {
    busy.current = false
  }
}

async function createAgent(
  state: AgentState,
  busy: BusyRef,
  dispatch: AgentDispatch
): Promise<void> {
  if (!canWrite(state, busy.current)) return
  busy.current = true
  dispatch({ type: "create-start" })
  try {
    const result = await api<AgentResponse>(state.activeToken, "/api/agents", {
      method: "POST",
      body: createPayload(state.draft),
    })
    if (!isAgentResponse(result)) throw new Error("The created agent could not be read.")
    dispatch({ type: "create-success", agent: result.agent })
  } catch (cause) {
    dispatch({ type: "save-failure", error: failure("create", cause) })
  } finally {
    busy.current = false
  }
}

async function saveAgent(state: AgentState, busy: BusyRef, dispatch: AgentDispatch): Promise<void> {
  const id = state.selectedId
  if (!id || state.mode !== "edit" || !canWrite(state, busy.current)) return
  busy.current = true
  dispatch({ type: "save-start" })
  try {
    const result = await api<AgentResponse>(state.activeToken, agentPath(id), {
      method: "PUT",
      body: updatePayload(state.draft),
    })
    if (!isAgentResponse(result)) throw new Error("The updated agent could not be read.")
    dispatch({ type: "save-success", agent: result.agent })
  } catch (cause) {
    dispatch({ type: "save-failure", error: failure("save", cause) })
  } finally {
    busy.current = false
  }
}

async function deleteAgent(
  state: AgentState,
  id: string,
  busy: BusyRef,
  dispatch: AgentDispatch
): Promise<void> {
  if (!canWrite(state, busy.current)) return
  busy.current = true
  dispatch({ type: "delete-start" })
  try {
    await api<{ ok: boolean }>(state.activeToken, agentPath(id), { method: "DELETE" })
    dispatch({ type: "delete-success", id })
    busy.current = false
    await loadAgents(state.activeToken, busy, dispatch)
  } catch (cause) {
    dispatch({ type: "save-failure", error: failure("delete", cause) })
  } finally {
    busy.current = false
  }
}

function canWrite(state: AgentState, busy: boolean): boolean {
  return !busy && !!state.activeToken && state.token.trim() === state.activeToken
}

function isAgent(value: unknown): value is Agent {
  if (!isRecord(value)) return false
  const item = value
  const required = [item.id, item.tenant, item.name, item.enabled, item.default, item.createdAt, item.updatedAt]
  return required.every((field, index) => typeof field === fieldTypes[index]) &&
    (item.description === undefined || typeof item.description === "string")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isAgentList(value: unknown): value is AgentListResponse {
  return isRecord(value) && Array.isArray(value.agents) && value.agents.every(isAgent)
}

function isAgentResponse(value: unknown): value is AgentResponse {
  return isRecord(value) && isAgent(value.agent)
}

const fieldTypes = ["string", "string", "string", "boolean", "boolean", "number", "number"]

function failure(scope: AgentError["scope"], cause: unknown): AgentError {
  const message = cause instanceof Error ? cause.message : "The request failed. Try again."
  return { scope, message, offline: message.startsWith("Couldn’t reach Aboiteau") }
}

function agentPath(id: string): string {
  return `/api/agents/${encodeURIComponent(id)}`
}

function createPayload(draft: AgentDraft) {
  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    description: draft.description,
    default: draft.default,
  }
}

function updatePayload(draft: AgentDraft) {
  return {
    name: draft.name.trim(),
    description: draft.description,
    enabled: draft.enabled,
    default: draft.default,
  }
}
