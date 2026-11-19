import { useState } from "react"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Checkbox,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Status,
  Textarea,
} from "@aboiteau/ui"
import { Section } from "../shared/section"
import { SiteHeader } from "../shared/site-header"
import { useAgents } from "./use-agents"
import type { Agent, AgentDraft, AgentState } from "./machine"

type DraftUpdater = <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) => void
type IdentityActions = {
  state: AgentState
  pending: boolean
  update: DraftUpdater
  create: () => Promise<void>
  save: () => Promise<void>
  remove: (id: string) => Promise<void>
}

export function AgentsApp() {
  const actions = useAgents()
  const { state } = actions
  const pending = state.status === "loading" || state.status === "saving"
  return (
    <>
      <SiteHeader page="agents" />
      <div className="app-layout agents-layout">
        <nav className="section-nav" aria-label="Agent sections">
          <p className="nav-label">Manage</p>
          <a href="#connection"><span className="section-nav-number">01</span>Connection</a>
          <a href="#agent-list"><span className="section-nav-number">02</span>Agents</a>
          <a href="#identity"><span className="section-nav-number">03</span>Identity</a>
        </nav>
        <main className="settings-main" id="main">
          <div className="page-heading">
            <p className="eyebrow">Identity / Your deployment</p>
            <h1>Agents</h1>
            <p className="lead">Create and manage the identities available to your workspace.</p>
          </div>
          <ConnectionSection state={state} pending={pending} setToken={actions.setToken} load={actions.load} />
          {state.error && state.error.scope !== "load" && (
            <OperationError error={state.error.message} offline={state.error.offline} />
          )}
          <AgentListSection
            state={state}
            pending={pending}
            select={(id) => actions.dispatch({ type: "select", id })}
            create={() => actions.dispatch({ type: "create-draft" })}
          />
          <IdentitySection
            state={state}
            pending={pending}
            update={actions.update}
            create={actions.create}
            save={actions.save}
            remove={actions.remove}
          />
          <div className="agents-status" role="status" aria-live="polite" aria-atomic="true">
            <Status tone={statusTone(state)}>{statusLabel(state)}</Status>
            <span>
              {state.status === "saved"
                ? "Agent identity saved."
                : state.activeToken
                  ? "Identity changes apply to new work."
                  : "Connect with your API token to get started."}
            </span>
          </div>
        </main>
      </div>
    </>
  )
}

function ConnectionSection({
  state,
  pending,
  setToken,
  load,
}: {
  state: AgentState
  pending: boolean
  setToken: (token: string) => void
  load: () => Promise<void>
}) {
  return (
    <Section
      id="connection"
      number="01"
      accent="ultramarine"
      title="Connection"
      description="Load the agents configured for this deployment."
    >
      <form className="connect-row" aria-busy={pending} onSubmit={(event) => {
        event.preventDefault()
        void load()
      }}>
        <Field>
          <FieldLabel htmlFor="agents-token">API token</FieldLabel>
          <Input
            id="agents-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={state.token}
            onChange={(event) => setToken(event.target.value)}
            disabled={pending}
            aria-describedby="agents-token-hint"
          />
        </Field>
        <Button type="submit" variant="outline" pending={state.status === "loading"}
          pendingLabel="Loading…" isDisabled={pending || !state.token.trim()}>
          Load agents
        </Button>
      </form>
      <FieldDescription id="agents-token-hint" className="connection-note">
        The token is remembered in this browser after a successful load. Use a trusted device.
      </FieldDescription>
      {!state.storageAvailable && (
        <p className="connection-note" role="status">
          Browser storage is unavailable. You’ll need to enter your token again next time.
        </p>
      )}
      {state.error?.scope === "load" && (
        <OperationError error={state.error.message} offline={state.error.offline} />
      )}
    </Section>
  )
}

