import { useCallback, useEffect, useReducer } from "react"
import { api } from "../shared/api"

type Resource<T> = { status: "loading" } | { status: "error" } | { status: "ready"; data: T }
type RequestState<T> = { revision: number; resource: Resource<T> }
type Event<T> = { type: "refresh" } | { type: "error"; revision: number } | { type: "success"; revision: number; data: T }

function reduceResource<T>(state: RequestState<T>, event: Event<T>): RequestState<T> {
  if (event.type === "refresh") return { revision: state.revision + 1, resource: { status: "loading" } }
  if (event.revision !== state.revision || state.resource.status !== "loading") return state
  return { ...state, resource: event.type === "error" ? { status: "error" } : { status: "ready", data: event.data } }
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
    void api<unknown>("", path, { signal }).then(parse).then(data => {
      if (!controller.signal.aborted) dispatch({ type: "success", data, revision })
    }).catch(() => {
      if (!controller.signal.aborted) dispatch({ type: "error", revision })
    })
    return () => controller.abort()
  }, [path, parse, revision])
  return { ...resource, refresh }
}
