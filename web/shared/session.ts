/**
 * Browser session client.
 *
 * The session cookie is the only credential the web surface holds: every
 * request sends it ("credentials: include") and writes carry the
 * session-derived CSRF header. No token is ever put in browser storage, the
 * URL or the DOM.
 *
 * The session state lives in one small external store so the header, the app
 * page and any form share a single /api/session answer instead of each
 * fetching their own.
 */
import { useEffect, useSyncExternalStore } from "react"

export type SessionUser = { id: string; email: string }

export type BrowserSession = {
  user: SessionUser
  session: { id: string }
  /** Tenant/agent binding the server resolved for this session, if any. */
  binding: unknown
  /** HMAC derived from the session id; sent on every non-GET API request. */
  csrfToken: string
}

export type SessionState =
  | { status: "loading" }
  | { status: "signed-in"; session: BrowserSession }
  | { status: "signed-out" }
  | { status: "error"; message: string }

export class SessionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = "SessionError"
  }
}

type AuthContext =
  | "session"
  | "sign-in"
  | "sign-up"
  | "sign-out"
  | "verify"
  | "reset"
  | "request-reset"

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
const NETWORK_MESSAGE = "Couldn’t reach Aboiteau. Check your connection and try again."

/** In memory only: the CSRF token is derived from the session, never stored. */
let csrfToken: string | null = null

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

/** Shape-check a /api/session answer; null means unreadable, never "signed in anyway". */
function parseSession(value: unknown): BrowserSession | null {
  const body = record(value)
  const user = record(body.user)
  const session = record(body.session)
  const csrf = body.csrfToken
  if (typeof user.id !== "string" || typeof user.email !== "string") return null
  if (typeof session.id !== "string" || typeof csrf !== "string" || csrf.length === 0) return null
  return {
    user: { id: user.id, email: user.email },
    session: { id: session.id },
    binding: body.binding ?? null,
    csrfToken: csrf,
  }
}

/** One validated session answer, or null when the server said 401. */
export async function readSession(signal?: AbortSignal): Promise<BrowserSession | null> {
  let response: Response
  try {
    response = await fetch("/api/session", {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new SessionError(0, NETWORK_MESSAGE)
  }
  if (response.status === 401) {
    csrfToken = null
    return null
  }
  if (!response.ok) throw await authError(response, "session")
  const session = parseSession(await response.json().catch(() => null))
  if (!session) {
    throw new SessionError(response.status, "The server returned an unreadable session. Try again.")
  }
  csrfToken = session.csrfToken
  return session
}

const FIXED_MESSAGES: Partial<Record<AuthContext, string>> = {
  session: "Your session is unavailable. Sign in again.",
  "sign-out": "Signing out failed. Check your connection and try again.",
  verify: "This verification link is invalid or has expired. Sign in to request a new one.",
  reset: "This reset link is invalid or has expired. Request a new one.",
}

function signInMessage(status: number, code: string): string | undefined {
  if (status === 403 && /EMAIL_NOT_VERIFIED/i.test(code)) {
    return "Verify your email address before signing in. Check your inbox for the link."
  }
  return status === 400 || status === 401 ? "Email or password is incorrect." : undefined
}

/** Error copy per flow: fixed strings, never server internals or account existence. */
function contextMessage(context: AuthContext, status: number, code: string): string | undefined {
  if (status === 429) return "Too many attempts. Wait a minute and try again."
  if (status >= 500) return "Aboiteau is unavailable right now. Try again in a moment."
  if (context === "sign-in") return signInMessage(status, code)
  if (context === "sign-up") {
    return status === 400 || status === 422
      ? "Check the email address and use a password of at least 12 characters."
      : undefined
  }
  return FIXED_MESSAGES[context]
}

async function authError(response: Response, context: AuthContext): Promise<SessionError> {
  const body = record(await response.json().catch(() => null))
  const code = typeof body.code === "string" ? body.code : ""
  return new SessionError(
    response.status,
    contextMessage(context, response.status, code) ?? "Something went wrong. Try again.",
  )
}

/**
 * Fetch with the browser session: cookies always, and the CSRF header on
 * writes. The CSRF token is read from /api/session when it is not known yet.
 */
export async function sessionFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? (init.body === undefined ? "GET" : "POST")).toUpperCase()
  const headers = new Headers(init.headers)
  if (!SAFE_METHODS.has(method)) {
    if (!csrfToken) await readSession().catch(() => null)
    if (csrfToken) headers.set("x-csrf-token", csrfToken)
  }
  return fetch(path, {
    ...init,
    method,
    headers,
    credentials: "include",
    cache: "no-store",
  })
}

function authHeaders(body: unknown, method: string): Headers {
  const headers = new Headers({ accept: "application/json" })
  if (body !== undefined) headers.set("content-type", "application/json")
  if (!SAFE_METHODS.has(method.toUpperCase()) && csrfToken) headers.set("x-csrf-token", csrfToken)
  return headers
}

