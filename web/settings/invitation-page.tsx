import { useEffect, useReducer, useRef, useState } from "react"
import { Button, LinkButton, Status } from "@aboiteau/ui"
import type { DelegatedRole } from "../../src/workspace-team"
import { ApiError } from "../shared/api"
import { notifyTabs, scopeKey } from "../shared/agent-scope"
import { refreshSession, signOut, switchAgent, useSession, type BrowserSession } from "../shared/session"
import { SiteHeader } from "../shared/site-header"
import { AuthForm } from "../shared/token-form"
import { InvitationAccess } from "./team-access"
import { agentApi } from "./agent-api"
import type { Invitation } from "./workspace-invite"

type Join = { workspaceID: string; workspaceName: string }
type Preview = Join & { role: DelegatedRole; expiresAt: number }
type State = { kind: "reading" } | { kind: "preview" | "accepting"; view: Preview }
  | { kind: "joined"; workspace: Join } | { kind: "wrong" | "expired" | "retry" | "uncertain" }

function failure(cause: unknown, accepting = false): State {
  if (cause instanceof ApiError) {
    if (cause.status === 403) return { kind: "wrong" }
    if ([400, 404, 410].includes(cause.status)) return { kind: "expired" }
  }
  return { kind: accepting ? "uncertain" : "retry" }
}

type EnterState = "ready" | "switching" | "error"
function enterState(current: EnterState, event: "switch" | "fail"): EnterState {
  if (event === "switch" && current === "ready") return "switching"
  if (event === "fail" && current === "switching") return "error"
  return current
}

function Joined({ session, workspace }: { session: BrowserSession; workspace: Join }) {
  const [status, transition] = useReducer(enterState, "ready")
  const agent = session.agents?.find(item => item.tenantID === workspace.workspaceID)
  async function enter() {
    if (!agent || status !== "ready") return
    transition("switch")
    try {
      await switchAgent({ tenantID: agent.tenantID, agentID: agent.agentID })
      window.location.replace("/workspace/")
    } catch { transition("fail") }
  }
  return (
    <>
      <p role="status">You joined <strong>{workspace.workspaceName}</strong>. Your current workspace hasn’t changed.</p>
      {agent && <Button pending={status === "switching"} pendingLabel="Switching…" isDisabled={status !== "ready"}
        onPress={() => void enter()}>Open {workspace.workspaceName} in Work</Button>}
      {status === "error" && <p role="alert">Couldn’t confirm the switch. Check your active workspace in Settings.</p>}
    </>
  )
}

function InvitationFailure({ kind, retry }: { kind: "wrong" | "expired" | "retry" | "uncertain"; retry(): void }) {
  const [message, setMessage] = useState("")
  if (kind === "wrong") return (
    <>
      <p role="alert">This invitation isn’t available to this account. Check that you signed in with the invited email address. If it matches, ask a workspace administrator for a new link.</p>
      <Button variant="outline" onPress={() => { void signOut().catch(() => setMessage("Couldn’t sign out. Try again.")) }}>
        Use another account
      </Button>
      {message && <p role="alert">{message}</p>}
    </>
  )
  if (kind === "expired") return <Expired />
  return (
    <>
      <p role="alert">{kind === "uncertain"
        ? "Couldn’t confirm that you joined. Check your workspaces before trying again."
        : "Couldn’t check this invitation. Please try again."}</p>
      <Button variant="outline" onPress={retry}>Check invitation again</Button>
    </>
  )
}

function Expired() {
  return <p role="alert">This invitation is invalid, expired, already used or revoked. Ask a workspace administrator for a new link.</p>
}

function invitationState(state: State, next: State) {
  if (state.kind === "joined" || (next.kind === "accepting" && state.kind !== "preview")) return state
  return next
}

function ReviewInvite({ invitation, session }: { invitation: Invitation; session: BrowserSession }) {
  const [state, setState] = useReducer(invitationState, { kind: "reading" })
  const [revision, setRevision] = useState(0)
  const sending = useRef(false)
  /**
   * @effect Resolve an invitation only for the verified session and its current scope.
   * @effect-deps invitation, revision
   * @effect-side-effects POST the memory-only link details for preview and cancel stale reads.
   * @effect-why-not-loader A user can sign in or change accounts directly on the invitation page.
   */
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
    void agentApi<Preview>("/api/workspace/invitations/preview", { body: invitation, signal }).then(view => {
      if (view.workspaceID !== invitation.workspaceID || !view.workspaceName || !Number.isFinite(view.expiresAt) ||
        !["admin", "member"].includes(view.role)) throw new Error()
      if (!signal.aborted) setState({ kind: "preview", view })
    }).catch(cause => { if (!controller.signal.aborted) setState(failure(cause)) })
    return () => controller.abort()
  }, [invitation, revision])

  async function accept(view: Preview) {
    if (sending.current) return
    sending.current = true
    setState({ kind: "accepting", view })
    try {
      const workspace = await agentApi<Join>("/api/workspace/accept", { body: invitation })
      if (workspace.workspaceID !== view.workspaceID || !workspace.workspaceName) throw new Error()
      notifyTabs()
      await refreshSession(true)
      setState({ kind: "joined", workspace })
    } catch (cause) { setState(failure(cause, true)) }
    finally { sending.current = false }
  }

  if (state.kind === "reading") return <Status role="status" tone="busy">Checking invitation…</Status>
  if (state.kind === "joined") return <Joined session={session} workspace={state.workspace} />
  if (state.kind !== "preview" && state.kind !== "accepting") {
    return <InvitationFailure kind={state.kind} retry={() => { setState({ kind: "reading" }); setRevision(n => n + 1) }} />
  }
  const { view } = state
  return (
    <>
      <p>Join <strong>{view.workspaceName}</strong> <code>({view.workspaceID})</code></p>
      <InvitationAccess role={view.role} joining />
      <p>Expires {new Date(view.expiresAt).toLocaleString()}</p>
      <Button isDisabled={state.kind === "accepting"} pending={state.kind === "accepting"} pendingLabel="Joining…"
        onPress={() => void accept(view)}>Accept invitation</Button>
    </>
  )
}

function InvitationContent({ invitation }: { invitation?: Invitation }) {
  const state = useSession()
  if (!invitation) return <Expired />
  if (state.status === "loading") return <Status tone="busy" role="status">Checking your account…</Status>
  if (state.status === "error") return <Button onPress={() => void state.refresh(true)}>Retry account check</Button>
  if (state.status !== "signed-in") return (
    <>
      <p>Sign in with the invited email address. New here? Create an account using that address, then verify it and reopen the invitation link.</p>
      <AuthForm />
    </>
  )
  return (
    <>
      <p>Signed in as <strong>{state.session.user.email}</strong></p>
      <ReviewInvite key={scopeKey(state.session)} invitation={invitation} session={state.session} />
    </>
  )
}

export function InvitationPage({ invitation }: { invitation?: Invitation }) {
  return (
    <>
      <SiteHeader page="settings" />
      <main id="main" className="content-layout">
        <div className="page-heading"><h1>Workspace invitation</h1></div>
        <section className="settings-section workspace-invitation" aria-label="Invitation details">
          <InvitationContent invitation={invitation} />
          <LinkButton variant="outline" href="/settings/">Return to Settings</LinkButton>
        </section>
      </main>
    </>
  )
}
