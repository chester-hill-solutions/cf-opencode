/**
 * Browser session client.
 *
 * The session cookie is the only credential the web surface holds: every
 * signed-in request sends it ("credentials: include") and writes carry the
 * session-derived CSRF header. No token is ever put in browser storage, the
 * URL or the DOM.
 *
 * The session state lives in one small external store so the header, the app
 * page and any form share a single /api/session answer instead of each
 * fetching their own.
 */
import { useEffect, useSyncExternalStore } from "react"
import { fetchSession } from "./session-request"
import { clearAgentIntent, hasPendingWrites, notifyTabs, sameBinding, scopeKey, sessionAgents, trackWrite, watchTabs, type BrowserAgent } from "./agent-scope"
export { usePendingWorkRequests, type BrowserAgent } from "./agent-scope"

export type SessionUser = { id: string; email: string }

export type BrowserSession = {
  user: SessionUser
  session: { id: string }
  /** Tenant/agent binding the server resolved for this session, if any. */
  binding: unknown
  agents?: BrowserAgent[]
  agentScope?: string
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
    readonly verificationRequired = false,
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
  | "request-verification"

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
  const agents = sessionAgents(body.agents)
  if (agents === null || (body.agentScope !== undefined && typeof body.agentScope !== "string")) return null
  if (typeof user.id !== "string" || typeof user.email !== "string") return null
  if (typeof session.id !== "string" || typeof csrf !== "string" || csrf.length === 0) return null
  return {
    user: { id: user.id, email: user.email },
    session: { id: session.id },
    binding: body.binding ?? null,
    agents, agentScope: body.agentScope,
    csrfToken: csrf,
  }
}

/** One validated session answer, or null when the server said 401. */
async function loadSession(signal?: AbortSignal): Promise<BrowserSession | null> {
  let response: Response
  try {
    response = await fetchSession(signal)
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new SessionError(0, NETWORK_MESSAGE)
  }
  if (response.status === 401) return null
  if (!response.ok) throw await authError(response, "session")
  const session = parseSession(await response.json().catch(() => null))
  if (!session) {
    throw new SessionError(response.status, "The server returned an unreadable session. Try again.")
  }
  return session
}

export async function readSession(signal?: AbortSignal) {
  const current = generation
  const session = await loadSession(signal)
  if (current === generation) csrfToken = session?.csrfToken ?? null
  return session
}

const FIXED_MESSAGES: Partial<Record<AuthContext, string>> = {
  session: "Your session is unavailable. Sign in again.",
  "sign-out": "Signing out failed. Check your connection and try again.",
  verify: "This verification link is invalid or has expired. Sign in or request another link.",
  "request-verification": "Could not request a verification link. Check the address and try again.",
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
    context === "sign-in" && response.status === 403 && code === "EMAIL_NOT_VERIFIED",
  )
}

async function bindRequest(headers: Headers, write: boolean) {
  if (write && !csrfToken) await readSession().catch(() => null)
  if (write && csrfToken) headers.set("x-csrf-token", csrfToken)
  if (snapshot.status === "signed-in") {
    const { session } = snapshot
    headers.set("x-aboiteau-session-id", session.session.id)
    if (session.agentScope) headers.set("x-aboiteau-agent-scope", session.agentScope)
  }
}

/**
 * Fetch with the browser session: cookies always, and the CSRF header on
 * writes. The CSRF token is read from /api/session when it is not known yet.
 */
export async function sessionFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? (init.body === undefined ? "GET" : "POST")).toUpperCase()
  const headers = new Headers(init.headers)
  const write = !SAFE_METHODS.has(method)
  await bindRequest(headers, write)
  const send = () => fetch(path, { ...init, method, headers, credentials: "include", cache: "no-store" })
  const response = await (write ? trackWrite(send) : send())
  if (response.status === 409 && record(await response.clone().json().catch(() => null)).code === "agent_scope_changed") {
    // Refetch the authenticated identity, never replay an old request in the new scope.
    await refreshSession(true)
  }
  return response
}

