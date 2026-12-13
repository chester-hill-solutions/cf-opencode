import { useReducer, useRef, useState } from "react"
import { Button, Field, FieldLabel, Input, NativeSelect } from "@aboiteau/ui"
import { canDelegate, hasWorkspacePermission } from "../../src/workspace-permissions"
import type { WorkspaceTeam } from "../../src/workspace-team"
import { activeAgent, scopeKey } from "../shared/agent-scope"
import { roleLabel } from "../shared/workspace-picker"
import { ApiError } from "../shared/api"
import { useSession } from "../shared/session"
import { ConfirmChange, Directory, expiry } from "./team-directory"
import { InvitationAccess, YourAccess } from "./team-access"
import { changeTeam, issueInvitation, readTeam, teamFailure, type Invite, type TeamChange, type TeamScope } from "./team-api"
import { invitationLink } from "./workspace-invite"

type Props = { disabled: boolean; onDirtyChange(value: boolean): void }
type Link = Invite & { url: string; workspaceName: string; expiresAt: number }
type Panel =
  | { kind: "closed" | "loading" }
  | { kind: "failed"; message: string }
  | { kind: "invited"; link: Link }
  | { kind: "ready"; team: WorkspaceTeam; message?: string }

type PanelEvent = { type: "load" | "close" } | { type: "received"; panel: Panel } | { type: "failed"; message: string }
function reducePanel(_panel: Panel, event: PanelEvent): Panel {
  switch (event.type) {
    case "load": return { kind: "loading" }
    case "close": return { kind: "closed" }
    case "received": return event.panel
    case "failed": return { kind: "failed", message: event.message }
  }
}

function CopyLink({ link, close }: { link: Link; close(): void }) {
  const [result, setResult] = useState("")
  const input = useRef<HTMLInputElement>(null)
  async function copy() {
    try {
      await navigator.clipboard.writeText(link.url)
      setResult("Invitation link copied.")
    } catch {
      input.current?.select()
      setResult("Copy the selected link manually.")
    }
  }
  return (
    <div className="team-invitation">
      <p role="status"><strong>Invitation created, not emailed.</strong> Share this link privately with {link.email} for {roleLabel[link.role]} access to {link.workspaceName}.</p>
      <Field>
        <FieldLabel htmlFor="team-invite-link">Invitation link</FieldLabel>
        <Input id="team-invite-link" readOnly ref={input} value={link.url} autoComplete="off" spellCheck={false}
          onFocus={event => event.target.select()} aria-describedby="team-link-note" />
      </Field>
      <p className="team-note" id="team-link-note">
        Only that verified email can accept. The link expires {expiry(link.expiresAt)}. Copy it before closing. It won’t be shown again.
      </p>
      <div className="team-actions">
        <Button type="button" size="sm" onPress={() => void copy()}>Copy invitation link</Button>
        <Button type="button" size="sm" variant="outline" onPress={close}>Close invitation</Button>
      </div>
      {result && <p role="status">{result}</p>}
    </div>
  )
}

async function createInvitation(team: WorkspaceTeam, invite: Invite): Promise<Panel> {
  const result = await issueInvitation(team, invite)
  const link = {
    role: invite.role, workspaceName: team.workspaceName, email: invite.email.trim(),
    url: invitationLink(result, window.location.origin), expiresAt: result.expiresAt,
  }
  return { kind: "invited", link }
}

const initial: Invite = { email: "", role: "member" }
const invitationStarted = (draft: Invite) => !!draft.email || draft.role !== initial.role

