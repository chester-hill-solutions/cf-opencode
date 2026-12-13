import { DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm, Status } from "@aboiteau/ui"
import { workspacePermissions, type WorkspacePermission } from "../../src/workspace-permissions"
import type { DelegatedRole, TeamRole } from "../../src/workspace-team"
import type { BrowserAgent } from "../shared/agent-scope"
import { roleLabel, workspaceLabel } from "../shared/workspace-picker"

const groups = ["Work", "Agents", "Access"] as const
const actions: Record<WorkspacePermission, [typeof groups[number], ...string[]]> = {
  "work.use": ["Work", "run code", "read conversations", "approve individual requests"],
  "usage.read": ["Work", "view usage"],
  "agent.configure": ["Agents", "change agent settings"],
  "providers.read": ["Agents", "see provider status"],
  "providers.manage": ["Agents", "change provider connections"],
  "automations.manage": ["Agents", "manage schedules"],
  "members.manage": ["Access", "invite and remove members"],
  "slack.manage": ["Access", "manage Slack access"],
  "approvals.persist": ["Access", "save approvals", "answer credential requests"],
  "admins.manage": ["Access", "manage administrators"],
  "agent.rename": ["Agents", "rename agents"],
  "provider-keys.manage": ["Agents", "manage OpenAI-compatible channel keys"],
  "webhooks.manage": ["Agents", "manage webhooks"],
  "github.read": ["Agents", "see GitHub status"],
  "github.inspect": ["Agents", "check repository access"],
  "github.manage": ["Agents", "connect or replace GitHub"],
  "github.disconnect": ["Agents", "disconnect GitHub"],
}

const list = new Intl.ListFormat("en", { style: "long", type: "conjunction" })
function describe(permissions: readonly WorkspacePermission[]) {
  return list.format(permissions.flatMap(permission => actions[permission].slice(1)))
}

function permissions(role: TeamRole) {
  return describe(workspacePermissions(role))
}

export function RoleChange({ from, to }: { from: DelegatedRole; to: DelegatedRole }) {
  const before = workspacePermissions(from)
  const after = workspacePermissions(to)
  const added = after.filter(key => !before.includes(key))
  const removed = before.filter(key => !after.includes(key))
  return (
    <>
      {added.length > 0 && <p>They’ll also be able to {describe(added)}.</p>}
      {removed.length > 0 && <p>They’ll no longer be able to {describe(removed)}.</p>}
    </>
  )
}

export function InvitationAccess({ role, joining = false }: { role: DelegatedRole; joining?: boolean }) {
  return (
    <p>
      <strong>{roleLabel[role]} access</strong> applies to every agent in this workspace.
      {" "}{joining ? "You" : "They"} can {permissions(role)}.
    </p>
  )
}

export function YourAccess({ agent }: { agent: BrowserAgent }) {
  if (!agent.role) return <p>Workspace role unavailable. Ask a workspace owner or admin to check access.</p>
  const { role } = agent
  const name = workspaceLabel(agent)
  if (role === "member") return (
    <>
      <p>You’re a member of <strong>{name}</strong>. Across its agents, you can {permissions(role)}.</p>
      <p>Ask a workspace owner or administrator about invitations, agent settings or saved approvals.</p>
    </>
  )
  if (role === "legacy") return (
    <>
      <p>You have shared access to <strong>{agent.name}</strong> only. You can {permissions(role)}. Saved provider keys stay hidden.</p>
      <p>Ask a workspace owner or administrator about people, Slack access or saved approvals.</p>
    </>
  )
  const allowed = workspacePermissions(role)
  return (
    <details className="team-access">
      <summary><strong>{name}</strong> <Status>{roleLabel[role]}</Status> Your permissions</summary>
      <DescriptionList>
        {groups.map(group => {
          const rights = allowed.filter(permission => actions[permission][0] === group)
          if (!rights.length) return null
          return (
            <DescriptionItem key={group}>
              <DescriptionTerm>{group}</DescriptionTerm>
              <DescriptionDetails>You can {describe(rights)}.</DescriptionDetails>
            </DescriptionItem>
          )
        })}
      </DescriptionList>
      <p className="team-note">Saved provider keys stay hidden. Agent policies and connection requirements still apply.</p>
    </details>
  )
}
