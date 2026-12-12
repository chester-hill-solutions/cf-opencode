import { Button, Field, FieldLabel, NativeSelect, Status } from "@aboiteau/ui"
import { useId, useRef, useState } from "react"
import { WorkspaceIdentity, WorkspacePicker, workspaceOptions } from "./workspace-picker"
import { sameBinding, scopeKey } from "./agent-scope"
import { SessionError, switchAgent, usePendingWorkRequests, useSession, type BrowserAgent as Agent } from "./session"

type SwitchProps = {
  disabled?: boolean
  dirty?: boolean
  confirmDiscard?: string
  onPendingChange?(pending: boolean): void
}

function agentKey({ tenantID, agentID }: Agent) {
  return tenantID + "/" + agentID
}

function scope(agent: Agent) {
  if (agent.role) return agent.personal ? "Personal" : "Shared"
  if (agent.slack) return "Shared with Slack"
  return agent.personal ? "Personal" : "Shared"
}

function failure(error: unknown) {
  if (error instanceof SessionError) {
    switch (error.status) {
      case 401: return "Your session expired. Reload to sign in again."
      case 403:
      case 404: return "You may no longer have access to that agent. Reload to check access."
      case 409: return "Your active agent may have changed. Reload to check before switching."
    }
  }
  return "Couldn’t confirm the switch. Reload to check which agent is active."
}

function reopenPage() {
  // Drop any previous agent's turn links, setup intent and conversation parameters.
  const route = window.location.pathname
  window.location.replace(/^\/(chat|settings)\/?$/.test(route) ? route : "/workspace/")
}

function ManageAgent({ disabled, dirty, confirmDiscard }: SwitchProps) {
  const local = typeof window !== "undefined" && /^\/settings\/?$/.test(window.location.pathname)
  const blocked = !local && (disabled || (dirty && !confirmDiscard))
  const href = local ? "#agent" : "/settings/#agent"
  if (blocked) return <span className="agent-manage-link" aria-disabled="true">Name &amp; automations</span>
  return (
    <a className="agent-manage-link" href={href}
      onClick={event => {
        if (!local && dirty && !window.confirm("Open agent settings and close this conversation? Unsaved edits will be lost.")) {
          event.preventDefault()
        }
      }}>
      Name &amp; automations
    </a>
  )
}

function CurrentAgent({ agent, ...props }: SwitchProps & { agent?: Agent }) {
  if (!agent) return <p role="alert">Your previous agent is no longer available. Choose an agent to continue.</p>
  return (
    <div className="agent-current">
      <WorkspaceIdentity agent={agent} />
      <div><span>Current agent</span><Status tone={agent.personal && !agent.slack ? "neutral" : "warning"}>{scope(agent)}</Status></div>
      <strong>{agent.name}</strong>
      <code>{agentKey(agent)}</code>
      {agent.role === "member" ? <a href="/settings/">Workspace settings</a> : <ManageAgent {...props} />}
    </div>
  )
}

function guardMessage({ disabled, dirty, confirmDiscard }: SwitchProps) {
  if (dirty && !confirmDiscard) return "Save or discard your changes before switching agents."
  if (disabled) return "Finish the current action before switching agents."
  return undefined
}

function confirmed({ dirty, confirmDiscard }: SwitchProps) {
  if (!dirty) return true
  return Boolean(confirmDiscard && window.confirm(confirmDiscard))
}

function switchNote(pending: boolean, guard?: string, target?: Agent) {
  if (pending) return "Switching agents…"
  if (guard || !target) return guard
  const note = target.slack ? ". Settings and provider connections also apply to Slack work." : ""
  return target.name + " · " + scope(target) + " · " + agentKey(target) + note
}

function optionName(agent: Agent, agents: Agent[]) {
  const duplicate = agents.some(other => other !== agent && other.name === agent.name)
  return duplicate ? agent.name + " · " + agentKey(agent) : agent.name
}

function switchLabel(grouped: boolean, current?: Agent, target?: Agent) {
  return grouped && target && target.tenantID !== current?.tenantID ? "Switch workspace" : "Switch agent"
}

function SwitchControl({ current, agents, ...props }: SwitchProps & { current?: Agent; agents: Agent[] }) {
  const id = useId()
  const [selection, setSelection] = useState(current ? agentKey(current) : "")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const lock = useRef(false)
  const target = agents.find(agent => agent !== current && agentKey(agent) === selection)
  const workspace = workspaceOptions(agents, selection)
  const guard = guardMessage(props)
  const blocked = Boolean(guard || pending || error)

  async function changeAgent() {
    if (blocked || lock.current || !target || !confirmed(props)) return
    lock.current = true
    setPending(true)
    props.onPendingChange?.(true)
    try {
      await switchAgent({ tenantID: target.tenantID, agentID: target.agentID })
      reopenPage()
    } catch (cause) {
      setError(failure(cause))
      setPending(false)
      props.onPendingChange?.(false)
    }
  }

  return (
    <div className="agent-picker">
      {workspace.grouped && <WorkspacePicker id={id + "-workspace"} choices={workspace.choices} workspaceID={workspace.workspaceID}
        change={setSelection} locked={blocked} />}
      <div className="agent-controls">
        <Field>
          <FieldLabel htmlFor={id}>Choose agent</FieldLabel>
          <NativeSelect id={id} value={selection} disabled={blocked} aria-describedby={id + "-note"}
            onChange={event => setSelection(event.target.value)}>
            {!current && <option value="" disabled>Select an agent</option>}
            {workspace.agents.map(agent => (
              <option value={agentKey(agent)} key={agentKey(agent)} title={scope(agent) + " · " + agentKey(agent)}>
                {optionName(agent, agents)}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Button type="button" size="sm" variant="outline" isDisabled={blocked || !target}
          onPress={() => void changeAgent()}>
          {pending ? "Switching…" : switchLabel(workspace.grouped, current, target)}
        </Button>
      </div>
      <p id={id + "-note"} role="status">{switchNote(pending, guard, target)}</p>
      {error && (
        <div className="agent-error">
          <p role="alert">{error}</p>
          <Button type="button" size="sm" variant="outline" isDisabled={Boolean(guard)}
            onPress={() => { if (confirmed(props)) reopenPage() }}>Reload agents</Button>
        </div>
      )}
    </div>
  )
}

/** Only a server-verified session can offer a switch. Selection alone never changes scope. */
export function AgentSwitcher(props: SwitchProps) {
  const state = useSession()
  const writing = usePendingWorkRequests()
  if (state.status !== "signed-in") return null
  const { agents, agentScope } = state.session
  if (!agents?.length || !agentScope) return null
  const current = agents.find(agent => sameBinding(state.session, agent))
  const disabled = props.disabled || writing
  return (
    <div role="group" aria-label="Agent access" className="agent-switcher">
      <CurrentAgent agent={current} {...props} disabled={disabled} />
      {(!current || agents.length > 1) && (
        <SwitchControl key={scopeKey(state.session)} current={current} agents={agents} {...props}
          disabled={disabled} />
      )}
      {current?.slack && (
        <p className="agent-shared">This agent’s settings and provider connections also apply to Slack work.</p>
      )}
    </div>
  )
}
