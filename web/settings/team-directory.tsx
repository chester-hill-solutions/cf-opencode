import {
  AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  Button, Status,
} from "@aboiteau/ui"
import type { DelegatedRole, WorkspaceTeam } from "../../src/workspace-team"
import { roleLabel } from "../shared/workspace-picker"
import { RoleChange } from "./team-access"
import { canDelegate } from "../../src/workspace-permissions"
import type { TeamChange } from "./team-api"

type DirectoryProps = {
  team: WorkspaceTeam
  viewer: string
  disabled: boolean
  confirm(change: TeamChange): void
}

export const expiry = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

function lockReason(self: boolean, owner: boolean) {
  if (self) return "You can’t change your own access."
  return owner ? "Owner access is fixed." : "Only the owner can change this role."
}

function Person({ team, viewer, disabled, confirm, person }: DirectoryProps & { person: WorkspaceTeam["members"][number] }) {
  const { userID, email, role } = person
  const editable = viewer !== userID && canDelegate(team.role, role)
  const next: DelegatedRole = role === "admin" ? "member" : "admin"
  const label = next === "admin" ? "Make admin" : "Make member"
  return (
    <li className="team-person">
      <div><strong>{email}</strong>{userID === viewer && <span> (you)</span>}</div>
      <Status>{roleLabel[role]}</Status>
      {editable ? (
        <div className="team-actions">
          {canDelegate(team.role, next) && (
            <Button type="button" variant="outline" size="sm" isDisabled={disabled}
              aria-label={next === "admin" ? "Make " + email + " an admin" : "Make " + email + " a member"}
              onPress={() => confirm({ kind: "role", userID, email, from: role, role: next })}>{label}</Button>
          )}
          <Button type="button" variant="ghost" size="sm" isDisabled={disabled} aria-label={"Remove " + email}
            onPress={() => confirm({ kind: "remove", userID, email })}>Remove</Button>
        </div>
      ) : (
        <span className="team-note">{lockReason(viewer === userID, role === "owner")}</span>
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
              <Status>{roleLabel[role]}</Status>
              {canDelegate(team.role, role) ? (
                <Button type="button" variant="outline" size="sm" aria-label={"Revoke invitation for " + email}
                  isDisabled={disabled} onPress={() => confirm({ kind: "revoke", email, invitationID })}>Revoke</Button>
              ) : <span className="team-note">Only the owner can revoke this invitation.</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Effect({ change }: { change: TeamChange }) {
  if (change.kind === "revoke") return <p>The invitation link will stop working.</p>
  return (
    <>
      {change.kind === "remove" ? (
        <p>They’ll lose access through this membership. Existing work and conversations stay. Separate grants are unchanged.</p>
      ) : <RoleChange from={change.from} to={change.role} />}
      <p>Any pending invitations they sent will stop working.</p>
    </>
  )
}

export function ConfirmChange({ team, change, disabled, save, cancel }: {
  team: WorkspaceTeam
  change: TeamChange
  disabled: boolean
  save(): void
  cancel(): void
}) {
  const label = { remove: "Remove member", revoke: "Revoke invitation", role: "Change role" }[change.kind]
  const title = change.kind === "role" ? "Change role to " + roleLabel[change.role] : label
  return (
    <AlertDialog isOpen onOpenChange={open => { if (!open && !disabled) cancel() }}
      isKeyboardDismissDisabled={disabled} className="team-confirm">
      <AlertDialogHeader>
        <AlertDialogTitle>{title}?</AlertDialogTitle>
        <AlertDialogDescription>
          <p><strong>{change.email}</strong> in <strong>{team.workspaceName}</strong> <code>({team.workspaceID})</code></p>
          <Effect change={change} />
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel size="touch" isDisabled={disabled}>Cancel</AlertDialogCancel>
        <Button size="touch" variant={change.kind === "role" ? "default" : "destructive"}
          pending={disabled} pendingLabel="Updating…" onPress={save}>{label}</Button>
      </AlertDialogFooter>
    </AlertDialog>
  )
}
