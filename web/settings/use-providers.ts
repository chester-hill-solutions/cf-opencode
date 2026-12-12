import { useCallback, useEffect, useRef, useReducer } from "react"
import type { AgentIntegration, AgentOAuthAttempt, AgentOAuthStatus } from "../../src/agent-providers"
import { agentApi } from "./agent-api"
import { useAgentResource } from "./use-agent-resource"

const path = "/api/agent/integrations"
type Method = AgentIntegration["methods"][number]
type Credential = AgentIntegration["connections"][number]
type Action =
  | { kind: "key"; provider: AgentIntegration; replace?: string }
  | { kind: "disconnect"; provider: AgentIntegration; credential: Credential }
  | { kind: "oauth"; provider: AgentIntegration; method: Method; replace?: string }
  | { kind: "attempt"; provider: AgentIntegration; attempt: AgentOAuthAttempt }

type Operation =
  | { status: "idle" | "success" | "error"; message: string }
  | { status: "editing" | "pending"; action: Action }

type OperationEvent =
  | { type: "finish"; status: "error" | "success"; message: string }
  | { type: "edit" | "submit"; action: Action }
  | { type: "cancel" }

function reduceOperation(state: Operation, event: OperationEvent): Operation {
  switch (event.type) {
    case "finish": return { status: event.status, message: event.message }
    case "edit": return { status: "editing", action: event.action }
    case "submit": return { status: "pending", action: event.action }
    case "cancel": return state.status === "editing" ? { status: "idle", message: "" } : state
  }
}

function readProviders(value: unknown): AgentIntegration[] {
  if (!value || typeof value !== "object" || !("data" in value) || !Array.isArray(value.data)) throw new Error()
  return value.data.filter(item => typeof item?.id === "string" && typeof item.name === "string" &&
    Array.isArray(item.methods) && Array.isArray(item.connections))
}

function connectionPath(provider: AgentIntegration) {
  return path + "/" + encodeURIComponent(provider.id)
}

function attemptPath(action: Extract<Action, { kind: "attempt" }>) {
  return connectionPath(action.provider) + "/connect/oauth/" + encodeURIComponent(action.attempt.attemptID)
}

function validate(result: AgentOAuthAttempt) {
  const url = new URL(result.url)
  if (url.protocol !== "https:" || url.username || url.password || !result.attemptID ||
    !Number.isSafeInteger(result.time.expires) || result.time.expires <= Date.now()) throw new Error()
  return result
}

async function mutate(action: Action, value: string, signal: AbortSignal, cancel: boolean) {
  const base = connectionPath(action.provider)
  switch (action.kind) {
    case "key":
      await agentApi(base + "/connect/key", { body: { key: value, replace: action.replace }, signal })
      return
    case "disconnect":
      await agentApi(base + "/connections/" + encodeURIComponent(action.credential.id), { method: "DELETE", signal })
      return
    case "oauth": {
      const body = { methodID: action.method.id, replace: action.replace }
      return validate(await agentApi<AgentOAuthAttempt>(base + "/connect/oauth", { body, signal }))
    }
    case "attempt":
      if (cancel) {
        await agentApi(attemptPath(action), { method: "DELETE", signal })
        return
      }
      await agentApi(attemptPath(action) + "/complete", { body: { code: value }, signal })
      return { ...action.attempt, mode: "auto" as const, paste: undefined }
  }
}

type Finish = (status: "error" | "success", message: string) => void

function useSignInStatus(action: Action | undefined, finish: Finish) {
  /**
   * @effect Observe a browser-initiated provider login until the server confirms it.
   * @effect-deps action, finish
   * @effect-side-effects Cancel the timer and in-flight request on cancel, account change or completion.
   * @effect-why-not-loader OAuth returns in another tab and expires independently of this page.
   */
  useEffect(() => {
    if (action?.kind !== "attempt") return
    const target = attemptPath(action)
    const controller = new AbortController()
    const expired = () => finish("error", "Sign-in expired. Check your connections before starting again.")
    const expiry = setTimeout(expired, Math.max(0, action.attempt.time.expires - Date.now()))
    let failures = 0
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
        const { status } = await agentApi<AgentOAuthStatus>(target, { body: {}, signal })
        if (controller.signal.aborted) return
        if (status === "complete") return finish("success", "Sign-in finished.")
        if (status === "expired") return expired()
        if (status !== "pending") return finish("error", "Sign-in failed. Try again.")
        failures = 0
      } catch {
        if (controller.signal.aborted) return
        if (++failures >= 3) return finish("error", "Couldn’t confirm sign-in. Check your connections before trying again.")
      }
      timer = setTimeout(() => void poll(), 2500)
    }
    if (action.attempt.mode === "auto") void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
      clearTimeout(expiry)
    }
  }, [action, finish])
}

export function useProviders(refreshModels: () => void) {
  const catalogue = useAgentResource(path, readProviders)
  const { refresh } = catalogue
  const [operation, dispatch] = useReducer(reduceOperation, { status: "idle", message: "" })
  const request = useRef<AbortController | null>(null)
  const refreshAll = useCallback(() => {
    refresh()
    refreshModels()
  }, [refresh, refreshModels])
  const finish = useCallback<Finish>((status, message) => {
    dispatch({ type: "finish", status, message })
    refreshAll()
  }, [refreshAll])
  useSignInStatus(operation.status === "editing" ? operation.action : undefined, finish)
  /**
   * @effect Bind credential changes to the current settings page.
   * @effect-deps none
   * @effect-side-effects Abort unfinished requests on unmount.
   * @effect-why-not-loader Changes originate in the user's explicit provider actions.
   */
  useEffect(() => () => request.current?.abort(), [])

  async function run(action: Action, value = "", cancel = false) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    dispatch({ type: "submit", action })
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
      const attempt = await mutate(action, value, signal, cancel)
      if (controller.signal.aborted) return
      if (attempt) return dispatch({ type: "edit", action: { kind: "attempt", provider: action.provider, attempt } })
      finish("success", cancel ? "Sign-in cancelled." : action.provider.name + (action.kind === "disconnect" ? " disconnected." : " API key saved."))
    } catch {
      if (!controller.signal.aborted) finish("error", "Couldn’t confirm the provider change. Check your connections and try again.")
    } finally {
      request.current = null
    }
  }

  function start(action: Action) {
    if (action.kind === "oauth" && !action.replace) void run(action)
    else dispatch({ type: "edit", action })
  }

  function cancel(action: Action) {
    if (action.kind === "attempt") void run(action, "", true)
    else dispatch({ type: "cancel" })
  }

  return { operation, catalogue: { ...catalogue, refresh: refreshAll }, start, run, cancel, editing: "action" in operation }
}
export type ProviderState = ReturnType<typeof useProviders>
export type ProviderAction = Action
