import { useCallback, useEffect, useReducer } from "react"
import { agentApi } from "./agent-api"

type Snapshot<T> = { data: T; freshness: string }
type Resource<T> = { status: "loading" } | { status: "error" } | ({ status: "ready" } & Snapshot<T>)
type RequestState<T> = { revision: number; resource: Resource<T> }
type Event<T> = { type: "refresh" } | { type: "error"; revision: number } | { type: "success"; revision: number; snapshot: Snapshot<T> }

function reduceResource<T>(state: RequestState<T>, event: Event<T>): RequestState<T> {
  if (event.type === "refresh") return { revision: state.revision + 1, resource: { status: "loading" } }
  if (event.revision !== state.revision || state.resource.status !== "loading") return state
  return { ...state, resource: event.type === "error" ? { status: "error" } : { status: "ready", ...event.snapshot } }
}

function metadata(value: unknown) {
  if (!value || typeof value !== "object" || !("cache" in value)) return ""
  const { cache } = value
  if (!cache || typeof cache !== "object" || !("status" in cache) || !("asOf" in cache)) throw new Error()
  return cache
}

function freshness(value: unknown, refresh: boolean) {
  const cache = metadata(value)
  if (!cache) return ""
  if (cache.status !== "live" && (cache.status !== "cached" || refresh)) throw new Error()
  if (typeof cache.asOf !== "number" || !Number.isFinite(cache.asOf)) throw new Error()
  const time = new Date(cache.asOf).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  return (cache.status === "cached" ? "Cached" : "Live") + " · " + time
}

/** Reloading a provider resource must never replace the user's preferences draft. */
export function useAgentResource<T>(path: string, parse: (value: unknown) => T) {
  const [{ revision, resource }, dispatch] = useReducer(reduceResource<T>, { revision: 0, resource: { status: "loading" } })
  const refresh = useCallback(() => dispatch({ type: "refresh" }), [])
  /**
   * @effect Fetch a session-scoped OpenCode resource on entry and explicit refresh.
   * @effect-deps path, parse, revision
   * @effect-side-effects Cancel an obsolete connection or model catalogue request.
   * @effect-why-not-loader Settings can refresh without losing an in-progress edit.
   */
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
    const url = revision === 0 ? path : path + "?refresh=1"
    void agentApi<unknown>(url, { signal }).then(value => {
      const snapshot = { data: parse(value), freshness: freshness(value, revision > 0) }
      if (!controller.signal.aborted) dispatch({ type: "success", snapshot, revision })
    }).catch(() => {
      if (!controller.signal.aborted) dispatch({ type: "error", revision })
    })
    return () => controller.abort()
  }, [path, parse, revision])
  return { ...resource, refresh }
}
