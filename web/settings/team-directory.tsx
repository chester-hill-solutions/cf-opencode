import { Button, Status } from "@aboiteau/ui"
import type { DelegatedRole, WorkspaceTeam } from "../../src/workspace-team"
import type { TeamChange } from "./team-api"

type DirectoryProps = {
  team: WorkspaceTeam
  viewer: string
  disabled: boolean
  confirm(change: TeamChange): void
}

const titles = { owner: "Owner", admin: "Admin", member: "Member" }
export const expiry = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

function Person({ team, viewer, disabled, confirm, person }: DirectoryProps & { person: WorkspaceTeam["members"][number] }) {
  const { userID, email, role } = person
  const editable = viewer !== userID && role !== "owner" && (team.role === "owner" || role === "member")
  const next: DelegatedRole = role === "admin" ? "member" : "admin"
  const label = next === "admin" ? "Make admin" : "Make member"
  return (
    <li className="team-person">
      <div><strong>{email}</strong>{userID === viewer && <span> (you)</span>}</div>
      <Status>{titles[role]}</Status>
      {editable && (
        <div className="team-actions">
          {team.role === "owner" && (
            <Button type="button" variant="outline" size="sm" isDisabled={disabled}
              aria-label={next === "admin" ? "Make " + email + " an admin" : "Make " + email + " a member"}
              onPress={() => confirm({ kind: "role", userID, email, role: next })}>{label}</Button>
          )}
          <Button type="button" variant="ghost" size="sm" isDisabled={disabled} aria-label={"Remove " + email}
            onPress={() => confirm({ kind: "remove", userID, email })}>Remove</Button>
        </div>
      )}
    </li>
  )
}

export function Directory(props: DirectoryProps) {
  const { team, disabled, confirm } = props
  return (
    <div className="team-directory">
      <h3>Members ({team.members.length})</h3>
      <ul>{team.members.map(person => <Person key={person.userID} person={person} {...props} />)}</ul>
      <h3>Pending invitations ({team.invitations.length})</h3>
      {team.invitations.length === 0 ? <p className="team-note">No pending invitations.</p> : (
        <ul>
          {team.invitations.map(({ invitationID, email, expiresAt, role }) => (
            <li key={invitationID} className="team-person">
              <div>
                <strong>{email}</strong>
                <p className="team-note">Expires {expiry(expiresAt)}</p>
              </div>
              <Status>{titles[role]}</Status>
              {(role === "member" || team.role === "owner") && (
                <Button type="button" variant="outline" size="sm" aria-label={"Revoke invitation for " + email}
                  isDisabled={disabled} onPress={() => confirm({ kind: "revoke", email, invitationID })}>Revoke</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function effect(change: TeamChange) {
  if (change.kind === "remove") return "They’ll lose access through this membership. Existing work and conversations stay in the workspace."
  if (change.kind === "revoke") return "The invitation link will stop working."
  return change.role === "admin"
    ? "As an admin, they can manage settings, Slack access and members."
    : "As a member, they can use Work but can no longer manage workspace settings or members."
}

export function ConfirmChange({ change, disabled, save, cancel }: {
  change: TeamChange
  disabled: boolean
  save(): void
  cancel(): void
}) {
  const label = { remove: "Remove member", revoke: "Revoke invitation", role: "Change role" }[change.kind]
  return (
    <div className="team-confirm" role="group" aria-labelledby="team-confirm-title"
      ref={element => { if (element && !disabled) element.focus() }} tabIndex={-1}>
      <h3 id="team-confirm-title">{label} · {change.email}</h3>
      <p>{effect(change)}</p>
      <div className="team-actions">
        <Button type="button" variant="outline" size="sm" isDisabled={disabled} onPress={cancel}>Cancel</Button>
        <Button type="button" size="sm" isDisabled={disabled} onPress={save}>{label}</Button>
      </div>
    </div>
  )
}
