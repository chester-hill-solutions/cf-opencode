import { validTenantID } from "../shared/contracts/tenancy"

export type Invitation = { workspaceID: string; invitationID: string; token: string }

/** Restrict fragments to three opaque fields. No arbitrary redirects or named destinations. */
export function parseInvitation(hash: string): Invitation | undefined {
  const parts = /^#invite=([a-z0-9_-]+)\.([a-z0-9_-]{1,128})\.([a-z0-9_-]{16,512})$/i.exec(hash)
  if (!parts || !validTenantID(parts[1]) || !parts[2] || !parts[3]) return
  return { workspaceID: parts[1], invitationID: parts[2], token: parts[3] }
}

export function invitationLink(invitation: Invitation, origin: string) {
  const { workspaceID, invitationID, token } = invitation
  const fragment = "#invite=" + workspaceID + "." + invitationID + "." + token
  if (!parseInvitation(fragment)) throw new Error("This invitation link could not be prepared.")
  return origin + "/settings/" + fragment
}
