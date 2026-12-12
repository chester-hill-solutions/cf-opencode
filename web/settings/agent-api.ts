import { api } from "../shared/api"
import { sessionSnapshot } from "../shared/session"

/** Only mount agent requests in an authenticated session. The shared client
 * binds each request to the session ID and active agent epoch. */
export function agentApi<T>(path: string, init: Parameters<typeof api>[2] = {}) {
  if (sessionSnapshot().status !== "signed-in") return Promise.reject(new Error("Sign in again."))
  return api<T>("", path, init)
}
