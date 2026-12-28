import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  readSession,
  refreshSession,
  requestPasswordReset,
  requestVerification,
  resetPassword,
  sessionFetch,
  sessionSnapshot,
  signOut,
  verifyEmail,
  type SessionState,
} from "../web/shared/session"
import { localDevelopmentOrigin } from "../src/auth-origins"
import { authConfigRoute } from "../src/auth-config"
import { homeSessionLink, readHomeSession } from "../web/home-session"

// The bun test project cannot include TSX statically; components load by their
// runtime path and are typed at the boundary (same pattern as ui-workspace).
const { SiteHeaderView } = (await import("../web/shared/site-header" as string)) as {
  SiteHeaderView: (props: {
    page: "workspace" | "home"
    session: SessionState
    onSignOut?(): void
  }) => ReactNode
}
const {
  AuthFormView,
  emptyAuthFields,
  submitAuth,
  parseAuthConfig,
  readAuthConfig,
  defaultAuthConfig,
} = (await import("../web/shared/token-form" as string)) as {
  AuthFormView: (props: {
    state: { mode: "sign-in" | "sign-up" | "request-reset" | "request-verification"; pending: boolean; error?: string; message?: string }
    fields?: typeof emptyAuthFields
    slack?: boolean
    signup?: boolean
  }) => ReactNode
  parseAuthConfig: (value: unknown) => { slack: boolean; signup: boolean }
  readAuthConfig: (signal?: AbortSignal) => Promise<{ slack: boolean; signup: boolean }>
  defaultAuthConfig: { slack: boolean; signup: boolean }
  emptyAuthFields: { name: string; email: string; password: string; confirm: string }
  submitAuth: (
    mode: "sign-in" | "sign-up" | "request-reset" | "request-verification",
    fields: { name: string; email: string; password: string; confirm: string },
    notify: (state: { mode: string; pending: boolean; error?: string; message?: string }) => void,
  ) => Promise<boolean>
}
const { runVerifyEmail, VerifyEmailView } = (await import("../web/auth/verify-email" as string)) as {
  runVerifyEmail: (
    token: string,
    notify: (state: { phase: "pending" } | { phase: "done" | "error"; message: string }) => void,
  ) => Promise<void>
  VerifyEmailView: (props: {
    state: { phase: "pending" } | { phase: "done" | "error"; message: string }
  }) => ReactNode
}
const { runResetPassword, runRequestReset, ResetPasswordView, RequestResetView } = (await import(
  "../web/auth/reset-password" as string
)) as {
  runResetPassword: (
    token: string,
    password: string,
    confirm: string,
    notify: (state: ResetState) => void,
  ) => Promise<void>
  runRequestReset: (email: string, notify: (state: ResetState) => void) => Promise<void>
  ResetPasswordView: (props: {
    state: ResetState
    password?: string
    confirm?: string
  }) => ReactNode
  RequestResetView: (props: { state: ResetState; email?: string }) => ReactNode
}
type ResetState =
  | { phase: "idle" }
  | { phase: "pending" }
  | { phase: "done" | "error"; message: string }

const sessionBody = {
  user: { id: "user_1", email: "ada@example.com" },
  session: { id: "session_1" },
  binding: null,
  csrfToken: "csrf-token-1",
}

let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined
afterEach(() => {
  fetchMock?.mockRestore()
  fetchMock = undefined
})

type Call = { path: string; init: RequestInit | undefined }

function mockFetch(answer: (path: string, init: RequestInit | undefined) => Response | Promise<Response>): Call[] {
  const calls: Call[] = []
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const path = String(input)
        calls.push({ path, init })
        return answer(path, init)
      },
      { preconnect: () => {} },
    ) as typeof fetch,
  )
  return calls
}

function header(session: SessionState, page: "workspace" | "home" = "workspace"): string {
  return renderToStaticMarkup(createElement(SiteHeaderView, { page, session }))
}

