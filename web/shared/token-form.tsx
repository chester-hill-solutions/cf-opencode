/**
 * The browser sign-in surface: sign in, create an account, or request a
 * password reset. It talks to the session client only; no token is collected,
 * shown or stored.
 */
import { useEffect, useId, useRef, useState } from "react"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
} from "@aboiteau/ui"
import { requestPasswordReset, requestVerification, SessionError, signIn, signUp } from "./session"

export type AuthMode = "sign-in" | "sign-up" | "request-reset" | "request-verification"

export type AuthFields = { name: string; email: string; password: string; confirm: string }

export type AuthViewState = {
  mode: AuthMode
  pending: boolean
  error?: string
  message?: string
  focusHeading?: boolean
}

export const emptyAuthFields: AuthFields = { name: "", email: "", password: "", confirm: "" }

/** Non-secret deployment switches the sign-in form renders. */
export type AuthConfig = { slack: boolean; signup: boolean }

export const defaultAuthConfig: AuthConfig = { slack: false, signup: false }

/** Read the public config answer; unreadable values keep the safe defaults. */
export function parseAuthConfig(value: unknown): AuthConfig {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  return { slack: record.slack === true, signup: record.signup === true }
}

/** GET /api/auth/config without credentials; failure is "defaults", never an error page. */
export async function readAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
  try {
    const response = await fetch("/api/auth/config", {
      method: "GET",
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) return defaultAuthConfig
    return parseAuthConfig(await response.json())
  } catch {
    return defaultAuthConfig
  }
}

const MIN_PASSWORD = 12

const copy: Record<AuthMode, { title: string; lead: string; submit: string; pending: string }> = {
  "sign-in": {
    title: "Sign in",
    lead: "Use your Aboiteau email and password. You can connect OpenCode after you sign in.",
    submit: "Sign in",
    pending: "Signing in…",
  },
  "sign-up": {
    title: "Create your account",
    lead: "We’ll email you a link to verify your address before your first sign-in.",
    submit: "Create account",
    pending: "Creating account…",
  },
  "request-verification": {
    title: "Get a new verification link",
    lead: "Use the email address you signed up with. If it still needs verification, we’ll email a new link.",
    submit: "Send verification link",
    pending: "Sending…",
  },
  "request-reset": {
    title: "Reset your password",
    lead: "Enter your email address and we’ll send a reset link if an account exists.",
    submit: "Send reset link",
    pending: "Sending…",
  },
}

function signupIssue(mode: AuthMode, fields: AuthFields) {
  if (mode !== "sign-up") return undefined
  if (fields.password !== fields.confirm) return "The passwords do not match."
  if (fields.password.length < MIN_PASSWORD) return `Use a password of at least ${MIN_PASSWORD} characters.`
  return undefined
}

/**
 * Run one auth submission and report every phase. Split from the component so
 * the pending, error and success transitions are testable without a DOM.
 */
export async function submitAuth(
  mode: AuthMode,
  fields: AuthFields,
  notify: (state: AuthViewState) => void,
): Promise<boolean> {
  const error = signupIssue(mode, fields)
  if (error) {
    notify({ mode, pending: false, error })
    return false
  }
  notify({ mode, pending: true })
  try {
    if (mode === "sign-in") {
      await signIn(fields.email, fields.password)
      notify({ mode, pending: false, message: "Signed in." })
    } else if (mode === "sign-up") {
      await signUp({ email: fields.email, password: fields.password, name: fields.name })
      notify({ mode, pending: false, message: "Check your email to verify your address. If you already have an account, sign in instead." })
    } else if (mode === "request-verification") {
      await requestVerification(fields.email)
      notify({ mode, pending: false, message: "If this address still needs verification, check your inbox and spam folder. Already verified? Sign in." })
    } else {
      await requestPasswordReset(fields.email)
      notify({
        mode,
        pending: false,
        message: "If an account exists for that address, a reset link is on its way.",
      })
    }
    return true
  } catch (error) {
    if (error instanceof SessionError && error.verificationRequired) {
      notify({ mode: "request-verification", pending: false, focusHeading: true })
      return false
    }
    notify({
      mode,
      pending: false,
      error: error instanceof Error ? error.message : "Something went wrong. Try again.",
    })
    return false
  }
}

