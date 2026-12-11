import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react"
import { Button, LinkButton } from "@aboiteau/ui"
import type { WorkRunTransferOffer, WorkRunTransferResult } from "../../src/work-run-transfer"
import { signOut, useSession } from "../shared/session"
import { AuthForm } from "../shared/token-form"
import { dateTime } from "./work-data"
import {
  claimWorkRun, readWorkRunTransfer, workRunFailure, workRunResultLink, type ClaimFailure, type WorkRunTarget,
} from "./work-run-claim-data"

const unavailable = "This Work result is unavailable. Reopen the original link with the verified account it was sent to."

type ClaimView =
  | { phase: "reading" }
  | { phase: "read-failed"; failure: ClaimFailure }
  | { phase: "preview"; offer: WorkRunTransferOffer; claim: "ready" | "pending" | "retry" }
  | { phase: "claim-unavailable" }
  | { phase: "claimed"; result: WorkRunTransferResult; justClaimed: boolean }

function replaceClaimView(_state: ClaimView, next: ClaimView): ClaimView { return next }

function openedClaim(response: Awaited<ReturnType<typeof readWorkRunTransfer>>): ClaimView {
  if (response.type === "result") return { phase: "claimed", result: response.result, justClaimed: false }
  const { offer } = response
  if (offer.claimedAt === null) return { phase: "preview", offer, claim: "ready" }
  return { phase: "claimed", result: { ...offer, claimedAt: offer.claimedAt }, justClaimed: false }
}

function useAuthorizedClaim({ id, kind }: WorkRunTarget & { id: string }) {
  const [view, dispatch] = useReducer(replaceClaimView, { phase: "reading" })
  const [attempt, setAttempt] = useState(0)
  const pendingClaim = useRef<AbortController | null>(null)

  /**
   * @effect Read an offer or result for the signed-in session and exact fragment.
   * @effect-deps id, kind, attempt
   * @effect-side-effects Cancel the protected read when the session or target changes.
   * @effect-why-not-loader The identifier exists only in the browser fragment.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readWorkRunTransfer({ id, kind }, controller.signal).then(
      response => { if (!controller.signal.aborted) dispatch(openedClaim(response)) },
      cause => { if (!controller.signal.aborted) dispatch({ phase: "read-failed", failure: workRunFailure(cause) }) },
    )
    return () => controller.abort()
  }, [id, kind, attempt])

  /**
   * @effect Abandon the response of a claim when this session or target is removed.
   * @effect-deps none
   * @effect-side-effects Abort the in-flight claim before rendering a different surface.
   * @effect-why-not-loader Claiming requires an explicit authenticated action.
   */
  useLayoutEffect(() => () => pendingClaim.current?.abort(), [])

  async function claim() {
    if (view.phase !== "preview" || pendingClaim.current) return
    const controller = new AbortController()
    pendingClaim.current = controller
    dispatch({ ...view, claim: "pending" })
    try {
      const result = await claimWorkRun(id, controller.signal)
      if (controller.signal.aborted) return
      dispatch({ phase: "claimed", result, justClaimed: true })
      window.history.replaceState(window.history.state, "", workRunResultLink(result.id))
    } catch (cause) {
      if (!controller.signal.aborted) {
        dispatch(workRunFailure(cause) === "unavailable" ? { phase: "claim-unavailable" } : { ...view, claim: "retry" })
      }
    } finally {
      pendingClaim.current = null
    }
  }

  function retryRead() {
    dispatch({ phase: "reading" })
    setAttempt(current => current + 1)
  }

  return { view, claim, retryRead, retried: attempt > 0 }
}

function claimFeedback(view: ClaimView): { message: string; error?: boolean } {
  switch (view.phase) {
    case "read-failed": return { message: view.failure === "unavailable" ? unavailable : "Couldn’t open this Work result. Try again.", error: true }
    case "claim-unavailable": return { message: unavailable, error: true }
    case "claimed": return { message: "Work result claimed and saved in your account." }
    case "preview": return view.claim === "retry" ? { message: "Couldn’t confirm the claim. Try again.", error: true } : { message: "" }
    case "reading": return { message: "" }
  }
}

function ResultText({ result }: { result: WorkRunTransferOffer | WorkRunTransferResult }) {
  return <div className="work-reply">
    <p className="connection-note">Work completed {dateTime(result.source.finishedAt)}</p>
    <pre aria-label="Work reply">{result.reply}</pre>
    <details className="review-changes">
      <summary className="cursor-pointer font-semibold">Source record</summary>
      <dl className="review-facts">
        <div><dt>Original Work turn ID</dt><dd><code>{result.source.turnID}</code></dd></div>
        <div><dt>Reply SHA-256</dt><dd><code>{result.source.replySHA256}</code></dd></div>
      </dl>
    </details>
  </div>
}

function UseDifferentAccount() {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  async function switchAccount() {
    if (pending) return
    setPending(true)
    setError(false)
    try { await signOut() }
    catch { setError(true) }
    finally { setPending(false) }
  }
  return <>
    <Button variant="outline" isPending={pending} onPress={switchAccount}>
      {pending ? "Signing out…" : "Use a different account"}
    </Button>
    <span className={error ? "field-error" : "sr-only"} role="status">{error ? "Couldn’t sign out. Try again." : ""}</span>
  </>
}