describe("session client", () => {
  test("a 401 is signed out, not an error, and sends the cookie without a bearer", async () => {
    const calls = mockFetch(() => Response.json({ error: "unauthorized" }, { status: 401 }))
    expect(await readSession()).toBeNull()
    expect(calls.map((call) => call.path)).toEqual(["/api/session"])
    expect(calls[0]?.init?.credentials).toBe("include")
    expect(new Headers(calls[0]?.init?.headers).has("authorization")).toBe(false)
  })

  test("a session answer is validated and its CSRF token rides on writes", async () => {
    mockFetch(() => Response.json(sessionBody))
    const session = await readSession()
    expect(session).toMatchObject({
      user: { id: "user_1", email: "ada@example.com" },
      session: { id: "session_1" },
      csrfToken: "csrf-token-1",
    })
    const calls = mockFetch(() => new Response(null, { status: 204 }))
    await sessionFetch("/api/settings", { method: "PUT", body: "{}" })
    expect(calls[0]?.init?.credentials).toBe("include")
    expect(calls[0]?.init?.method).toBe("PUT")
    expect(new Headers(calls[0]?.init?.headers).get("x-csrf-token")).toBe("csrf-token-1")
    expect(new Headers(calls[0]?.init?.headers).has("authorization")).toBe(false)
  })

  test("a malformed session answer is an error, not a signed-in guess", async () => {
    mockFetch(() => Response.json({ user: { id: "user_1" } }))
    await expect(readSession()).rejects.toThrow("unreadable session")
  })

  test("sign out calls the server and publishes the signed-out state", async () => {
    const calls = mockFetch(() => Response.json({ success: true }))
    await signOut()
    expect(calls[0]?.path).toBe("/api/auth/sign-out")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.credentials).toBe("include")
    expect(sessionSnapshot()).toEqual({ status: "signed-out" })
  })

  test("reset and verification endpoints are called with the link token, never a bearer", async () => {
    let calls = mockFetch(() => Response.json({ status: true }))
    await requestPasswordReset("ada@example.com")
    await resetPassword("reset-token", "a-long-new-password")
    expect(calls.map((call) => call.path)).toEqual([
      "/api/auth/request-password-reset",
      "/api/auth/reset-password",
    ])
    for (const call of calls) {
      expect(call.init?.credentials).toBe("include")
      expect(new Headers(call.init?.headers).has("authorization")).toBe(false)
    }
    calls = verificationFetch()
    await verifyEmail("verify-token")
    expect(calls.map(call => call.path)).toEqual(["/api/session", "/api/auth/verify-email?token=verify-token", "/api/session"])
    expect(calls[1]?.init?.method).toBe("GET")
  })
})

describe("header account state", () => {
  test("a mocked 401 renders the signed-out header with no account menu", async () => {
    mockFetch(() => Response.json({ error: "unauthorized" }, { status: 401 }))
    await refreshSession(true)
    const markup = header(sessionSnapshot())
    expect(markup).toContain("Sign In")
    expect(markup).not.toContain("Sign out")
    expect(markup).not.toContain("/settings/")
  })

  test("public pages show Sign In when signed out and the account menu when signed in", () => {
    expect(header({ status: "signed-out" }, "home")).toContain("Sign In")
    expect(header({ status: "signed-in", session: sessionBody }, "home")).toContain("ada@example.com")
    expect(header({ status: "signed-in", session: sessionBody }, "home")).toContain("Sign out")
  })

  test("a mocked session renders the account menu instead of Sign In", async () => {
    mockFetch(() => Response.json(sessionBody))
    await refreshSession(true)
    const markup = header(sessionSnapshot())
    expect(markup).toContain("ada@example.com")
    expect(markup).toContain("Sign out")
    expect(markup).not.toContain(">Sign In<")
    expect(markup).toContain("/settings/")
    expect(markup).toContain("/settings/#providers")
    expect(markup).not.toContain("Get started")
  })
})

describe("home header session probe", () => {
  test("a valid session yields a workspace link and nothing else does", () => {
    expect(homeSessionLink(sessionBody)).toEqual({ href: "/workspace/", label: "Work" })
    expect(homeSessionLink(null)).toBeNull()
    expect(homeSessionLink({ user: {} })).toBeNull()
    expect(homeSessionLink({ user: { email: "" } })).toBeNull()
  })

  test("the probe sends the cookie and leaves Sign In on a 401", async () => {
    const calls = mockFetch(() => Response.json({ error: "unauthorized" }, { status: 401 }))
    expect(await readHomeSession()).toBeNull()
    expect(calls[0]?.path).toBe("/api/session")
    expect(calls[0]?.init?.credentials).toBe("include")
  })

  test("the probe shows the workspace link for a session and survives network failure", async () => {
    mockFetch(() => Response.json(sessionBody))
    expect(await readHomeSession()).toEqual({ href: "/workspace/", label: "Work" })
    mockFetch(() => Promise.reject(new TypeError("Failed to fetch")))
    expect(await readHomeSession()).toBeNull()
  })
})