function AuthField({
  id,
  name,
  label,
  type,
  autoComplete,
  hint,
  value,
  disabled,
  required,
  minLength,
  onChange,
}: {
  id: string
  name: keyof AuthFields
  label: string
  type: string
  autoComplete: string
  hint?: string
  value: string
  disabled: boolean
  required: boolean
  minLength?: number
  onChange(value: string): void
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        name={name}
        type={type}
        autoComplete={autoComplete}
        spellCheck={false}
        autoCapitalize="none"
        value={value}
        disabled={disabled}
        required={required}
        minLength={minLength}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint && <FieldDescription>{hint}</FieldDescription>}
    </Field>
  )
}

function AuthFieldsView({
  mode,
  fields,
  pending,
  onField,
  id,
}: {
  mode: AuthMode
  fields: AuthFields
  pending: boolean
  onField(key: keyof AuthFields, value: string): void
  id: string
}) {
  const fieldID = (key: keyof AuthFields) => `${id}-${key}`
  const change = (key: keyof AuthFields) => (value: string) => onField(key, value)
  return (
    <>
      {mode === "sign-up" && (
        <AuthField
          id={fieldID("name")}
          name="name"
          label="Name (optional)"
          type="text"
          autoComplete="name"
          value={fields.name}
          disabled={pending}
          required={false}
          onChange={change("name")}
        />
      )}
      <AuthField
        id={fieldID("email")}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        value={fields.email}
        disabled={pending}
        required
        onChange={change("email")}
      />
      {(mode === "sign-in" || mode === "sign-up") && (
        <AuthField
          id={fieldID("password")}
          name="password"
          label="Password"
          type="password"
          autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
          hint={mode === "sign-up" ? `At least ${MIN_PASSWORD} characters.` : undefined}
          value={fields.password}
          disabled={pending}
          required
          minLength={mode === "sign-up" ? MIN_PASSWORD : undefined}
          onChange={change("password")}
        />
      )}
      {mode === "sign-up" && (
        <AuthField
          id={fieldID("confirm")}
          name="confirm"
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          value={fields.confirm}
          disabled={pending}
          required={false}
          onChange={change("confirm")}
        />
      )}
    </>
  )
}

function AuthAlternatives({
  mode,
  pending,
  slack,
  signup,
  onMode,
}: {
  mode: AuthMode
  pending: boolean
  slack: boolean
  signup: boolean
  onMode(mode: AuthMode): void
}) {
  return (
    <>
      {slack && (
        <a className="auth-slack" href="/api/auth/slack/start">
          Continue with Slack
        </a>
      )}
      <nav className="auth-switch" aria-label="Other sign-in options">
        {mode !== "sign-in" && (
          <button type="button" disabled={pending} onClick={() => onMode("sign-in")}>
            Sign in instead
          </button>
        )}
        {signup ? (
          mode !== "sign-up" && (
            <button type="button" disabled={pending} onClick={() => onMode("sign-up")}>
              Create an account
            </button>
          )
        ) : (
          <p className="connection-note">Account creation is disabled on this deployment.</p>
        )}
        {mode !== "request-reset" && (
          <button type="button" disabled={pending} onClick={() => onMode("request-reset")}>
            Forgot your password?
          </button>
        )}
      </nav>
    </>
  )
}

function AuthFeedback({ state }: { state: AuthViewState }) {
  return (
    <>
      {state.error && (
        <Alert variant="destructive" role="alert">
          <AlertTitle>{state.mode === "sign-in" ? "Couldn’t sign in" :
            state.mode === "sign-up" ? "Couldn’t create your account" : "Couldn’t request a reset link"}</AlertTitle>
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      )}
      {state.message && (
        <Alert role="status">
          <AlertTitle>{state.mode === "sign-in" ? "Signed in" : "Check your inbox"}</AlertTitle>
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      )}
    </>
  )
}

const focusAuthHeading = (heading: HTMLHeadingElement | null) => heading?.focus()