function ClaimPreview({ offer }: { offer: WorkRunTransferOffer }) {
  return <>
    <p>Claim this Work result to keep a copy in your account.</p>
    <ResultText result={offer} />
    <p className="connection-note">Offer expires {dateTime(offer.expiresAt)}</p>
  </>
}

function ClaimAction({ view, claim, retryRead, retried }: ReturnType<typeof useAuthorizedClaim>) {
  switch (view.phase) {
    case "reading": return retried ? <Button variant="outline" isPending>Opening Work result…</Button> : null
    case "read-failed": return view.failure === "retry" ? <Button variant="outline" onPress={retryRead}>Try again</Button> : null
    case "claimed": return null
    case "claim-unavailable": return <Button variant="outline" aria-disabled>Claim unavailable</Button>
    case "preview": return <Button isPending={view.claim === "pending"} onPress={claim}>
      {view.claim === "pending" ? "Claiming Work result…" : "Claim Work result"}
    </Button>
  }
}

function ClaimFeedback({ view }: { view: ClaimView }) {
  const { message, error } = claimFeedback(view)
  return <p role="status" aria-atomic="true" className={message ? error ? "field-error" : "connection-note" : "sr-only"}>
    {message}
  </p>
}

function AuthorizedClaim({ target }: { target: WorkRunTarget & { id: string } }) {
  const action = useAuthorizedClaim(target)
  const { view } = action
  const navigation = useRef<HTMLDivElement>(null)
  const justClaimed = view.phase === "claimed" && view.justClaimed
  const canSwitch = view.phase === "claim-unavailable" || view.phase === "read-failed" && view.failure === "unavailable"

  /**
   * @effect Continue keyboard navigation after an explicit claim replaces its action.
   * @effect-deps justClaimed
   * @effect-side-effects Focus the Work link after success.
   * @effect-why-not-loader Focus follows the committed claim result in the DOM.
   */
  useLayoutEffect(() => {
    if (justClaimed) navigation.current?.querySelector<HTMLAnchorElement>("a")?.focus()
  }, [justClaimed])

  return <>
    {view.phase === "reading" && <p className="connection-note">Checking this Work result link…</p>}
    {view.phase === "preview" && <ClaimPreview offer={view.offer} />}
    {view.phase === "claimed" && <ResultText result={view.result} />}
    <ClaimFeedback view={view} />
    <div className="setup-actions" ref={navigation}>
      <ClaimAction {...action} />
      {canSwitch && <UseDifferentAccount />}
      <LinkButton href="/workspace/" variant={view.phase === "claimed" ? "default" : "ghost"}>Open Work</LinkButton>
    </div>
  </>
}

function useClaimSession() {
  const session = useSession()
  const { refresh } = session

  /**
   * @effect Recheck the shared account session when the user returns from email verification.
   * @effect-deps refresh
   * @effect-side-effects Refresh the session when this tab regains focus or becomes visible.
   * @effect-why-not-loader Email verification may complete in another browser tab.
   */
  useEffect(() => {
    const onReturn = () => { if (document.visibilityState === "visible") void refresh() }
    window.addEventListener("focus", onReturn)
    document.addEventListener("visibilitychange", onReturn)
    return () => {
      window.removeEventListener("focus", onReturn)
      document.removeEventListener("visibilitychange", onReturn)
    }
  }, [refresh])
  return session
}

function ClaimPageBody({ target }: { target: WorkRunTarget }) {
  const session = useClaimSession()
  if (!target.id) return <>
    <p className="connection-note">{unavailable}</p>
    <LinkButton href="/workspace/" variant="outline">Open Work</LinkButton>
  </>
  if (session.status === "signed-in") {
    return <AuthorizedClaim key={`${session.session.user.id}:${session.session.session.id}`} target={{ ...target, id: target.id }} />
  }
  if (session.status === "loading") return <p className="connection-note">Checking your account…</p>
  if (session.status === "error") return <>
    <p role="status" className="field-error">Couldn’t check your account. Try again.</p>
    <Button variant="outline" onPress={() => void session.refresh(true)}>Try again</Button>
  </>
  return <>
    {target.kind === "offer"
      ? <p>To claim this result, use the email address it was shared with.</p>
      : <p>Sign in with the account that claimed this Work result.</p>}
    {target.kind === "offer" && <p className="connection-note">After verifying your email, return to this tab or reopen your original Work result link.</p>}
    <AuthForm mode={target.kind === "offer" ? "sign-up" : "sign-in"} />
  </>
}

export function WorkRunClaim({ target }: { target: WorkRunTarget }) {
  /**
   * @effect Identify the protected Work result page while this browser route is open.
   * @effect-deps none
   * @effect-side-effects Set and restore only the document title.
   * @effect-why-not-loader This route is selected by the browser fragment.
   */
  useEffect(() => {
    const previous = document.title
    document.title = "Aboiteau · Work result"
    return () => { document.title = previous }
  }, [])

  return <main id="main" className="auth-page">
    <div className="auth-card min-w-0">
      <div className="section-heading"><h1>Work result</h1></div>
      <ClaimPageBody target={target} />
    </div>
  </main>
}
