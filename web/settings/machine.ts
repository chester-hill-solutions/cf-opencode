import type { AgentPreferences } from "../../src/agent-preferences"
import type { ModelOption } from "../../src/models"

export type SettingsDraft = {
  workspaceRepo: string
  workspaceBranch: string
  model: string
  pollSeconds: string
  streaming: boolean
  repositoryMode: "choose" | "default"
}

export type SettingsError = {
  scope: "load" | "save"
  message: string
  offline: boolean
  field?: string
  conflict?: boolean
}

export type SettingsTone = "neutral" | "success" | "warning" | "error" | "busy"

/**
 * One status for the whole settings surface. Everything else is either loaded
 * data, editable draft text or a derived selector. There is deliberately no
 * `loading`/`saving`/`loaded`/`error` boolean set.
 */
export type SettingsStatus =
  | "empty"
  | "loading"
  | "ready"
  | "saving"
  | "saved"
  | "load-error"
  | "save-error"

export type SettingsState = {
  status: SettingsStatus
  token: string
  activeToken: string
  draft: SettingsDraft
  saved: AgentPreferences | null
  error: SettingsError | null
  models: ModelOption[]
  recommended: string
  catalogueAvailable: boolean
  storageAvailable: boolean
}

export const DEFAULT_MODEL = "opencode/deepseek-v4.1-flash"

export const emptyDraft: SettingsDraft = {
  workspaceRepo: "",
  workspaceBranch: "",
  model: DEFAULT_MODEL,
  pollSeconds: "2",
  streaming: true,
  repositoryMode: "choose",
}

export function toDraft(settings: AgentPreferences): SettingsDraft {
  return {
    workspaceRepo: settings.workspaceRepo,
    workspaceBranch: settings.workspaceBranch,
    model: settings.model,
    pollSeconds: String(settings.pollSeconds),
    streaming: settings.streaming,
    repositoryMode: settings.workspaceRepo ? "default" : "choose",
  }
}

export function initialSettingsState(token = ""): SettingsState {
  return {
    status: "empty",
    token,
    activeToken: "",
    draft: emptyDraft,
    saved: null,
    error: null,
    models: [],
    recommended: DEFAULT_MODEL,
    catalogueAvailable: false,
    storageAvailable: true,
  }
}

export type SettingsEvent =
  | { type: "token"; token: string }
  | { type: "patch-draft"; patch: Partial<SettingsDraft> }
  | { type: "load-start" }
  | { type: "discard" }
  | {
      type: "load-success"
      settings: AgentPreferences
      models: ModelOption[]
      recommended: string
      token: string
    }
  | { type: "load-failure"; error: SettingsError }
  | { type: "save-start" }
  | { type: "save-success"; settings: AgentPreferences; token: string }
  | { type: "save-failure"; error: SettingsError }
  | { type: "storage-unavailable" }

type SaveEvent = Extract<SettingsEvent, { type: "save-start" | "save-success" | "save-failure" }>
type LoadEvent = Extract<SettingsEvent, { type: "load-start" | "load-success" | "load-failure" }>

function onSave(state: SettingsState, event: SaveEvent): SettingsState {
  if (!state.saved || state.error?.conflict) return state
  switch (event.type) {
    case "save-start":
      return isPending(state) ? state : { ...state, status: "saving", error: null }
    case "save-success":
      if (state.status !== "saving") return state
      return {
        ...state,
        status: "saved",
        activeToken: event.token,
        draft: toDraft(event.settings),
        saved: event.settings,
        error: null,
      }
    case "save-failure":
      return { ...state, status: "save-error", error: event.error }
  }
}

function onLoad(state: SettingsState, event: LoadEvent): SettingsState {
  switch (event.type) {
    case "load-start":
      return isPending(state) ? state : { ...state, status: "loading", error: null }
    case "load-success":
      return {
        ...state,
        status: "ready",
        activeToken: event.token,
        draft: toDraft(event.settings),
        saved: event.settings,
        error: null,
        models: event.models,
        recommended: event.recommended || DEFAULT_MODEL,
        catalogueAvailable: event.models.length > 0,
      }
    case "load-failure":
      if (state.saved) return { ...state, status: "save-error", error: { ...event.error, scope: "save", conflict: true } }
      return { ...state, status: "load-error", error: event.error }
  }
}

function edit(state: SettingsState, patch: Partial<SettingsDraft>): SettingsState {
  if (isPending(state)) return state
  const draft = { ...state.draft, ...patch }
  if ((state.status === "save-error" && !state.error?.conflict) || state.status === "saved") {
    return { ...state, draft, status: "ready", error: null }
  }
  return { ...state, draft }
}

function discard(state: SettingsState): SettingsState {
  if (!state.saved || isPending(state) || state.error?.conflict) return state
  return { ...state, draft: toDraft(state.saved), status: "ready", error: null }
}

export function reduceSettings(state: SettingsState, event: SettingsEvent): SettingsState {
  switch (event.type) {
    case "token":
      return { ...state, token: event.token }
    case "storage-unavailable":
      return { ...state, storageAvailable: false }
    case "discard":
      return discard(state)
    case "patch-draft":
      return edit(state, event.patch)
    case "load-start":
    case "load-success":
    case "load-failure":
      return onLoad(state, event)
    default:
      return onSave(state, event)
  }
}

export function isPending(state: SettingsState): boolean {
  return state.status === "loading" || state.status === "saving"
}

export function isLoaded(state: SettingsState): boolean {
  return state.saved !== null && state.status !== "load-error"
}

export function isDirty(state: SettingsState): boolean {
  if (!isLoaded(state) || state.saved === null) return false
  const saved = toDraft(state.saved)
  // Remember an optional checkout when switching modes, but compare only what will be sent.
  const draft = state.draft.repositoryMode === "choose"
    ? { ...state.draft, workspaceRepo: "", workspaceBranch: saved.workspaceBranch } : state.draft
  return JSON.stringify(draft) !== JSON.stringify(saved)
}

export function isAuthenticated(state: SettingsState): boolean {
  return isLoaded(state) && state.token.trim().length > 0
}

export function isTokenChanged(state: SettingsState): boolean {
  return isLoaded(state) && state.token.trim() !== state.activeToken
}

export type SettingsPresentation = {
  label: string
  tone: SettingsTone
}

function errorPresentation(error: SettingsError): SettingsPresentation {
  if (error.conflict) return { label: "reload needed", tone: "warning" }
  if (error.offline) return { label: "connection unavailable", tone: "error" }
  return { label: error.scope === "save" ? "save failed" : "load failed", tone: "error" }
}

/** The single state → presentation mapping. No if-chain over flags in components. */
export function settingsPresentation(state: SettingsState): SettingsPresentation {
  if (isPending(state)) {
    return {
      label: state.status === "loading" ? "loading…" : "saving…",
      tone: "busy",
    }
  }
  if (state.error) return errorPresentation(state.error)
  if (isTokenChanged(state)) return { label: "token changed", tone: "warning" }
  if (isDirty(state)) return { label: "unsaved changes", tone: "warning" }
  if (state.status === "saved") return { label: "saved", tone: "success" }
  if (isLoaded(state)) return { label: "loaded", tone: "success" }
  return { label: "not loaded", tone: "neutral" }
}