/** Presentational form; every input is a prop so pending/error states render in tests. */
export function AuthFormView({
  state,
  fields = emptyAuthFields,
  onField = () => {},
  onSubmit = () => {},
  onMode = () => {},
  slack = false,
  signup = true,
}: {
  state: AuthViewState
  fields?: AuthFields
  onField?(key: keyof AuthFields, value: string): void
  onSubmit?(): void
  onMode?(mode: AuthMode): void
  slack?: boolean
  signup?: boolean
}) {
  const id = useId()
  if (["sign-up", "request-verification"].includes(state.mode) && state.message) {
    return (
      <section key="confirmation" className="settings-section token-section auth-panel" aria-labelledby={`${id}-heading`}>
        <div className="section-heading">
          <div>
            <h2 id={`${id}-heading`} aria-describedby={`${id}-instructions`} tabIndex={-1} ref={focusAuthHeading}>
              Check your inbox
            </h2>
            <p id={`${id}-instructions`}>{state.message}</p>
          </div>
        </div>
        <div className="setup-actions">
          <Button variant="outline" onPress={() => onMode("sign-in")}>Sign in</Button>
          <Button variant="ghost" onPress={() => onMode("request-verification")}>Request another link</Button>
        </div>
      </section>
    )
  }
  const text = copy[state.mode]
  return (
    <section className="settings-section token-section auth-panel" aria-labelledby={`${id}-heading`}>
      <div className="section-heading">
        <div>
          <h2 id={`${id}-heading`} tabIndex={-1} ref={state.focusHeading ? focusAuthHeading : undefined}>
            {text.title}
          </h2>
          <p>{text.lead}</p>
        </div>
      </div>
      <AuthFeedback state={state} />
      <form
        className="token-form"
        aria-busy={state.pending}
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <AuthFieldsView
          mode={state.mode}
          fields={fields}
          pending={state.pending}
          onField={onField}
          id={id}
        />
        <Button type="submit" pending={state.pending} pendingLabel={text.pending}>
          {text.submit}
        </Button>
      </form>
      <AuthAlternatives
        mode={state.mode}
        pending={state.pending}
        slack={slack}
        signup={signup}
        onMode={onMode}
      />
    </section>
  )
}

/** Connected form: owns the fields, reads the public config, and drives the session client. */
export function AuthForm({
  mode: initialMode = "sign-in",
  redirectTo,
  onSignedIn,
}: {
  mode?: AuthMode
  redirectTo?: string
  onSignedIn?(): void
}) {
  const [state, setState] = useState<AuthViewState>({ mode: initialMode, pending: false })
  const [fields, setFields] = useState<AuthFields>(emptyAuthFields)
  const [config, setConfig] = useState<AuthConfig>(defaultAuthConfig)
  /**
   * @effect Read the non-secret deployment switches once for this form.
   * @effect-deps none
   * @effect-side-effects One GET /api/auth/config request.
   * @effect-why-not-loader The config is served by the Worker at runtime.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readAuthConfig(controller.signal).then((next) => {
      setConfig(next)
      if (!next.signup) {
        setState((current) => (current.mode === "sign-up" ? { mode: "sign-in", pending: false } : current))
      }
    })
    return () => controller.abort()
  }, [])
  const sending = useRef(false)
  function switchMode(mode: AuthMode) {
    setState({ mode, pending: false, focusHeading: true })
    setFields((current) => ({ ...emptyAuthFields, email: current.email }))
  }
  async function submit() {
    if (sending.current) return
    sending.current = true
    try {
      const ok = await submitAuth(state.mode, fields, next => {
        if (next.mode !== state.mode || next.message) setFields({ ...emptyAuthFields, email: fields.email })
        setState(next)
      })
      if (!ok || state.mode !== "sign-in") return
      if (onSignedIn) onSignedIn()
      else if (redirectTo) window.location.assign(redirectTo)
    } finally { sending.current = false }
  }
  return (
    <AuthFormView
      state={state}
      fields={fields}
      onField={(key, value) => setFields((current) => ({ ...current, [key]: value }))}
      onSubmit={() => void submit()}
      onMode={switchMode}
      slack={config.slack}
      signup={config.signup}
    />
  )
}
