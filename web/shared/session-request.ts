/**
 * The one GET /api/session request shape.
 *
 * Kept apart from the session store so DOM-free callers (the home-header probe)
 * share it without pulling React into their bundle. The browser session cookie
 * is the only credential; no token is read, stored or sent as a bearer.
 */
export function fetchSession(signal?: AbortSignal): Promise<Response> {
  return fetch("/api/session", {
    method: "GET",
    headers: { accept: "application/json" },
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  })
}