export async function switchAgent(agent: Pick<BrowserAgent, "tenantID" | "agentID">): Promise<void> {
  if (snapshot.status !== "signed-in" || !snapshot.session.agentScope || hasPendingWrites()) {
    throw new SessionError(409, "Check your current agent before switching.")
  }
  const previous = snapshot.session
  const response = await sessionFetch("/api/session/agent", {
    method: "POST", body: JSON.stringify(agent), headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new SessionError(response.status, "Couldn’t switch agents.")
  const confirmed = await refreshSession(true)
  notifyTabs()
  if (!confirmed || confirmed.session.id !== previous.session.id || !sameBinding(confirmed, agent)) {
    throw new SessionError(409, "Couldn’t confirm your selected agent.")
  }
}

function authHeaders(body: unknown, method: string): Headers {
  const headers = new Headers({ accept: "application/json" })
  if (body !== undefined) headers.set("content-type", "application/json")
  if (!SAFE_METHODS.has(method.toUpperCase()) && csrfToken) headers.set("x-csrf-token", csrfToken)
  return headers
}

async function authRequest(
  path: string,
  context: AuthContext,
  options: { method?: string; body?: unknown; redirect?: "follow" | "error" | "manual" } = {},
): Promise<Response> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST")
  // Resend uses Better Auth's anonymous, non-enumerating response even when
  // another account is signed in in a different tab.
  const anonymous = context === "request-verification"
  const headers = authHeaders(options.body, method)
  if (anonymous) headers.delete("x-csrf-token")
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: anonymous ? "omit" : "include",
      cache: "no-store",
      signal: AbortSignal.timeout(60_000),
      ...(options.redirect ? { redirect: options.redirect } : {}),
    })
  } catch {
    throw new SessionError(0, NETWORK_MESSAGE)
  }
  if (!response.ok) throw await authError(response, context)
  return response
}

// ── Auth flows ──────────────────────────────────────────────────

/** Sign up. The server answers the same pending state for a new and a known address. */
export async function signUp(input: { email: string; password: string; name?: string }): Promise<void> {
  // Better Auth requires a string. The tenant service already supplies the
  // display fallback for accounts that did not provide a name.
  const name = input.name?.trim() ?? ""
  await authRequest("/api/auth/sign-up/email", "sign-up", {
    body: { email: input.email.trim(), password: input.password, name },
  })
}

/** Sign in and publish the resulting session to every subscriber. */
export async function signIn(email: string, password: string): Promise<BrowserSession> {
  await authRequest("/api/auth/sign-in/email", "sign-in", {
    body: { email: email.trim(), password },
  })
  csrfToken = null
  const session = await refreshSession(true)
  if (!session) throw new SessionError(401, "The sign-in did not create a session. Try again.")
  notifyTabs()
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
  generation++
  inFlight = null
  publish({ status: "signed-out" })
  notifyTabs()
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
  generation++
  inFlight = null
  publish({ status: "signed-out" })
  notifyTabs()
}

/** Only an explicit request sends another email. The response never identifies the account. */
export async function requestVerification(email: string): Promise<void> {
  const result = await authRequest("/api/auth/send-verification-email", "request-verification", {
    body: { email: email.trim() }, redirect: "error",
  })
  if (record(await result.json().catch(() => null)).status !== true) {
    throw new SessionError(result.status, "Couldn’t confirm the request. Check your inbox before trying again.")
  }
}

/** A pre-existing session must not be mistaken for a verification or replaced by a different account. */
export async function verifyEmail(token: string): Promise<"existing" | "signed-in" | "sign-in"> {
  if (await readSession(AbortSignal.timeout(10_000))) return "existing"
  const path = "/api/auth/verify-email?token=" + encodeURIComponent(token)
  const response = await authRequest(path, "verify", { redirect: "error" })
  if (record(await response.json().catch(() => null)).status !== true) {
    throw new SessionError(response.status, "Couldn’t confirm this verification link. Try signing in.")
  }
  // A link for an already verified address can succeed without creating a
  // session. Do not encourage replay of a token the server already consumed.
  if (!(await refreshSession(true))) return "sign-in"
  notifyTabs()
  return "signed-in"
}

// ── Shared session store ────────────────────────────────────────

let snapshot: SessionState = { status: "loading" }
const listeners = new Set<() => void>()
let inFlight: Promise<BrowserSession | null> | null = null
let generation = 0

function publish(next: SessionState): void {
  if (snapshot.status === "signed-in" && (next.status !== "signed-in" || scopeKey(next.session) !== scopeKey(snapshot.session))) {
    clearAgentIntent()
  }
  csrfToken = next.status === "signed-in" ? next.session.csrfToken : null
  snapshot = next
  for (const listener of listeners) listener()
}

export function sessionSnapshot(): SessionState {
  return snapshot
}

let stopWatching: (() => void) | undefined

function revalidate() {
  if (inFlight || snapshot.status === "loading") return
  const current = ++generation
  void loadSession(AbortSignal.timeout(10_000)).then(session => {
    if (current !== generation || !listeners.size) return
    publish(session ? { status: "signed-in", session } : { status: "signed-out" })
  }).catch(() => undefined)
}

export function subscribeSession(listener: () => void): () => void {
  if (!listeners.size) stopWatching = watchTabs(revalidate)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) stopWatching?.()
  }
}

/** Read /api/session once and publish the result; shared by all callers. */
export function refreshSession(force = false): Promise<BrowserSession | null> {
  if (!force && inFlight) return inFlight
  const current = ++generation
  inFlight = loadSession()
    .then((session) => {
      if (current !== generation) return null
      publish(session ? { status: "signed-in", session } : { status: "signed-out" })
      return session
    })
    .catch((error: unknown) => {
      if (current !== generation) return null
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
