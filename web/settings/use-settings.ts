import { useEffect, useReducer, useRef } from "react"
import { AGENT_PREFERENCES_PATH, type AgentPreferences } from "../../src/agent-preferences"
import type { ModelOption } from "../../src/models"
import { parseWorkspaceBranch, parseWorkspaceRepositoryURL } from "../../src/workspace-repository"
import { ApiError, api } from "../shared/api"
import {
  DEFAULT_MODEL, initialSettingsState, isDirty, isLoaded, isPending, reduceSettings,
  settingsPresentation, type SettingsDraft, type SettingsError,
} from "./machine"

function validPolicy(value: AgentPreferences) {
  return Number.isFinite(value.dailyBudgetUSD) && Number.isInteger(value.maxContainers) &&
    Boolean(value.permissions) && [value.permissions.allow, value.permissions.ask, value.permissions.deny].every(
      list => Array.isArray(list) && list.every(rule => typeof rule === "string"))
}

function readPreferences(value: AgentPreferences) {
  if (!value || typeof value.workspaceRepo !== "string" || typeof value.workspaceBranch !== "string" ||
    typeof value.model !== "string" || !Number.isInteger(value.pollSeconds) || typeof value.streaming !== "boolean" ||
    !Number.isSafeInteger(value.version) || !validPolicy(value)) {
    throw new Error("The agent settings could not be read. Try again.")
  }
  return value
}

function requestMessage(error: ApiError, fallback: string) {
  switch (error.status) {
    case 401: return "Your session expired. Sign in again."
    case 403: return "We couldn’t verify your agent access. Sign in again or ask your operator to check your account."
    case 400: return error.message
    case 409: return "Settings changed elsewhere. Copy any edits you want to keep before reloading."
    case 503: return error.message.startsWith("Ask your operator") ? error.message : fallback
    default: return fallback
  }
}

function failure(scope: SettingsError["scope"], cause: unknown): SettingsError {
  const offline = cause instanceof Error && /reach Aboiteau|timeout/i.test(cause.message)
  const fallback = scope === "load" ? "Couldn’t load your agent settings. Try again." : "Couldn’t confirm the save. Your edits are still here."
  if (cause instanceof ApiError) return { scope, offline, conflict: cause.status === 409, message: requestMessage(cause, fallback) }
  return { scope, offline, message: offline ? "Check your connection and try again." : fallback }
}

function invalidDraft(draft: SettingsDraft): SettingsError | undefined {
  if (draft.repositoryMode === "choose") return
  try { parseWorkspaceRepositoryURL(draft.workspaceRepo.trim()) } catch {
    return { scope: "save", offline: false, field: "workspaceRepo", message: "Use a GitHub URL like https://github.com/owner/repo without credentials or query parameters." }
  }
  try { parseWorkspaceBranch(draft.workspaceBranch.trim()) } catch {
    return { scope: "save", offline: false, field: "workspaceBranch", message: "Use a branch name such as main or release/v2." }
  }
  return undefined
}

function updateBody(draft: SettingsDraft, saved: AgentPreferences) {
  const useRepo = draft.repositoryMode === "default"
  return {
    expectedVersion: saved.version,
    workspaceRepo: useRepo ? draft.workspaceRepo.trim() : "",
    workspaceBranch: useRepo ? draft.workspaceBranch.trim() : saved.workspaceBranch,
    model: draft.model,
    streaming: draft.streaming,
    pollSeconds: Number(draft.pollSeconds),
  }
}

// The shared browser client owns the session cookie and CSRF header.
const sessionMarker = "session"
const timeout = () => AbortSignal.timeout(15_000)
export function useSettings() {
  const [state, dispatch] = useReducer(reduceSettings, sessionMarker, initialSettingsState)
  const busy = useRef(false)
  const { draft, saved, error } = state
  const dirty = isDirty(state)

  function update<K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) {
    dispatch({ type: "patch-draft", patch: { [key]: value } })
  }

  async function load() {
    if (busy.current) return
    busy.current = true
    dispatch({ type: "load-start" })
    try {
      const [preferences, catalogue] = await Promise.all([
        api<AgentPreferences>("", AGENT_PREFERENCES_PATH, { signal: timeout() }).then(readPreferences),
        api<{ models: ModelOption[]; recommended: string }>("", "/api/models", { signal: timeout() }).catch(() => null),
      ])
      const models = Array.isArray(catalogue?.models) ? catalogue.models.filter(model =>
        model && typeof model.ref === "string" && typeof model.providerID === "string" && typeof model.name === "string") : []
      dispatch({ type: "load-success", settings: preferences, models, recommended: catalogue?.recommended || DEFAULT_MODEL, token: sessionMarker })
    } catch (cause) {
      dispatch({ type: "load-failure", error: failure("load", cause) })
    } finally {
      busy.current = false
    }
  }

  async function save() {
    if (busy.current || !saved || !dirty || error?.conflict) return
    const invalid = invalidDraft(draft)
    if (invalid) {
      dispatch({ type: "save-failure", error: invalid })
      if (invalid.field) document.getElementById(invalid.field)?.focus()
      return
    }
    const body = updateBody(draft, saved)
    busy.current = true
    dispatch({ type: "save-start" })
    try {
      const result = await api<AgentPreferences>("", AGENT_PREFERENCES_PATH, { method: "PUT", body, signal: timeout() })
      dispatch({ type: "save-success", settings: readPreferences(result), token: sessionMarker })
    } catch (cause) {
      dispatch({ type: "save-failure", error: failure("save", cause) })
    } finally {
      busy.current = false
    }
  }

  /**
   * @effect Read preferences for the session that owns this mounted form.
   * @effect-deps none
   * @effect-side-effects Fetch the model catalogue and current preferences.
   * @effect-why-not-loader The form mounts after browser session verification.
   */
  useEffect(() => { void load() }, [])
  /**
   * @effect Ask before leaving a page with unsaved changes.
   * @effect-deps dirty
   * @effect-side-effects Attach and remove the beforeunload event listener.
   * @effect-why-not-loader The browser owns navigation prompts.
   */
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  return {
    ...state, update, loaded: isLoaded(state), pending: isPending(state), dirty,
    presentation: settingsPresentation(state), load, save,
    discard: () => dispatch({ type: "discard" }),
  }
}

export type SettingsState = ReturnType<typeof useSettings>
