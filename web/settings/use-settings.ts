import { useEffect, useReducer, useRef } from "react"
import { validateSettings, type HarnessSettings } from "../../src/settings"
import type { ModelOption } from "../../src/models"
import { ApiError, api } from "../shared/api"
import {
  DEFAULT_MODEL,
  initialSettingsState,
  isAuthenticated,
  isDirty,
  isLoaded,
  isPending,
  isTokenChanged,
  reduceSettings,
  settingsPresentation,
  type SettingsDraft,
  type SettingsError,
} from "./machine"

export type { PermissionKind, SettingsDraft } from "./machine"

export const ruleLines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)

class SettingsRequestError extends Error {
  constructor(
    message: string,
    readonly offline = false
  ) {
    super(message)
  }
}

function isSettings(value: unknown): value is HarnessSettings {
  if (!value || typeof value !== "object") return false
  const item = value as Record<string, unknown>
  const permissions = item.permissions as Record<string, unknown> | undefined
  return (
    typeof item.workspaceRepo === "string" &&
    typeof item.workspaceBranch === "string" &&
    typeof item.model === "string" &&
    typeof item.pollSeconds === "number" &&
    typeof item.streaming === "boolean" &&
    typeof item.dailyBudgetUSD === "number" &&
    typeof item.maxContainers === "number" &&
    typeof item.version === "number" &&
    !!permissions &&
    ["allow", "ask", "deny"].every(
      (kind) =>
        Array.isArray(permissions[kind]) &&
        (permissions[kind] as unknown[]).every((rule) => typeof rule === "string")
    )
  )
}

/**
 * The web surface holds no credential of its own: the session cookie
 * authorizes these requests, so the shared client's token argument stays empty.
 */
async function request<T>(path: string, body?: unknown): Promise<T> {
  try {
    return await api<T>("", path, {
      ...(body === undefined ? {} : { method: "PUT", body }),
      signal: AbortSignal.timeout(15000),
    })
  } catch (cause) {
    if (cause instanceof ApiError) {
      throw new SettingsRequestError(
        cause.status === 401 ? "Your session expired. Sign in again to load settings." : cause.message
      )
    }
    const offline = cause instanceof Error && /reach Aboiteau/.test(cause.message)
    throw new SettingsRequestError(
      offline
        ? "Couldn’t reach Aboiteau. Check your connection and try again. Your changes are still here."
        : cause instanceof Error
          ? cause.message
          : "The request failed. Try again.",
      offline
    )
  }
}

/**
 * The branch field is disabled while no repository is set; keep the stored branch
 * instead of submitting an empty (invalid) branch name.
 */
function branchForDraft(draft: SettingsDraft, saved: HarnessSettings | null): string {
  if (!draft.workspaceRepo.trim()) return saved?.workspaceBranch ?? ""
  return draft.workspaceBranch.trim()
}

/**
 * The settings machine still names one string "token". The web app has no
 * credential, so a fixed in-memory marker keeps its loaded/unchanged
 * selectors meaningful without ever holding a secret.
 */
const SESSION_MARKER = "session"

export function useSettings(enabled = false) {
  const [state, dispatch] = useReducer(reduceSettings, SESSION_MARKER, initialSettingsState)
  const busy = useRef(false)
  const {
    draft,
    saved,
    models,
    recommended,
    catalogueAvailable,
    storageAvailable,
    status,
    error,
  } = state
  const loaded = isLoaded(state)
  const pending = isPending(state)
  const dirty = isDirty(state)
  const authenticated = isAuthenticated(state)
  const tokenChanged = isTokenChanged(state)
  const presentation = settingsPresentation(state)

  function update<K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) {
    dispatch({
      type: "patch-draft",
      patch: { [key]: value } as Partial<SettingsDraft>,
    })
  }

  async function load() {
    if (busy.current || dirty) return
    busy.current = true
    dispatch({ type: "load-start" })
    try {
      const [settingsResult, catalogueResult] = await Promise.allSettled([
        request<HarnessSettings>("/api/settings"),
        request<{ models: ModelOption[]; recommended: string }>("/api/models"),
      ])
      if (settingsResult.status === "rejected") throw settingsResult.reason
      const settings = settingsResult.value
      // Defaults may be incomplete until the first save; check shape, not input validity.
      if (!isSettings(settings))
        throw new SettingsRequestError("The saved settings could not be read. Try loading again.")
      const catalogue =
        catalogueResult.status === "fulfilled" &&
        Array.isArray(catalogueResult.value.models) &&
        catalogueResult.value.models.length
          ? {
              models: catalogueResult.value.models,
              recommended: catalogueResult.value.recommended || DEFAULT_MODEL,
            }
          : { models: [], recommended: DEFAULT_MODEL }
      dispatch({
        type: "load-success",
        settings,
        models: catalogue.models,
        recommended: catalogue.recommended,
        token: SESSION_MARKER,
      })
    } catch (cause) {
      const failure: SettingsError = {
        scope: "load",
        message: cause instanceof Error ? cause.message : "Couldn’t load settings. Try again.",
        offline: cause instanceof SettingsRequestError && cause.offline,
      }
      dispatch({ type: "load-failure", error: failure })
    } finally {
      busy.current = false
    }
  }

  async function save() {
    if (busy.current || !authenticated || !saved || tokenChanged || !dirty) return
    const payload = {
      workspaceRepo: draft.workspaceRepo.trim(),
      workspaceBranch: branchForDraft(draft, saved),
      model: draft.model.trim(),
      pollSeconds: Number(draft.pollSeconds),
      streaming: draft.streaming,
      dailyBudgetUSD: Number(draft.dailyBudgetUSD),
      maxContainers: Number(draft.maxContainers),
      permissions: {
        allow: ruleLines(draft.permissions.allow),
        ask: ruleLines(draft.permissions.ask),
        deny: ruleLines(draft.permissions.deny),
      },
    }
    const validated = validateSettings(payload, saved)
    if (!validated.ok) {
      dispatch({
        type: "save-failure",
        error: { scope: "save", message: validated.error, offline: false },
      })
      return
    }
    busy.current = true
    dispatch({ type: "save-start" })
    try {
      const settings = await request<HarnessSettings>("/api/settings", payload)
      if (!isSettings(settings))
        throw new SettingsRequestError(
          "The save response could not be read. Reload settings to check the saved values."
        )
      dispatch({ type: "save-success", settings, token: SESSION_MARKER })
    } catch (cause) {
      const failure: SettingsError = {
        scope: "save",
        message:
          cause instanceof Error
            ? cause.message
            : "Couldn’t save settings. Your changes are still here.",
        offline: cause instanceof SettingsRequestError && cause.offline,
      }
      dispatch({ type: "save-failure", error: failure })
    } finally {
      busy.current = false
    }
  }

  // The page decides when a session exists; only then is there anything to load.
  useEffect(() => {
    if (enabled) void load()
  }, [enabled])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  return {
    draft,
    update,
    saved,
    loaded,
    status,
    error,
    dirty,
    pending,
    authenticated,
    tokenChanged,
    models,
    recommended,
    catalogueAvailable,
    storageAvailable,
    presentation,
    load,
    save,
  }
}