describe("public auth config", () => {
  const url = new URL("https://app.test/api/auth/config")
  const config = (env: Parameters<typeof authConfigRoute>[1]) =>
    authConfigRoute(new Request(url.toString(), { method: "GET" }), env, url)

  test("reports only booleans, never the configured values", async () => {
    const response = config({
      SLACK_CLIENT_ID: "client-123",
      SLACK_REDIRECT_URI: "https://app.test/api/auth/slack/callback",
      SIGNUP_ENABLED: "false",
    })
    expect(response?.status).toBe(200)
    const body = response ? await response.json() : null
    expect(body).toEqual({ slack: true, signup: false })
    expect(JSON.stringify(body)).not.toContain("client-123")
    expect(JSON.stringify(body)).not.toContain("slack/callback")
  })

  test("signup opens only with signing, storage, origin and verification mail configured", async () => {
    const ready = { TENANCY: {}, BETTER_AUTH_SECRET: "configured-auth-fixture-0123456789", APP_ORIGIN: "https://app.test",
      EMAIL: {}, EMAIL_FROM: "test@example.test" }
    expect(await config(ready)?.json()).toEqual({ slack: false, signup: true })
    for (const missing of [{}, { ...ready, TENANCY: undefined }, { ...ready, APP_ORIGIN: undefined },
      { ...ready, EMAIL: undefined }, { ...ready, EMAIL_FROM: " " }, { ...ready, SIGNUP_ENABLED: "false" },
      { ...ready, BETTER_AUTH_SECRET: "short" }, { ...ready, APP_ORIGIN: "http://app.test" }]) {
      expect(await config(missing)?.json()).toEqual({ slack: false, signup: false })
    }
  })

  test("preserves lazy config reads and counts UTF-16 units", async () => {
    const disabled = {
      SIGNUP_ENABLED: "false",
      get EMAIL_FROM(): string { throw new Error("unexpected sender read") },
      get TENANCY(): never { throw new Error("unexpected database read") },
      get SLACK_REDIRECT_URI(): string { throw new Error("unexpected redirect read") },
      EMAIL: {},
    }
    expect(await config(disabled)?.json()).toEqual({ slack: false, signup: false })
    const ready = { TENANCY: {}, APP_ORIGIN: "https://app.test", EMAIL: {}, EMAIL_FROM: "test@example.test" }
    for (const units of [31, 32]) {
      const secret = "🔑".repeat(15) + "x".repeat(units - 30)
      expect(await config({ ...ready, BETTER_AUTH_SECRET: secret })?.json()).toEqual({ slack: false, signup: units === 32 })
    }
  })

  test("opts in only for canonical HTTP loopback hosts", () => {
    for (const host of ["LOCALHOST", "127.1", "0x7f000001", "[::1]"]) {
      expect(localDevelopmentOrigin(`http://${host}:3000`)).toBe(true)
    }
    for (const origin of ["https://localhost", "http://localhost.", "http://localhost@remote.test", "http://127.0.0.2", "invalid"]) {
      expect(localDevelopmentOrigin(origin)).toBe(false)
    }
  })

  test("non-GET is refused and other paths are not claimed", () => {
    const post = authConfigRoute(new Request(url.toString(), { method: "POST" }), {}, url)
    expect(post?.status).toBe(405)
    expect(post?.headers.get("allow")).toBe("GET")
    const other = new URL("https://app.test/api/usage")
    expect(authConfigRoute(new Request(other.toString()), {}, other)).toBeUndefined()
  })

  test("the web parser keeps safe defaults for unreadable answers", () => {
    expect(parseAuthConfig(null)).toEqual(defaultAuthConfig)
    expect(parseAuthConfig({ slack: "yes" })).toEqual({ slack: false, signup: false })
    expect(parseAuthConfig({ slack: true, signup: false })).toEqual({ slack: true, signup: false })
  })

  test("the web client reads the public config without credentials and tolerates failure", async () => {
    let calls = mockFetch(() => Response.json({ slack: true, signup: false }))
    expect(await readAuthConfig()).toEqual({ slack: true, signup: false })
    expect(calls[0]?.path).toBe("/api/auth/config")
    expect(calls[0]?.init?.credentials).toBeUndefined()
    calls = mockFetch(() => Response.json({}, { status: 503 }))
    expect(await readAuthConfig()).toEqual(defaultAuthConfig)
    mockFetch(() => Promise.reject(new TypeError("Failed to fetch")))
    expect(await readAuthConfig()).toEqual(defaultAuthConfig)
  })
})

