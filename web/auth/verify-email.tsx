/**
 * Verify-email landing page for the link the server emails.
 *
 * Neutral copy: the page never says whether an address exists. The one-time
 * token is read from the query, dropped from the address bar, and spent once.
 */
import { useEffect, useReducer } from "react"
import { Alert, AlertDescription, AlertTitle, Button, LinkButton, Status } from "@aboiteau/ui"
import { useLinkToken } from "./use-link-token"
import { AuthForm } from "../shared/token-form"
import { verifyEmail } from "../shared/session"

export type EmailActionState =
  | { phase: "pending" }
  | { phase: "done" | "existing" | "sign-in"; message: string }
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
      message: "This link is incomplete. Request a new link.",
    })
    return
  }
  try {
    const result = await verifyEmail(token.trim())
    if (result === "existing") {
      notify({ phase: "existing", message: "Your current account is unchanged. To verify another address, open the link in a private window or sign out and reopen the email." })
    } else if (result === "sign-in") {
      notify({ phase: "sign-in", message: "Your email is verified. Sign in with your password to continue." })
    } else {
      notify({ phase: "done", message: "Your email address is verified and you’re signed in." })
    }
  } catch (error) {
    notify({
      phase: "error",
      message: messageOf(error, "Couldn’t check this link. Sign in or request another link."),
    })
  }
}

function VerificationStatus({ state }: { state: EmailActionState }) {
  if (state.phase === "pending") return <Status tone="busy">Checking your verification link…</Status>
  const failed = state.phase === "error"
  return (
    <Alert variant={failed ? "destructive" : "default"} role={failed ? "alert" : undefined}>
      <AlertTitle>{failed ? "This link didn’t work" : state.phase === "existing" ? "You’re already signed in" : "Email verified"}</AlertTitle>
      <AlertDescription>{state.message}</AlertDescription>
    </Alert>
  )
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
          <VerificationStatus state={state} />
        </div>
        <div className="setup-actions">
          {state.phase === "done" && <LinkButton href="/onboarding/">Continue to Aboiteau</LinkButton>}
          {state.phase === "existing" && <LinkButton href="/workspace/">Return to your account</LinkButton>}
          {state.phase === "sign-in" && <LinkButton href="/workspace/">Sign in</LinkButton>}
          {state.phase === "error" && (
            <>
              <LinkButton href="/verify-email/">Get a new verification link</LinkButton>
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
  const token = useLinkToken()
  /**
   * @effect Verify the link token once when present.
   * @effect-deps token
   * @effect-side-effects Confirm session state before and after verifying a link.
   * @effect-why-not-loader The token only exists in the browser URL.
   */
  useEffect(() => {
    if (token) void runVerifyEmail(token, dispatch)
  }, [token])
  if (!token) return (
    <main id="main" className="auth-page">
      <div className="auth-card"><AuthForm mode="request-verification" redirectTo="/workspace/" /></div>
    </main>
  )
  return <VerifyEmailView state={state} onRetry={() => void runVerifyEmail(token, dispatch)} />
}