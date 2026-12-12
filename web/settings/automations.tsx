import { WebhookEditor } from "./webhook-editor"
import { hookOwner } from "./webhook-data"
import { useState } from "react"
import { Button, Field, FieldLabel, Input, NativeSelect } from "@aboiteau/ui"
import { sameBinding, scopeKey } from "../shared/agent-scope"
import { useSession, type BrowserAgent } from "../shared/session"
import { describeTiming } from "../workspace/schedule-pattern"
import { dateTime } from "../workspace/work-data"
import { executionLabel, ScheduleSummary } from "../workspace/automation-settings"
import { sourceLink, type Schedule } from "./automation-data"
import { ScheduleEditor, focusHeading } from "./schedule-editor"
import { useAutomations, type Automations } from "./use-automations"

type Props = { disabled: boolean; onDirtyChange(value: boolean): void }
type Controls = { actions: Automations & { owner: boolean }; disabled: boolean }
type Row = Controls & { item: Schedule }

function SourceChooser({ actions, keys, disabled }: Controls & { keys: string[] }) {
  const [key, setKey] = useState("")
  const [choice, setChoice] = useState(keys[0] ?? "")
  const conversation = choice || key.trim()
  return (
    <form className="agent-automation-edit" onSubmit={event => { event.preventDefault(); if (conversation) void actions.lookup(conversation) }}>
      <h4 tabIndex={-1} ref={focusHeading}>Choose a conversation</h4>
      {keys.length > 0 && (
        <Field>
          <FieldLabel htmlFor="schedule-source">Work conversation</FieldLabel>
          <NativeSelect id="schedule-source" value={choice} disabled={disabled} onChange={event => setChoice(event.target.value)}>
            {keys.map(value => <option value={value} key={value}>{value}</option>)}
            <option value="">Enter an exact conversation key</option>
          </NativeSelect>
        </Field>
      )}
      {!choice && (
        <Field>
          <FieldLabel htmlFor="schedule-key">Exact conversation key</FieldLabel>
          <Input id="schedule-key" value={key} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={disabled}
            onChange={event => setKey(event.target.value)} />
        </Field>
      )}
      <p className="agent-automation-meta">Each persistent conversation can have one automation. Checking won’t start a run.</p>
      <div className="agent-automation-actions">
        <Button type="submit" isDisabled={disabled || !conversation} pending={actions.action === "lookup"} pendingLabel="Checking…">
          Check conversation
        </Button>
        <Button type="button" variant="ghost" isDisabled={disabled} onPress={() => actions.open()}>Cancel lookup</Button>
      </div>
    </form>
  )
}

function ConfirmRemove({ actions, item, disabled }: Row) {
  return (
    <div className="agent-automation-edit">
      <h4 tabIndex={-1} ref={focusHeading}>Remove this automation?</h4>
      <p>This permanently removes the schedule, webhook and recorded run list. The conversation and Work turns will stay.</p>
      <div className="agent-automation-actions">
        <Button variant="outline" isDisabled={disabled} onPress={() => actions.open()}>Keep automation</Button>
        <Button variant="destructive" isDisabled={disabled} pending={actions.action === "remove"} pendingLabel="Removing…"
          onPress={() => void actions.remove(item)}>Confirm removal</Button>
      </div>
    </div>
  )
}

function ScheduleActions({ actions, item, disabled }: Row) {
  const { rule } = item.status
  if (!rule) return null
  const panel = actions.panel
  if (panel && panel.kind !== "lookup" && panel.item.conversation === item.conversation) {
    if (panel.kind === "webhook") return <WebhookEditor item={panel.item} initial={panel.hook}
      scope={panel.scope} disabled={disabled} close={() => actions.open()} />
    return panel.kind === "edit"
      ? <ScheduleEditor item={panel.item} actions={actions} disabled={disabled} />
      : <ConfirmRemove item={item} actions={actions} disabled={disabled} />
  }
  return <ScheduleButtons item={item} actions={actions} disabled={disabled || !!panel} enabled={rule.enabled} />
}

function ScheduleButtons({ item, actions, disabled: locked, enabled }: Row & { enabled: boolean }) {
  const readOnly = locked || !item.status.scope
  return (
    <div className="agent-automation-actions">
      <Button variant="outline" size="sm" isDisabled={readOnly} onPress={() => void actions.edit(item)}>Edit schedule</Button>
      {actions.owner && <Button variant="outline" size="sm" isDisabled={readOnly}
        onPress={() => void actions.webhook(item)}>Webhook</Button>}
      <Button variant="outline" size="sm" isDisabled={readOnly} onPress={() => void actions.toggle(item)}>
        {enabled ? "Pause" : "Resume"}
      </Button>
      <Button variant="outline" size="sm" isDisabled={readOnly} onPress={() => void actions.run(item)}>Run now</Button>
      <Button variant="ghost" size="sm" isDisabled={locked} onPress={() => actions.open({ kind: "remove", item })}>Remove</Button>
    </div>
  )
}