describe("browser auth form", () => {
  test("sign-in uses password-manager autocomplete and hides Slack by default", () => {
    const markup = renderToStaticMarkup(
      createElement(AuthFormView, { state: { mode: "sign-in", pending: false } }),
    )
    expect(markup).toMatch(/autocomplete="current-password"/i)
    expect(markup).toMatch(/autocomplete="email"/i)
    expect(markup).not.toContain("Slack")
    const withSlack = renderToStaticMarkup(
      createElement(AuthFormView, { state: { mode: "sign-in", pending: false }, slack: true }),
    )
    expect(withSlack).toContain("Continue with Slack")
    expect(withSlack).toContain('href="/api/auth/slack/start"')
  })

  test("Slack appears only when the public config enables it", () => {
    const enabled = renderToStaticMarkup(
      createElement(AuthFormView, {
        state: { mode: "sign-in", pending: false },
        slack: parseAuthConfig({ slack: true }).slack,
      }),
    )
    expect(enabled).toContain("Continue with Slack")
    const disabled = renderToStaticMarkup(
      createElement(AuthFormView, {
        state: { mode: "sign-in", pending: false },
        slack: parseAuthConfig({}).slack,
      }),
    )
    expect(disabled).not.toContain("Slack")
  })

  test("a disabled signup hides account creation and explains why", () => {
    const markup = renderToStaticMarkup(
      createElement(AuthFormView, { state: { mode: "sign-in", pending: false }, signup: false }),
    )
    expect(markup).not.toContain("Create an account")
    expect(markup).toContain("Account creation is disabled on this deployment.")
  })

  test("sign-up and reset request use the right autocomplete attributes", () => {
    const signUp = renderToStaticMarkup(
      createElement(AuthFormView, { state: { mode: "sign-up", pending: false } }),
    )
    expect(signUp).toMatch(/autocomplete="new-password"/i)
    expect(signUp).toMatch(/autocomplete="email"/i)
    const request = renderToStaticMarkup(
      createElement(AuthFormView, { state: { mode: "request-reset", pending: false } }),
    )
    expect(request).toMatch(/autocomplete="email"/i)
    expect(request).not.toContain('type="password"')
  })

  test("pending and error states are rendered, not inferred", () => {
    const pending = renderToStaticMarkup(
      createElement(AuthFormView, { state: { mode: "sign-in", pending: true } }),
    )
    expect(pending).toContain('aria-busy="true"')
    const failed = renderToStaticMarkup(
      createElement(AuthFormView, {
        state: { mode: "sign-in", pending: false, error: "Email or password is incorrect." },
      }),
    )
    expect(failed).toContain('role="alert"')
    expect(failed).toContain("Email or password is incorrect.")
  })

  test("a rejected sign-in reports pending then the fixed error copy", async () => {
    mockFetch(() => Response.json({ message: "Invalid email or password" }, { status: 400 }))
    const phases: Array<{ pending: boolean; error?: string }> = []
    const ok = await submitAuth(
      "sign-in",
      { ...emptyAuthFields, email: "ada@example.com", password: "short" },
      (state) => phases.push(state),
    )
    expect(ok).toBe(false)
    expect(phases.map((phase) => phase.pending)).toEqual([true, false])
    expect(phases[1]?.error).toBe("Email or password is incorrect.")
  })

  test("a sign-up is answered with a neutral inbox message", async () => {
    const calls = mockFetch(() => Response.json({ pendingVerification: true }))
    const phases: Array<{ pending: boolean; message?: string }> = []
    const ok = await submitAuth(
      "sign-up",
      { ...emptyAuthFields, email: "ada@example.com", password: "a-long-password", confirm: "a-long-password" },
      (state) => phases.push(state),
    )
    expect(ok).toBe(true)
    expect(phases[0]?.pending).toBe(true)
    expect(phases[1]?.message).toContain("Check your email")
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({ name: "" })
  })
})

