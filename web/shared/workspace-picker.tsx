import { Field, FieldLabel, NativeSelect } from "@aboiteau/ui"
import type { BrowserAgent } from "./agent-scope"

export function choiceID(agent: BrowserAgent) {
  return agent.tenantID + "/" + agent.agentID
}

export function workspaceLabel(agent: BrowserAgent) {
  return agent.workspaceName || agent.tenantID
}

export const roleLabel = {
  owner: "Owner", admin: "Administrator", member: "Member", legacy: "Shared agent access",
}

export function WorkspaceIdentity({ agent }: { agent: BrowserAgent }) {
  if (!agent.role) return null
  return (
    <div className="workspace-identity">
      <span>Workspace</span>
      <b>{workspaceLabel(agent)}</b>
      <small>{roleLabel[agent.role]}</small>
    </div>
  )
}

export function workspaceOptions(agents: BrowserAgent[], selection: string) {
  const choices = [...new Map(agents.map(agent => [agent.tenantID, agent])).values()]
  const grouped = choices.length > 1 && agents.every(agent => agent.role)
  const workspaceID = agents.find(agent => choiceID(agent) === selection)?.tenantID ?? ""
  return { workspaceID, grouped, choices, agents: grouped ? agents.filter(agent => agent.tenantID === workspaceID) : agents }
}

function displayChoice(item: BrowserAgent, choices: BrowserAgent[]) {
  const name = workspaceLabel(item)
  return choices.some(choice => item !== choice && workspaceLabel(choice) === name) ? name + " · " + item.tenantID : name
}

export function WorkspacePicker({ choices, workspaceID, id, locked, change }: {
  choices: BrowserAgent[]; workspaceID: string; id: string; locked: boolean; change(value: string): void
}) {
  return (
    <Field className="workspace-picker">
      <FieldLabel htmlFor={id}>Choose workspace</FieldLabel>
      <NativeSelect id={id} value={workspaceID} disabled={locked}
        onChange={event => {
          const first = choices.find(agent => agent.tenantID === event.target.value)
          if (first) change(choiceID(first))
        }}>
        {!workspaceID && <option value="" disabled>Select a workspace</option>}
        {choices.map(item => <option key={item.tenantID} value={item.tenantID}>{displayChoice(item, choices)}</option>)}
      </NativeSelect>
    </Field>
  )
}
