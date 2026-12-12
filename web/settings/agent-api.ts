import { useEffect } from "react"
import { api } from "../shared/api"
import { refreshSession, sessionSnapshot } from "../shared/session"
import { fetchSession } from "../shared/session-request"

/** Guard against an old tab using another session's ambient cookie.
 * This is an expected identity check. The cookie and CSRF still authenticate requests. */
export function agentApi<T>(path: string, init: Parameters<typeof api>[2] = {}) {
  const owner = sessionSnapshot()
  if (owner.status !== "signed-in") return Promise.reject(new Error("Sign in again."))
  const headers = new Headers(init.headers)
  headers.set("x-aboiteau-session-id", owner.session.session.id)
  return api<T>("", path, { ...init, headers })
}

async function revalidate(sessionID: string, signal: AbortSignal) {
  const response = await fetchSession(signal)
  if (signal.aborted) return
  if (response.status === 401) return refreshSession()
  if (!response.ok) return
  const body = await response.json() as { session?: { id?: string } }
  if (!signal.aborted && body?.session?.id !== sessionID) return refreshSession()
  return undefined
}

export function useSettingsIdentity(sessionID?: string) {
  /**
   * @effect Recheck session ownership on tab return and browser history restore.
   * @effect-deps sessionID
   * @effect-side-effects Cancel outstanding probes on tab switch or unmount.
   * @effect-why-not-loader Cookies may change in a separate tab while this editor is mounted.
   */
  useEffect(() => {
    if (!sessionID) return
    let controller: AbortController | undefined
    function check() {
      if (!sessionID) return
      controller?.abort()
      controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
      // A transient offline state must not erase an existing draft.
      void revalidate(sessionID, signal).catch(() => undefined)
    }
    window.addEventListener("focus", check)
    window.addEventListener("pageshow", check)
    return () => {
      controller?.abort()
      window.removeEventListener("focus", check)
      window.removeEventListener("pageshow", check)
    }
  }, [sessionID])
}
