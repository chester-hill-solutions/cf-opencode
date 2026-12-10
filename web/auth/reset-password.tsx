/**
 * Password-reset landing page.
 *
 * With a link token it asks for a new password (password-manager friendly
 * autocomplete attributes); without one it offers to send a reset link. Copy
 * is neutral in both directions: no answer reveals whether an address exists.
 */
import { useReducer, useState, type ReactNode } from "react"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  LinkButton,
  Status,
} from "@aboiteau/ui"
import { requestPasswordReset, resetPassword } from "../shared/session"

export type ResetActionState =
  | { phase: "idle" }
  | { phase: "pending" }
  | { phase: "done"; message: string }
  | { phase: "error"; message: string }

const initialResetState: ResetActionState = { phase: "idle" }

/** The reset page only echoes the phase its action reported. */
function reduceReset(_state: ResetActionState, next: ResetActionState): ResetActionState {
  return next
}

const MIN_PASSWORD = 12

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** Set a new password from a reset token and report every phase. */
export async function runResetPassword(
  token: string,
  password: string,
  confirm: string,
  notify: (state: ResetActionState) => void,
): Promise<void> {
  if (password.length < MIN_PASSWORD) {
    notify({ phase: "error", message: `Use a password of at least ${MIN_PASSWORD} characters.` })
    return
  }
  if (password !== confirm) {
    notify({ phase: "error", message: "The passwords do not match." })
    return
  }
  notify({ phase: "pending" })
  try {
    await resetPassword(token, password)
    notify({ phase: "done", message: "Your password is updated. Sign in with the new password." })
  } catch (error) {
    notify({
      phase: "error",
      message: messageOf(error, "This reset link is invalid or has expired. Request a new one."),
    })
  }
}

/** Ask for a reset link; the answer never depends on the address existing. */
export async function runRequestReset(
  email: string,
  notify: (state: ResetActionState) => void,
): Promise<void> {
  if (!email.trim()) {
    notify({ phase: "error", message: "Enter the email address for your account." })
    return
  }
  notify({ phase: "pending" })
  try {
    await requestPasswordReset(email)
    notify({
      phase: "done",
      message: "If an account exists for that address, a reset link is on its way.",
    })
  } catch (error) {
    notify({ phase: "error", message: messageOf(error, "The request could not be sent. Try again.") })
  }
}

function Feedback({ state }: { state: ResetActionState }) {
  return (
    <div role="status" aria-live="polite" className="auth-status">
      {state.phase === "pending" && <Status tone="busy">Working…</Status>}
      {state.phase === "done" && (
        <Alert>
          <AlertTitle>Request received</AlertTitle>
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      )}
      {state.phase === "error" && (
        <Alert variant="destructive" role="alert">
          <AlertTitle>That didn’t work</AlertTitle>
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      )}
    </div>
  )
}

function AuthCard({
  headingID,
  title,
  lead,
  children,
}: {
  headingID: string
  title: string
  lead: string
  children: ReactNode
}) {
  return (
    <main id="main" className="auth-page">
      <section className="auth-card settings-section" aria-labelledby={headingID}>
        <div className="section-heading">
          <div>
            <h1 id={headingID}>{title}</h1>
            <p>{lead}</p>
          </div>
        </div>
        {children}
      </section>
    </main>
  )
}

function AuthSubmitForm({
  pending,
  submitLabel,
  pendingLabel,
  onSubmit,
  children,
}: {
  pending: boolean
  submitLabel: string
  pendingLabel: string
  onSubmit(): void
  children: ReactNode
}) {
  return (
    <form
      className="token-form"
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      {children}
      <Button type="submit" pending={pending} pendingLabel={pendingLabel}>
        {submitLabel}
      </Button>
    </form>
  )
}

export function ResetPasswordView({
  state,
  password = "",
  confirm = "",
  onPassword = () => {},
  onConfirm = () => {},
  onSubmit = () => {},
}: {
  state: ResetActionState
  password?: string
  confirm?: string
  onPassword?(value: string): void
  onConfirm?(value: string): void
  onSubmit?(): void
}) {
  const pending = state.phase === "pending"
  const done = state.phase === "done"
  return (
    <AuthCard
      headingID="reset-heading"
      title="Choose a new password"
      lead={`Use at least ${MIN_PASSWORD} characters. This link works once.`}
    >
      <Feedback state={state} />
      {!done && (
        <AuthSubmitForm
          pending={pending}
          submitLabel="Update password"
          pendingLabel="Updating…"
          onSubmit={onSubmit}
        >
          <Field>
              <FieldLabel htmlFor="reset-password">New password</FieldLabel>
              <Input
                id="reset-password"
                name="new-password"
                type="password"
                autoComplete="new-password"
                minLength={MIN_PASSWORD}
                required
                disabled={pending}
                value={password}
                onChange={(event) => onPassword(event.target.value)}
              />
            <FieldDescription>At least {MIN_PASSWORD} characters.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="reset-confirm">Confirm new password</FieldLabel>
            <Input
              id="reset-confirm"
              name="confirm-password"
              type="password"
              autoComplete="new-password"
              minLength={MIN_PASSWORD}
              required
              disabled={pending}
              value={confirm}
              onChange={(event) => onConfirm(event.target.value)}
            />
          </Field>
        </AuthSubmitForm>
      )}
      {done && <LinkButton href="/workspace/">Continue to sign in</LinkButton>}
    </AuthCard>
  )
}

export function RequestResetView({
  state,
  email = "",
  onEmail = () => {},
  onSubmit = () => {},
}: {
  state: ResetActionState
  email?: string
  onEmail?(value: string): void
  onSubmit?(): void
}) {
  const pending = state.phase === "pending"
  const done = state.phase === "done"
  return (
    <AuthCard
      headingID="request-reset-heading"
      title="Reset your password"
      lead="We’ll email a link if an account exists for the address."
    >
      <Feedback state={state} />
      {!done && (
        <AuthSubmitForm
          pending={pending}
          submitLabel="Send reset link"
          pendingLabel="Sending…"
          onSubmit={onSubmit}
        >
          <Field>
            <FieldLabel htmlFor="reset-email">Email</FieldLabel>
            <Input
              id="reset-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              disabled={pending}
              value={email}
              onChange={(event) => onEmail(event.target.value)}
            />
          </Field>
        </AuthSubmitForm>
      )}
      <p className="connection-note">
        Remembered your password? <a href="/workspace/">Sign in</a>.
      </p>
    </AuthCard>
  )
}

/** Connected page: token links get the password form, bare visits the request form. */
export function ResetPasswordPage() {
  const token = new URLSearchParams(window.location.search).get("token") ?? ""
  const [state, setState] = useReducer(reduceReset, initialResetState)
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [email, setEmail] = useState("")
  if (token) {
    return (
      <ResetPasswordView
        state={state}
        password={password}
        confirm={confirm}
        onPassword={setPassword}
        onConfirm={setConfirm}
        onSubmit={() => void runResetPassword(token, password, confirm, setState)}
      />
    )
  }
  return (
    <RequestResetView
      state={state}
      email={email}
      onEmail={setEmail}
      onSubmit={() => void runRequestReset(email, setState)}
    />
  )
}