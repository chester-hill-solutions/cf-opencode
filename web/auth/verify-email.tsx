/**
 * Verify-email landing page for the link the server emails.
 *
 * Neutral copy: the page never says whether an address exists. The one-time
 * token is read from the query, dropped from the address bar, and spent once.
 */
import { useEffect, useReducer, useState } from "react"
import { Alert, AlertDescription, AlertTitle, Button, LinkButton, Status } from "@aboiteau/ui"
import { verifyEmail } from "../shared/session"

export type EmailActionState =
  | { phase: "pending" }
  | { phase: "done"; message: string }
  | { phase: "error"; message: string }

const initialVerifyState: EmailActionState = { phase: "pending" }

/** The page's states are exactly the action phases, so a state is a valid event. */
export function reduceVerify(_state: EmailActionState, next: EmailActionState): EmailActionState {
  return next
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** Verify one token and report every phase; no DOM needed. */
export async function runVerifyEmail(
  token: string,
  notify: (state: EmailActionState) => void,
): Promise<void> {
  notify({ phase: "pending" })
  if (!token.trim()) {
    notify({
      phase: "error",
      message: "This verification link is missing its token. Sign in to request a new one.",
    })
    return
  }
  try {
    await verifyEmail(token.trim())
    notify({ phase: "done", message: "Your email address is verified and you’re signed in." })
  } catch (error) {
    notify({
      phase: "error",
      message: messageOf(error, "This verification link is invalid or has expired. Sign in to request a new one."),
    })
  }
}

export function VerifyEmailView({
  state,
  onRetry,
}: {
  state: EmailActionState
  onRetry?(): void
}) {
  return (
    <main id="main" className="auth-page">
      <section className="auth-card settings-section" aria-labelledby="verify-heading">
        <div className="section-heading">
          <div>
            <h1 id="verify-heading">Verify your email</h1>
            <p>This link confirms the address on your Aboiteau account.</p>
          </div>
        </div>
        <div role="status" aria-live="polite" className="auth-status">
          {state.phase === "pending" && <Status tone="busy">Checking your verification link…</Status>}
          {state.phase === "done" && (
            <Alert>
              <AlertTitle>Email verified</AlertTitle>
              <AlertDescription>{state.message}</AlertDescription>
            </Alert>
          )}
          {state.phase === "error" && (
            <Alert variant="destructive" role="alert">
              <AlertTitle>This link didn’t work</AlertTitle>
              <AlertDescription>{state.message}</AlertDescription>
            </Alert>
          )}
        </div>
        <div className="setup-actions">
          {state.phase === "done" && <LinkButton href="/onboarding/">Continue to Aboiteau</LinkButton>}
          {state.phase === "error" && (
            <>
              {onRetry && (
                <Button variant="outline" onPress={onRetry}>
                  Try again
                </Button>
              )}
              <LinkButton href="/workspace/" variant="ghost">
                Sign in
              </LinkButton>
            </>
          )}
        </div>
        <p className="connection-note">
          If you did not request this, you can close this page. Nothing changes without the link.
        </p>
      </section>
    </main>
  )
}

/** Connected page: reads the token once and removes it from the address bar. */
export function VerifyEmailPage() {
  const [state, dispatch] = useReducer(reduceVerify, initialVerifyState)
  const [token] = useState(() => new URLSearchParams(window.location.search).get("token") ?? "")
  /**
   * @effect Verify the link token once and drop it from the address bar.
   * @effect-deps token
   * @effect-side-effects One verification request (and a session refresh) plus history.replaceState.
   * @effect-why-not-loader The token only exists in the browser URL.
   */
  useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname)
    void runVerifyEmail(token, dispatch)
  }, [token])
  return <VerifyEmailView state={state} onRetry={() => void runVerifyEmail(token, dispatch)} />
}