/** A 2xx, or the redirect a verification link answers with. */
function allowedResponse(response: Response, context: AuthContext): boolean {
  if (response.ok) return true
  if (context !== "verify") return false
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)
}

async function authRequest(
  path: string,
  context: AuthContext,
  options: { method?: string; body?: unknown; redirect?: "follow" | "error" | "manual" } = {},
): Promise<Response> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST")
  const headers = authHeaders(options.body, method)
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(60_000),
      ...(options.redirect ? { redirect: options.redirect } : {}),
    })
  } catch {
    throw new SessionError(0, NETWORK_MESSAGE)
  }
  if (!allowedResponse(response, context)) throw await authError(response, context)
  return response
}

// ── Auth flows ──────────────────────────────────────────────────

/** Sign up. The server answers the same pending state for a new and a known address. */
export async function signUp(input: { email: string; password: string; name?: string }): Promise<void> {
  const name = input.name?.trim()
  await authRequest("/api/auth/sign-up/email", "sign-up", {
    body: { email: input.email.trim(), password: input.password, ...(name ? { name } : {}) },
  })
}

/** Sign in and publish the resulting session to every subscriber. */
export async function signIn(email: string, password: string): Promise<BrowserSession> {
  await authRequest("/api/auth/sign-in/email", "sign-in", {
    body: { email: email.trim(), password },
  })
  csrfToken = null
  const session = await readSession()
  if (!session) throw new SessionError(401, "The sign-in did not create a session. Try again.")
  publish({ status: "signed-in", session })
  return session
}

/** Sign out on the server, then drop the local session state. */
export async function signOut(): Promise<void> {
  try {
    await authRequest("/api/auth/sign-out", "sign-out", { body: {} })
  } catch (error) {
    // An already-expired session is signed out; anything else is a real failure.
    if (!(error instanceof SessionError) || error.status !== 401) throw error
  }
  csrfToken = null
  publish({ status: "signed-out" })
}

/** Send a reset link; the answer never says whether the address exists. */
export async function requestPasswordReset(email: string): Promise<void> {
  await authRequest("/api/auth/request-password-reset", "request-reset", {
    body: { email: email.trim() },
  })
}

/** Set a new password from a reset link. The server revokes old sessions. */
export async function resetPassword(token: string, newPassword: string): Promise<void> {
  await authRequest("/api/auth/reset-password", "reset", { body: { token, newPassword } })
  csrfToken = null
  publish({ status: "signed-out" })
}

/**
 * Verify a link token. The endpoint answers with a redirect (or JSON), and a
 * successful verification also signs the browser in, so the shared session is
 * refreshed afterwards.
 */
export async function verifyEmail(token: string): Promise<void> {
  const path = "/api/auth/verify-email?token=" + encodeURIComponent(token)
  const response = await authRequest(path, "verify", { redirect: "manual" })
  const location = response.headers.get("location") ?? ""
  if (location) {
    let failed = false
    try {
      failed = new URL(location, "https://placeholder.invalid").searchParams.has("error")
    } catch {
      failed = false
    }
    if (failed) throw new SessionError(response.status, "This verification link is invalid or has expired. Sign in to request a new one.")
  }
  // A successful verification signs the browser in; no session means the link
  // did not verify, even when the redirect hid the reason.
  if (!(await refreshSession(true))) {
    throw new SessionError(400, "This verification link is invalid or has expired. Sign in to request a new one.")
  }
}

// ── Shared session store ────────────────────────────────────────

let snapshot: SessionState = { status: "loading" }
const listeners = new Set<() => void>()
let inFlight: Promise<BrowserSession | null> | null = null
let generation = 0

function publish(next: SessionState): void {
  snapshot = next
  for (const listener of listeners) listener()
}

export function sessionSnapshot(): SessionState {
  return snapshot
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Read /api/session once and publish the result; shared by all callers. */
export function refreshSession(force = false): Promise<BrowserSession | null> {
  if (!force && inFlight) return inFlight
  const current = ++generation
  inFlight = readSession()
    .then((session) => {
      publish(session ? { status: "signed-in", session } : { status: "signed-out" })
      return session
    })
    .catch((error: unknown) => {
      publish({
        status: "error",
        message: error instanceof Error ? error.message : "The session is unavailable.",
      })
      return null
    })
    .finally(() => {
      if (generation === current) inFlight = null
    })
  return inFlight
}

/** Session state for rendering, shared across the page; fetches when first used. */
export function useSession(): SessionState & { refresh(force?: boolean): Promise<BrowserSession | null> } {
  const state = useSyncExternalStore(subscribeSession, sessionSnapshot, sessionSnapshot)
  /**
   * @effect Ask the server for the session once, when the first subscriber mounts.
   * @effect-deps state.status
   * @effect-side-effects One GET /api/session request.
   * @effect-why-not-loader The session cookie is only visible in the browser.
   */
  useEffect(() => {
    if (state.status === "loading") void refreshSession()
  }, [state.status])
  return { ...state, refresh: refreshSession }
}
