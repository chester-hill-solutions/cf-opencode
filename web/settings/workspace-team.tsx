import { useReducer, useRef, useState } from "react"
import { Button, Field, FieldLabel, Input, NativeSelect } from "@aboiteau/ui"
import type { WorkspaceTeam } from "../../src/workspace-team"
import { sameBinding, scopeKey } from "../shared/agent-scope"
import { ApiError } from "../shared/api"
import { useSession } from "../shared/session"
import { ConfirmChange, Directory, expiry } from "./team-directory"
import { changeTeam, issueInvitation, readTeam, teamFailure, type Invite, type TeamChange } from "./team-api"
import { invitationLink } from "./workspace-invite"

type Props = { disabled: boolean; onDirtyChange(value: boolean): void }
type Scope = { workspaceID: string; viewer: string }
type Link = { url: string; email: string; expiresAt: number }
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
      <p role="status"><strong>Invitation created, not emailed.</strong> Share this link privately with {link.email}.</p>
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

const initial: Invite = { email: "", role: "member" }

function InviteForm({ team, disabled, onDirtyChange, send }: Props & { team: WorkspaceTeam; send(invite: Invite): void }) {
  const [draft, setDraft] = useState(initial)
  function edit(next: Invite) {
    setDraft(next)
    onDirtyChange(!!next.email || next.role !== initial.role)
  }
  return (
    <form className="team-invitation" onSubmit={event => {
      event.preventDefault()
      if (draft.email.trim() && !disabled) send(draft)
    }}>
      <h3>Invite someone to {team.workspaceName}</h3>
      <p>Invite trusted collaborators only. Members can use Work, view history and usage, and run code that can access runtime credentials on every agent in this workspace. Admins can also change agent settings, manage Slack access and invite or remove members.</p>
      <div className="team-invite-fields">
        <Field>
          <FieldLabel htmlFor="team-email">Invitee email</FieldLabel>
          <Input id="team-email" type="email" required autoCapitalize="none" spellCheck={false} autoComplete="off"
            disabled={disabled} value={draft.email} onChange={event => edit({ ...draft, email: event.target.value })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="team-role">Invitation role</FieldLabel>
          <NativeSelect id="team-role" disabled={disabled || team.role !== "owner"} value={draft.role}
            onChange={event => edit({ ...draft, role: event.target.value === "admin" ? "admin" : "member" })}>
            <option value="member">Member</option>
            {team.role === "owner" && <option value="admin">Admin</option>}
          </NativeSelect>
        </Field>
      </div>
      <p className="team-note">Only the owner can manage admins. You’ll get a private link to share. No email will be sent.</p>
      <div className="team-actions">
        <Button type="submit" size="sm" isDisabled={disabled || !draft.email.trim()}>Create invitation</Button>
        <Button type="button" size="sm" variant="ghost" isDisabled={disabled} onPress={() => edit(initial)}>Clear invitation</Button>
      </div>
    </form>
  )
}

function People({ disabled, onDirtyChange, workspaceID, viewer }: Props & Scope) {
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

  const load = () => void request(async () => ({ kind: "ready", team: await readTeam(workspaceID) }))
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
  const directoryLocked = inviteLocked || inviting
  return (
    <>
      {panel.message && <p role="status">{panel.message}</p>}
      {writing && <p role="status">Updating workspace access…</p>}
      <InviteForm team={team} disabled={inviteLocked} onDirtyChange={dirty => {
        setInviting(dirty)
        setInviteIssue("")
        onDirtyChange(dirty)
      }}
        send={invite => void request(async () => {
          const result = await issueInvitation(team, invite)
          return { kind: "invited", link: { email: invite.email.trim(), url: invitationLink(result, window.location.origin), expiresAt: result.expiresAt } }
        }, "sending")} />
      {inviteIssue && <p role="alert">{inviteIssue}</p>}
      {change && <ConfirmChange change={change} disabled={locked} cancel={reset}
        save={() => void request(async () => ({
          kind: "ready", team: await changeTeam(team, change), message: "Workspace access updated.",
        }), "updating")} />}
      <Directory team={team} viewer={viewer} disabled={directoryLocked} confirm={selected => {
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
  const agent = state.session.agents?.find(item => sameBinding(state.session, item))
  if (!agent) return null
  if (agent.role !== "owner" && agent.role !== "admin") {
    return <p>Ask a workspace owner or admin to manage people and invitations.</p>
  }
  return (
    <div className="team-panel">
      <p><strong>{agent.workspaceName || agent.tenantID}</strong> · {agent.role === "owner" ? "Owner" : "Admin"}</p>
      <People key={scopeKey(state.session) + agent.role} workspaceID={agent.tenantID} viewer={state.session.user.id} {...props} />
    </div>
  )
}