function ScheduleRow(props: Row) {
  const { rule, runs, scope, nextRun, slackDelivery } = props.item.status
  if (!rule) return null
  const latest = runs[0]
  return (
    <li className="agent-automation-row">
      <strong>{rule.task}</strong>
      <ScheduleSummary rule={rule} nextRun={nextRun} />
      <p>{describeTiming(rule)} · {rule.timeZone}{slackDelivery && " · Results sent to Slack"}</p>
      <p className="agent-automation-meta">
        {latest ? <>Last run · {dateTime(latest.at)} · {executionLabel(latest) ?? latest.status}</> : "No runs recorded yet."}
      </p>
      <p><a href={sourceLink(props.item)}>Open in Work</a> · <code>{props.item.conversation}</code></p>
      {!scope && <p>Open Work to check the workspace before changing this schedule.</p>}
      <ScheduleActions {...props} />
    </li>
  )
}

function SourcePanel({ actions, disabled }: Controls) {
  const panel = actions.panel
  if (panel?.kind === "lookup") return <SourceChooser keys={panel.keys} actions={actions} disabled={disabled} />
  if (panel?.kind === "edit" && !panel.item.status.rule) return <ScheduleEditor item={panel.item} actions={actions} disabled={disabled} />
  return null
}

function ScheduleList({ actions, disabled }: Controls) {
  const { index } = actions
  if (!index) return null
  return (
    <>
      {index.partial && <p role="status">Some conversations couldn’t be checked. Refresh automations to retry.</p>}
      {!index.items.length && !index.partial && <p>No automations found for this agent.</p>}
      <p className="agent-automation-meta">
        {index.legacy && "Schedules created before indexing began may be missing. Find one with its exact conversation key. "}Pausing stops scheduled and webhook runs. Run now uses the saved task, even when paused.
      </p>
      <SourcePanel actions={actions} disabled={disabled} />
      <ul className="agent-automation-list">
        {index.items.map(item => <ScheduleRow key={item.conversation} item={item} actions={actions} disabled={disabled} />)}
      </ul>
    </>
  )
}

function ManagementActions({ actions, disabled }: Controls) {
  const { index, error, action, panel } = actions
  const locked = disabled || !!panel
  return (
    <div className="agent-automation-actions">
      <Button size="sm" variant="outline" isDisabled={locked} onPress={() => void actions.refresh()}
        pending={action === "list"} pendingLabel="Loading…">
        {index || error ? "Refresh automations" : "Manage automations"}
      </Button>
      {index && <Button size="sm" isDisabled={locked} onPress={() => void actions.chooseSource()}
        pending={action === "sources"} pendingLabel="Loading…">Create or find automation</Button>}
    </div>
  )
}

function AutomationPanel({ agent, scope, disabled, onDirtyChange }: Props & { agent: BrowserAgent; scope: string }) {
  const actions = { ...useAutomations(agent, scope, onDirtyChange), owner: hookOwner(scope) }
  const { action, index, error, notice } = actions
  const blocked = disabled || !!action
  if (actions.panel?.kind === "webhook" && !actions.owner) return <p role="alert">Access changed. Reload to review your current permissions.</p>
  return (
    <div className="agent-automations">
      <div className="agent-name-heading">
        <h3>Automations</h3>
        <ManagementActions actions={actions} disabled={blocked} />
      </div>
      {!index && <p className="agent-automation-meta">Create tasks for Work conversations. Run them manually, on a schedule or with a signed webhook managed by the workspace owner.</p>}
      {index && !agent.personal && <p>Automation changes affect everyone who uses this agent.</p>}
      {error && <p role="alert">{error}</p>}
      <p role="status" aria-atomic="true" className="agent-automation-notice">{action ? "Working…" : notice}</p>
      <ScheduleList actions={actions} disabled={blocked} />
    </div>
  )
}

export function AgentAutomations(props: Props) {
  const state = useSession()
  if (state.status !== "signed-in") return null
  const agent = state.session.agents?.find(item => sameBinding(state.session, item))
  if (!agent || !state.session.agentScope) return <p>Choose an available agent to manage its name and automations.</p>
  return <AutomationPanel agent={agent} scope={scopeKey(state.session)} {...props} />
}