function AgentListSection({
  state,
  pending,
  select,
  create,
}: {
  state: AgentState
  pending: boolean
  select: (id: string) => void
  create: () => void
}) {
  return (
    <Section
      id="agent-list"
      number="02"
      accent="vermilion"
      title="Agents"
      description="Select an identity to edit, or create a new one."
    >
      {state.status === "loading" && <p className="agents-empty" role="status">Loading agents…</p>}
      {state.status === "empty" && (
        <p className="agents-empty">Load agents to see the identities in this deployment.</p>
      )}
      {state.status === "load-error" && (
        <p className="agents-empty">The list is unavailable. Check the connection and try again.</p>
      )}
      {state.activeToken && !state.agents.length && state.status === "ready" && (
        <div className="agents-empty">
          <h3>No agents yet</h3>
          <p>Create the first identity. It will be marked as the default agent.</p>
        </div>
      )}
      {!!state.agents.length && (
        <ul className="agent-list">
          {state.agents.map((agent) => (
            <AgentListItem
              key={agent.id}
              agent={agent}
              selected={state.selectedId === agent.id}
              disabled={pending}
              select={select}
            />
          ))}
        </ul>
      )}
      {state.activeToken && state.agents.length > 0 && (
        <Button variant="outline" onPress={create} isDisabled={pending}>
          Create agent
        </Button>
      )}
    </Section>
  )
}

function AgentListItem({
  agent,
  selected,
  disabled,
  select,
}: {
  agent: Agent
  selected: boolean
  disabled: boolean
  select: (id: string) => void
}) {
  return (
    <li>
      <Button
        className="agent-list-button"
        variant="outline"
        aria-pressed={selected}
        isDisabled={disabled}
        onPress={() => select(agent.id)}
      >
        <span className="agent-list-copy">
          <strong>{agent.name}</strong>
          <code>{agent.id}</code>
        </span>
        <span className="agent-statuses">
          <Status tone={agent.default ? "success" : "neutral"}>
            {agent.default ? "Default" : "Not default"}
          </Status>
          <Status tone={agent.enabled ? "success" : "warning"}>
            {agent.enabled ? "Enabled" : "Disabled"}
          </Status>
        </span>
      </Button>
    </li>
  )
}

function IdentitySection({
  state,
  ...actions
}: IdentityActions) {
  const selected = state.agents.find((agent) => agent.id === state.selectedId) ?? null
  return (
    <Section
      id="identity"
      number="03"
      accent="yellow"
      title={state.mode === "create" ? "New identity" : "Identity"}
      description={state.mode === "create"
        ? "Choose a stable id and the name people will see."
        : "Update the selected agent’s name, description and availability."}
    >
      {!state.activeToken && (
        <p className="agents-empty">Connect to a deployment before editing agent identities.</p>
      )}
      {state.activeToken && !state.mode && (
        <p className="agents-empty">Select an agent from the list to edit its identity.</p>
      )}
      {state.activeToken && state.mode && (
        <AgentEditor
          state={state}
          selected={selected}
          {...actions}
        />
      )}
    </Section>
  )
}

function AgentEditor({ state, selected, pending, update, create, save, remove }: IdentityActions & {
  selected: Agent | null
}) {
  const creating = state.mode === "create"
  return (
    <form
      className="agent-editor"
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault()
        void (creating ? create() : save())
      }}
    >
      <AgentFields draft={state.draft} pending={pending} creating={creating} update={update} />
      <div className="agent-form-actions">
        <Button type="submit" pending={state.status === "saving"} pendingLabel="Saving…"
          isDisabled={pending || !state.activeToken}>
          {creating ? "Create agent" : "Save identity"}
        </Button>
        {!creating && selected && (
          <DeleteConfirmation agent={selected} pending={pending} remove={remove} />
        )}
      </div>
    </form>
  )
}

function AgentFields({
  draft,
  pending,
  creating,
  update,
}: {
  draft: AgentDraft
  pending: boolean
  creating: boolean
  update: DraftUpdater
}) {
  return (
    <div className="fields-grid">
      {creating
        ? <CreateIDField draft={draft} pending={pending} update={update} />
        : <ReadOnlyIDField id={draft.id} />}
      <AgentTextField field="name" label="Name" value={draft.name} hint="1–80 characters."
        maxLength={80} required pending={pending} update={update} />
      <AgentTextField field="description" label="Description" value={draft.description}
        hint="Optional; up to 280 characters." maxLength={280} multiline pending={pending}
        update={update} />
      {!creating && (
        <CheckboxField id="agent-enabled" checked={draft.enabled} pending={pending}
          onChange={(value) => update("enabled", value)}>Enabled</CheckboxField>
      )}
      <CheckboxField id="agent-default" checked={draft.default} pending={pending}
        onChange={(value) => update("default", value)}>
        Make this the default agent
      </CheckboxField>
    </div>
  )
}