function verificationFetch() {
  let verified = false
  return mockFetch(path => {
    if (path === "/api/session") return verified ? Response.json(sessionBody) : new Response(null, { status: 401 })
    verified = true
    return Response.json({ status: true })
  })
}

describe("verify-email page", () => {
  test("a signed-in browser leaves the link unused and does not replace the current account", async () => {
    const calls = mockFetch(() => Response.json(sessionBody))
    expect(await verifyEmail("unspent")).toBe("existing")
    expect(calls.map(call => call.path)).toEqual(["/api/session"])
  })

  test("confirmed verification without a new session directs the user to sign in", async () => {
    mockFetch(path => path === "/api/session" ? new Response(null, { status: 401 }) : Response.json({ status: true }))
    expect(await verifyEmail("already-confirmed")).toBe("sign-in")
  })

  test("resend omits cookies, saved credentials and session headers and handles rate limiting", async () => {
    const calls = mockFetch(() => Response.json({ status: true }))
    await requestVerification(" ada@example.com ")
    expect(calls[0]?.path).toBe("/api/auth/send-verification-email")
    expect(calls[0]?.init).toMatchObject({ credentials: "omit", method: "POST", body: JSON.stringify({ email: "ada@example.com" }) })
    expect(new Headers(calls[0]?.init?.headers).has("x-csrf-token")).toBe(false)
    mockFetch(() => Response.json({ message: "account detail" }, { status: 429 }))
    await expect(requestVerification("ada@example.com")).rejects.toThrow("Too many attempts")
    mockFetch(() => Response.json({ status: false }))
    await expect(requestVerification("ada@example.com")).rejects.toThrow("Couldn’t confirm")
  })

  test("an unverified sign-in offers recovery without sending another email on its own", async () => {
    const calls = mockFetch(() => Response.json({ code: "EMAIL_NOT_VERIFIED" }, { status: 403 }))
    const steps: Array<{ mode: string }> = []
    const ok = await submitAuth("sign-in", { ...emptyAuthFields, email: "ada@example.com", password: "synthetic" }, value => steps.push(value))
    expect(ok).toBe(false)
    expect(steps.at(-1)?.mode).toBe("request-verification")
    expect(calls).toHaveLength(1)
    const markup = renderToStaticMarkup(createElement(AuthFormView, { state: { mode: "request-verification", pending: false } }))
    expect(markup).toContain("Send verification link")
    expect(markup).not.toContain('type="password"')
  })

  test("a successful verification reports pending then done", async () => {
    verificationFetch()
    const phases: string[] = []
    await runVerifyEmail("verify-token", (state) => phases.push(state.phase))
    expect(phases).toEqual(["pending", "done"])
    const markup = renderToStaticMarkup(createElement(VerifyEmailView, { state: { phase: "done", message: "Verified" } }))
    expect(markup).toContain('href="/onboarding/"')
    expect(markup).toContain("Continue to Aboiteau")
  })

  test("a verification redirect that leaves the browser signed out is an error", async () => {
    mockFetch((path) =>
      path === "/api/session"
        ? Response.json({ error: "unauthorized" }, { status: 401 })
        : new Response(null, { status: 302, headers: { location: "/" } }),
    )
    const phases: string[] = []
    await runVerifyEmail("verify-token", (state) => phases.push(state.phase))
    expect(phases).toEqual(["pending", "error"])
  })

  test("a spent link reports a neutral error and renders it", async () => {
    mockFetch(path => path === "/api/session" ? new Response(null, { status: 401 }) : Response.json({ error: "verification link has already been used" }, { status: 400 }))
    const phases: Array<{ phase: string; message?: string }> = []
    await runVerifyEmail("spent-token", (state) => phases.push(state))
    expect(phases.map((phase) => phase.phase)).toEqual(["pending", "error"])
    expect(phases[1]?.message).not.toContain("already been used")
    const markup = renderToStaticMarkup(
      createElement(VerifyEmailView, { state: { phase: "error", message: "This link is invalid." } }),
    )
    expect(markup).toContain('role="alert"')
    expect(markup).toContain("This link is invalid.")
  })

  test("pending is announced while the link is checked", () => {
    const markup = renderToStaticMarkup(createElement(VerifyEmailView, { state: { phase: "pending" } }))
    expect(markup).toContain("Checking your verification link")
  })
})

