import { useEffect, useLayoutEffect, useReducer, useRef } from "react"
import { AGENT_PREFERENCES_PATH, type AgentPreferences } from "../../src/agent-preferences"
import { parseWorkspaceBranch, parseWorkspaceRepositoryURL } from "../shared/contracts/workspace-repository"
import { ApiError } from "../shared/api"
import { agentApi } from "./agent-api"
import { internetError, internetPatch, validInternet } from "./internet-draft"
import { invalidPolicy, policyPatch } from "./policy-draft"
import {
  initialSettingsState, isDirty, isLoaded, isPending, reduceSettings,
  settingsPresentation, type SettingsDraft, type SettingsError,
} from "./machine"

function validRules(list: unknown) {
  return Array.isArray(list) && list.every(rule => typeof rule === "string")
}

function validBounds({ policyBounds: bounds }: AgentPreferences) {
  if (bounds === undefined) return true
  if (!bounds?.permissions || !Number.isFinite(bounds.dailyBudgetUSD) || !Number.isInteger(bounds.maxContainers)) return false
  const { allow, ask, deny } = bounds.permissions
  return (allow === null || validRules(allow)) && [ask, deny, bounds.mandatoryDeny].every(validRules)
}

function validPolicy(value: AgentPreferences) {
  return Number.isFinite(value.dailyBudgetUSD) && Number.isInteger(value.maxContainers) &&
    Boolean(value.permissions) && [value.permissions.allow, value.permissions.ask, value.permissions.deny].every(validRules) &&
    validBounds(value) && validInternet(value)
}

function readPreferences(value: AgentPreferences) {
  if (!value || typeof value.workspaceRepo !== "string" || typeof value.workspaceBranch !== "string" ||
    typeof value.model !== "string" || !Number.isInteger(value.pollSeconds) || typeof value.streaming !== "boolean" ||
    !Number.isSafeInteger(value.version) || !validPolicy(value)) {
    throw new Error("The agent settings could not be read. Try again.")
  }
  return value
}

function isModelError({ details }: ApiError) {
  return details && typeof details === "object" && "field" in details && details.field === "model"
}

function requestMessage(error: ApiError, fallback: string) {
  if (isModelError(error)) {
    return "Couldn’t verify this model. Refresh models and check your provider connection before saving."
  }
  switch (error.status) {
    case 401: return "Your session expired. Sign in again."
    case 403: return "We couldn’t verify your agent access. Sign in again or ask your operator to check your account."
    case 400: return error.message
    case 409: return "Settings changed elsewhere. Copy any edits you want to keep before reloading."
    case 503: return error.message.startsWith("Ask your operator") ? error.message : fallback
    default: return fallback
  }
}

function errorField({ details }: ApiError): SettingsError["field"] {
  if (!details || typeof details !== "object" || !("field" in details)) return
  const { field } = details
  if (field === "internet") return field
  if (field === "dailyBudgetUSD" || field === "maxContainers" || field === "allow" || field === "ask" || field === "deny") return field
  return undefined
}

function failure(scope: SettingsError["scope"], cause: unknown): SettingsError {
  const offline = cause instanceof Error && /reach Aboiteau|timeout/i.test(cause.message)
  const fallback = scope === "load" ? "Couldn’t load your agent settings. Try again." : "Couldn’t confirm the save. Your edits are still here."
  if (cause instanceof ApiError) return { scope, offline, field: errorField(cause), conflict: cause.status === 409, message: requestMessage(cause, fallback) }
  return { scope, offline, message: offline ? "Check your connection and try again." : fallback }
}

function invalidDraft(draft: SettingsDraft, saved: AgentPreferences): SettingsError | undefined {
  const internet = internetError(draft)
  if (internet) return { scope: "save", offline: false, field: "internet", message: internet }
  const policy = invalidPolicy(draft, saved)
  if (policy) return { scope: "save", offline: false, ...policy }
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
    ...policyPatch(draft, saved),
    ...internetPatch(draft, saved),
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
const timeout = (verifyModel = false) => AbortSignal.timeout(verifyModel ? 90_000 : 15_000)
export function useSettings(managing = false) {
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
      const preferences = await agentApi<AgentPreferences>(AGENT_PREFERENCES_PATH, { signal: timeout() })
      dispatch({ type: "load-success", settings: readPreferences(preferences), token: sessionMarker })
    } catch (cause) {
      dispatch({ type: "load-failure", error: failure("load", cause) })
    } finally {
      busy.current = false
    }
  }

  /**
   * @effect Focus the invalid field after a failed submission re-enables the form.
   * @effect-deps error
   * @effect-side-effects The browser reveals the field with its inline error.
   * @effect-why-not-loader The field is disabled while a save request is pending.
   */
  useLayoutEffect(() => {
    if (error?.field) document.getElementById(error.field)?.focus()
  }, [error])

  async function save() {
    if (busy.current || !saved || !dirty || error?.conflict) return
    const invalid = invalidDraft(draft, saved)
    if (invalid) return dispatch({ type: "save-failure", error: invalid })
    const body = updateBody(draft, saved)
    busy.current = true
    dispatch({ type: "save-start" })
    try {
      const result = await agentApi<AgentPreferences>(AGENT_PREFERENCES_PATH, { method: "PUT", body, signal: timeout(saved.model !== draft.model) })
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
   * @effect-side-effects Fetch only preferences so a slow provider catalogue cannot block the settings page.
   * @effect-why-not-loader The form mounts after browser session verification.
   */
  useEffect(() => { void load() }, [])
  /**
   * @effect Ask before leaving a page with unsaved changes.
   * @effect-deps dirty, managing
   * @effect-side-effects Attach and remove the beforeunload event listener.
   * @effect-why-not-loader The browser owns navigation prompts.
   */
  useEffect(() => {
    if (!dirty && !managing) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty, managing])

  return {
    ...state, update, managing, loaded: isLoaded(state), pending: isPending(state), dirty,
    presentation: settingsPresentation(state), load, save,
    discard: () => dispatch({ type: "discard" }),
  }
}

export type SettingsState = ReturnType<typeof useSettings>