function InviteForm({ team, disabled, onDirtyChange, send }: Props & { team: WorkspaceTeam; send(invite: Invite): void }) {
  const [draft, setDraft] = useState(initial)
  const admin = canDelegate(team.role, "admin")
  function edit(next: Invite) {
    setDraft(next)
    onDirtyChange(invitationStarted(next))
  }
  return (
    <form className="team-invitation" onSubmit={event => {
      event.preventDefault()
      if (draft.email.trim() && !disabled) send(draft)
    }}>
      <h3>Invite someone to {team.workspaceName}</h3>
      <p>Invite only people you trust. Code they run can access runtime credentials.</p>
      <div className="team-invite-fields">
        <Field>
          <FieldLabel htmlFor="team-email">Invitee email</FieldLabel>
          <Input id="team-email" type="email" required autoCapitalize="none" spellCheck={false} autoComplete="off"
            disabled={disabled} value={draft.email} onChange={event => edit({ ...draft, email: event.target.value })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="team-role">Invitation role</FieldLabel>
          <NativeSelect id="team-role" disabled={disabled || !admin} value={draft.role} aria-describedby="team-role-access"
            onChange={event => edit({ ...draft, role: event.target.value === "admin" ? "admin" : "member" })}>
            <option value="member">Member</option>
            {admin && <option value="admin">Administrator</option>}
          </NativeSelect>
        </Field>
      </div>
      <div id="team-role-access" aria-live="polite">
        <InvitationAccess role={draft.role} />
        {!admin && <p className="team-note">Only an owner can invite administrators.</p>}
      </div>
      <p className="team-note">You’ll get a private link to share. No email will be sent.</p>
      <div className="team-actions">
        <Button type="submit" size="sm" isDisabled={disabled || !draft.email.trim()}>Create invitation</Button>
        <Button type="button" size="sm" variant="ghost" isDisabled={disabled} onPress={() => edit(initial)}>Clear invitation</Button>
      </div>
      {invitationStarted(draft) && <p className="team-note">Create or clear this invitation before changing other people’s access.</p>}
    </form>
  )
}

function People({ disabled, onDirtyChange, scope }: Props & { scope: TeamScope }) {
  const [panel, dispatch] = useReducer(reducePanel, { kind: "closed" })
  const [change, setChange] = useState<TeamChange>()
  const [inviting, setInviting] = useState(false)
  const [inviteIssue, setInviteIssue] = useState("")
  const [writing, setWriting] = useState<"sending" | "updating">()
  const lock = useRef(false)

  function reset() {
    setChange(undefined)
    setInviting(false)
    setInviteIssue("")
    onDirtyChange(false)
  }

  async function request(task: () => Promise<Panel>, operation?: "sending" | "updating") {
    if (lock.current || disabled) return
    lock.current = true
    if (!operation) dispatch({ type: "load" })
    setWriting(operation)
    try {
      const next = await task()
      dispatch({ type: "received", panel: next })
      setChange(undefined)
      setInviting(false)
      setInviteIssue("")
      onDirtyChange(next.kind === "invited")
    } catch (error) {
      if (operation === "sending" && error instanceof ApiError && error.status === 400) {
        return setInviteIssue(teamFailure(error, false))
      }
      reset()
      dispatch({ type: "failed", message: teamFailure(error, !operation) })
    } finally {
      setWriting(undefined)
      lock.current = false
    }
  }

  const load = () => void request(async () => ({ kind: "ready", team: await readTeam(scope) }))
  function closeInvitation() {
    reset()
    if (disabled) dispatch({ type: "close" })
    else load()
  }
  if (panel.kind === "invited") return <CopyLink link={panel.link} close={closeInvitation} />
  if (panel.kind !== "ready") return <PeopleGate panel={panel} disabled={disabled} load={load} />
  const { team } = panel
  const locked = disabled || !!writing
  const inviteLocked = locked || !!change
  const directoryLocked = locked || inviting
  return (
    <>
      {panel.message && <p role="status">{panel.message}</p>}
      {writing && <p role="status">Updating workspace access…</p>}
      <InviteForm team={team} disabled={inviteLocked} onDirtyChange={dirty => {
        setInviting(dirty)
        setInviteIssue("")
        onDirtyChange(dirty)
      }}
        send={invite => void request(() => createInvitation(team, invite), "sending")} />
      {inviteIssue && <p role="alert">{inviteIssue}</p>}
      {change && <ConfirmChange team={team} change={change} disabled={locked} cancel={reset}
        save={() => void request(async () => ({
          kind: "ready", team: await changeTeam(team, change, scope), message: "Workspace access updated.",
        }), "updating")} />}
      <Directory team={team} viewer={scope.viewer} disabled={directoryLocked} confirm={selected => {
        setChange(selected)
        onDirtyChange(true)
      }} />
      <div className="team-actions">
        <Button type="button" size="sm" variant="outline" isDisabled={directoryLocked}
          onPress={() => { reset(); dispatch({ type: "close" }) }}>Close people</Button>
      </div>
    </>
  )
}

function PeopleGate({ panel, disabled, load }: { panel: Panel; disabled: boolean; load(): void }) {
  if (panel.kind === "loading") return <p role="status">Loading people…</p>
  return (
    <div>
      {panel.kind === "failed" && <p role="alert">{panel.message}</p>}
      <Button type="button" size="sm" variant="outline" isDisabled={disabled} onPress={load}>
        {panel.kind === "failed" ? "Reload people" : "Manage people"}
      </Button>
    </div>
  )
}

export function WorkspaceTeamPanel(props: Props) {
  const state = useSession()
  if (state.status !== "signed-in") return null
  const agent = activeAgent(state.session)
  if (!agent) return null
  const { role } = agent
  return (
    <div className="team-panel">
      <YourAccess agent={agent} />
      {role && hasWorkspacePermission(role, "members.manage") && (
        <People key={scopeKey(state.session)} scope={{ workspaceID: agent.tenantID, role, viewer: state.session.user.id }} {...props} />
      )}
    </div>
  )
}
