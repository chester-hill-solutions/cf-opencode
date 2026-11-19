export type Agent = {
  id: string
  tenant: string
  name: string
  description?: string
  enabled: boolean
  default: boolean
  createdAt: number
  updatedAt: number
}

export type AgentDraft = {
  id: string
  name: string
  description: string
  enabled: boolean
  default: boolean
}

export type AgentStatus =
  | "empty"
  | "loading"
  | "ready"
  | "saving"
  | "saved"
  | "load-error"
  | "save-error"

export type AgentError = {
  scope: "load" | "create" | "save" | "delete"
  message: string
  offline: boolean
}

export type AgentState = {
  status: AgentStatus
  token: string
  activeToken: string
  agents: Agent[]
  selectedId: string | null
  mode: "create" | "edit" | null
  draft: AgentDraft
  error: AgentError | null
  storageAvailable: boolean
}

export const emptyAgentDraft: AgentDraft = {
  id: "",
  name: "",
  description: "",
  enabled: true,
  default: false,
}

export function initialAgentState(token = ""): AgentState {
  return {
    status: "empty",
    token,
    activeToken: "",
    agents: [],
    selectedId: null,
    mode: null,
    draft: emptyAgentDraft,
    error: null,
    storageAvailable: true,
  }
}

export type AgentEvent =
  | { type: "token"; token: string }
  | { type: "load-start" }
  | { type: "load-success"; agents: Agent[]; token: string }
  | { type: "load-failure"; error: AgentError }
  | { type: "create-draft" }
  | { type: "select"; id: string }
  | { type: "patch-draft"; patch: Partial<AgentDraft> }
  | { type: "create-start" }
  | { type: "create-success"; agent: Agent }
  | { type: "save-start" }
  | { type: "save-success"; agent: Agent }
  | { type: "save-failure"; error: AgentError }
  | { type: "delete-start" }
  | { type: "delete-success"; id: string }
  | { type: "storage-unavailable" }

type EventType = AgentEvent["type"]
type EventOf<Type extends EventType> = Extract<AgentEvent, { type: Type }>
type AgentTransitions = {
  [Type in EventType]: (state: AgentState, event: EventOf<Type>) => AgentState
}

const transitions: AgentTransitions = {
  token: (state, event) => event.token === state.token
    ? state
    : { ...initialAgentState(event.token), storageAvailable: state.storageAvailable },
  "load-start": (state) => ({ ...state, status: "loading", error: null }),
  "load-success": (state, event) => loadedState(state, event.agents, event.token),
  "load-failure": (state, event) => ({ ...state, status: "load-error", error: event.error }),
  "create-draft": createDraft,
  select: (state, event) => selectAgent(state, event.id),
  "patch-draft": patchDraft,
  "create-start": startSaving,
  "save-start": startSaving,
  "delete-start": startSaving,
  "create-success": (state, event) => createdState(state, event.agent),
  "save-success": (state, event) => updatedState(state, event.agent),
  "save-failure": (state, event) => ({ ...state, status: "save-error", error: event.error }),
  "delete-success": (state, event) => deletedState(state, event.id),
  "storage-unavailable": (state) => ({ ...state, storageAvailable: false }),
}

export function reduceAgents(state: AgentState, event: AgentEvent): AgentState {
  const transition = transitions[event.type] as (current: AgentState, next: AgentEvent) => AgentState
  return transition(state, event)
}

function createDraft(state: AgentState): AgentState {
  return {
    ...state,
    mode: "create",
    selectedId: null,
    draft: { ...emptyAgentDraft, default: state.agents.length === 0 },
    error: null,
    status: state.status === "save-error" ? "ready" : state.status,
  }
}

function patchDraft(state: AgentState, event: EventOf<"patch-draft">): AgentState {
  return {
    ...state,
    draft: { ...state.draft, ...event.patch },
    error: null,
    status: state.status === "save-error" ? "ready" : state.status,
  }
}

function startSaving(state: AgentState): AgentState {
  return { ...state, status: "saving", error: null }
}

function loadedState(state: AgentState, agents: Agent[], token: string): AgentState {
  const selected = agents.find((agent) => agent.id === state.selectedId)
  return {
    ...state,
    status: "ready",
    activeToken: token,
    agents,
    selectedId: selected?.id ?? null,
    mode: selected ? "edit" : agents.length ? null : "create",
    draft: selected ? toAgentDraft(selected) : { ...emptyAgentDraft, default: !agents.length },
    error: null,
  }
}

function selectAgent(state: AgentState, id: string): AgentState {
  const agent = state.agents.find((item) => item.id === id)
  return agent
    ? { ...state, selectedId: id, mode: "edit", draft: toAgentDraft(agent), error: null }
    : state
}

function createdState(state: AgentState, agent: Agent): AgentState {
  return {
    ...state,
    status: "saved",
    agents: [...updatedAgents(state.agents.filter((item) => item.id !== agent.id), agent), agent],
    selectedId: agent.id,
    mode: "edit",
    draft: toAgentDraft(agent),
    error: null,
  }
}

function updatedState(state: AgentState, agent: Agent): AgentState {
  return {
    ...state,
    status: "saved",
    agents: updatedAgents(state.agents, agent),
    selectedId: agent.id,
    mode: "edit",
    draft: toAgentDraft(agent),
    error: null,
  }
}

function updatedAgents(agents: Agent[], agent: Agent): Agent[] {
  return agents.map((item) =>
    item.id === agent.id ? agent : agent.default ? { ...item, default: false } : item
  )
}

function deletedState(state: AgentState, id: string): AgentState {
  const agents = state.agents.filter((agent) => agent.id !== id)
  return {
    ...state,
    status: "ready",
    agents,
    selectedId: null,
    mode: agents.length ? null : "create",
    draft: { ...emptyAgentDraft, default: !agents.length },
    error: null,
  }
}

function toAgentDraft(agent: Agent): AgentDraft {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description ?? "",
    enabled: agent.enabled,
    default: agent.default,
  }
}