describe("reset-password page", () => {
  test("the new-password form uses new-password autocomplete and renders pending", () => {
    const markup = renderToStaticMarkup(
      createElement(ResetPasswordView, { state: { phase: "pending" } }),
    )
    expect(markup.match(/autocomplete="new-password"/gi)).toHaveLength(2)
    expect(markup).toContain("Working…")
  })

  test("mismatched passwords are refused before any request", async () => {
    const calls = mockFetch(() => Response.json({}))
    const phases: ResetState[] = []
    await runResetPassword("reset-token", "a-long-password", "different-password", (state) => phases.push(state))
    expect(phases).toEqual([{ phase: "error", message: "The passwords do not match." }])
    expect(calls).toHaveLength(0)
  })

  test("a reset submits once and reports pending then done", async () => {
    const calls = mockFetch(() => Response.json({ status: true }))
    const phases: string[] = []
    await runResetPassword("reset-token", "a-long-password", "a-long-password", (state) => phases.push(state.phase))
    expect(phases).toEqual(["pending", "done"])
    expect(calls[0]?.path).toBe("/api/auth/reset-password")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      token: "reset-token",
      newPassword: "a-long-password",
    })
  })

  test("a request-reset answer stays neutral and the form renders email autocomplete", async () => {
    mockFetch(() => Response.json({ status: true }))
    const phases: ResetState[] = []
    await runRequestReset("ada@example.com", (state) => phases.push(state))
    expect(phases[0]).toEqual({ phase: "pending" })
    expect(phases[1]).toMatchObject({ phase: "done" })
    const markup = renderToStaticMarkup(
      createElement(RequestResetView, { state: { phase: "idle" } }),
    )
    expect(markup).toMatch(/autocomplete="email"/i)
  })
})

describe("credential hygiene", () => {
  test("owned web sources never write a token to browser storage", () => {
    const root = join(import.meta.dir, "..")
    const files = [
      "web/shared/api.ts",
      "web/shared/token-form.tsx",
      "web/shared/session.ts",
      "web/shared/site-header.tsx",
      "web/settings/app.tsx",
      "web/workspace/app.tsx",
      "web/onboarding/app.tsx",
      "web/auth/verify-email.tsx",
      "web/auth/reset-password.tsx",
      "web/settings/use-settings.ts",
      "web/onboarding/use-onboarding.ts",
    ]
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8")
      expect(source).not.toMatch(/localStorage\.(?:get|set|remove)Item/)
      expect(source).not.toContain("cfopencode.token")
    }
  })
})

test("an older session response cannot replace a newer agent selection or its CSRF token", async () => {
  const prior = Promise.withResolvers<Response>()
  let count = 0
  const selected = { ...sessionBody, agentScope: "new", csrfToken: "current-csrf" }
  const calls = mockFetch(path => {
    if (path !== "/api/session") return Response.json({ ok: true })
    count++
    if (count === 1) return prior.promise
    return Response.json(selected)
  })
  const first = refreshSession(true)
  await refreshSession(true)
  prior.resolve(Response.json({ ...sessionBody, agentScope: "old" }))
  await first
  await sessionFetch("/api/agent/preferences", { method: "PUT", body: "{}" })
  const headers = new Headers(calls.at(-1)?.init?.headers)
  expect(headers.get("x-aboiteau-agent-scope")).toBe("new")
  expect(headers.get("x-aboiteau-session-id")).toBe(selected.session.id)
  expect(headers.get("x-csrf-token")).toBe(selected.csrfToken)
})