function CreateIDField({
  draft,
  pending,
  update,
}: {
  draft: AgentDraft
  pending: boolean
  update: DraftUpdater
}) {
  return (
    <Field>
      <FieldLabel htmlFor="agent-id">Agent id</FieldLabel>
      <Input id="agent-id" required maxLength={64} pattern="[a-z0-9][a-z0-9_-]{0,63}"
        autoComplete="off" spellCheck={false} value={draft.id}
        onChange={(event) => update("id", event.target.value)} disabled={pending}
        aria-describedby="agent-id-hint" />
      <FieldDescription id="agent-id-hint">Lowercase letters, numbers, “_” and “-”.</FieldDescription>
    </Field>
  )
}

function ReadOnlyIDField({ id }: { id: string }) {
  return (
    <Field className="field-wide">
      <FieldLabel htmlFor="agent-id-readonly">Agent id</FieldLabel>
      <Input id="agent-id-readonly" value={id} readOnly />
    </Field>
  )
}

function AgentTextField({
  field,
  label,
  value,
  hint,
  maxLength,
  multiline = false,
  required = false,
  pending,
  update,
}: {
  field: "name" | "description"
  label: string
  value: string
  hint: string
  maxLength: number
  multiline?: boolean
  required?: boolean
  pending: boolean
  update: DraftUpdater
}) {
  const id = "agent-" + field
  const handleChange = (next: string) => update(field, next)
  return (
    <Field className={multiline ? "field-wide" : undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {multiline ? (
        <Textarea id={id} maxLength={maxLength} value={value} disabled={pending}
          onChange={(event) => handleChange(event.target.value)} aria-describedby={id + "-hint"} />
      ) : (
        <Input id={id} required={required} minLength={required ? 1 : undefined}
          maxLength={maxLength} value={value} disabled={pending} autoComplete="off"
          onChange={(event) => handleChange(event.target.value)} aria-describedby={id + "-hint"} />
      )}
      <FieldDescription id={id + "-hint"}>{hint}</FieldDescription>
    </Field>
  )
}

function CheckboxField({
  id,
  checked,
  pending,
  onChange,
  children,
}: {
  id: string
  checked: boolean
  pending: boolean
  onChange: (value: boolean) => void
  children: string
}) {
  return (
    <div className="agent-check-field">
      <Checkbox id={id} isSelected={checked} isDisabled={pending} onChange={onChange}>
        {children}
      </Checkbox>
    </div>
  )
}

function DeleteConfirmation({
  agent,
  pending,
  remove,
}: {
  agent: Agent
  pending: boolean
  remove: (id: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const canDelete = !agent.default
  return (
    <>
      <Button type="button" variant="destructive-outline" isDisabled={pending || !canDelete}
        onPress={() => setOpen(true)}>
        Delete {agent.name}
      </Button>
      {agent.default && <p className="connection-note">Choose another default agent before deleting this one.</p>}
      <AlertDialogContent isOpen={open} onOpenChange={setOpen} isDismissable={!pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {agent.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent will be removed. Its settings, conversations and checkpoints are retained.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel isDisabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" isDisabled={pending}
            onPress={() => void remove(agent.id)}>
            Delete {agent.name}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </>
  )
}

function OperationError({ error, offline }: { error: string; offline: boolean }) {
  return (
    <Alert variant="destructive" className="agents-error">
      <AlertTitle>{offline ? "Connection unavailable" : "Agent request failed"}</AlertTitle>
      <AlertDescription>
        {error}
      </AlertDescription>
    </Alert>
  )
}

function statusLabel(state: AgentState): string {
  if (state.status === "loading") return "Loading agents…"
  if (state.status === "saving") return "Saving…"
  if (state.status === "saved") return "Saved"
  if (state.status === "load-error") return "Couldn’t load agents"
  if (state.status === "save-error") return "Save failed"
  if (state.status === "ready") return "Ready"
  return "Not connected"
}

function statusTone(state: AgentState): "neutral" | "success" | "warning" | "error" | "busy" {
  if (state.status === "loading" || state.status === "saving") return "busy"
  if (state.status === "saved" || state.status === "ready") return "success"
  if (state.status === "load-error" || state.status === "save-error") return "error"
  return "neutral"
}
