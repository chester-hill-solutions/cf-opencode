import type { ReactNode } from "react"
import { Button, Checkbox, Field, FieldDescription, FieldLabel, Input, Status } from "@aboiteau/ui"
import { activeAgent } from "../shared/agent-scope"
import { hasWorkspacePermission } from "../../src/workspace-permissions"
import { YourAccess } from "./team-access"
import { WorkspaceTeamPanel } from "./workspace-team"
import { GithubPanel, type GithubEdit } from "./github-panel"
import { OpenAIChannel } from "./openai-channel"
import { SlackAccess } from "./slack-access"
import { AgentName } from "./agent-name"
import { AgentAutomations } from "./automations"
import { Policy } from "./policy"
import { useSession, usePendingWorkRequests } from "../shared/session"
import { AgentSwitcher } from "../shared/agent-switcher"
import { useState } from "react"
import { accountInitials } from "../shared/site-header"
import {
  AgentPage, LoadPreferences, ReloadChanges, RepositoryChoice, SaveIssue,
} from "./preferences"
import { SetupAction } from "../onboarding/app"
import { useOnboarding } from "../onboarding/use-onboarding"
import { ModelChoice, selectedModel, useModels } from "./model-choice"
import { Providers } from "./providers"
import { useProviders } from "./use-providers"
import { useSettings, type SettingsState } from "./use-settings"

const sections = [
  { id: "connection", number: "01", accent: "ultramarine", title: "Aboiteau account" },
  { id: "people", number: "02", accent: "yellow", title: "Workspace people" },
  { id: "agent", number: "03", accent: "pink", title: "Name & automations" },
  { id: "providers", number: "04", accent: "vermilion", title: "Providers & API keys" },
  { id: "model-runtime", number: "05", accent: "yellow", title: "Model & progress" },
  { id: "repository", number: "06", accent: "pink", title: "Repository defaults" },
  { id: "permissions", number: "07", accent: "ultramarine", title: "Limits & rules" },
  { id: "channels", number: "08", accent: "vermilion", title: "Channels" },
  { id: "github", number: "09", accent: "ultramarine", title: "GitHub connection" },
] as const

function SectionLinks() {
  return sections.map(({ id, number, accent, title }) => (
    <a href={"#" + id} key={id} data-accent={accent}>
      <span className="section-nav-number" aria-hidden="true">{number}</span>
      {title}
    </a>
  ))
}

// The linked section may appear only after the preferences request completes.
function revealLinkedSection(node: HTMLElement | null) {
  if (node && window.location.hash === "#" + node.id) node.scrollIntoView({ behavior: "instant" })
}

function Section({ section, description, children }: {
  section: (typeof sections)[number]
  description?: string
  children: ReactNode
}) {
  const { id, number, accent, title } = section
  return (
    <section className="settings-section" id={id} data-accent={accent} aria-labelledby={id + "-heading"}
      tabIndex={-1} ref={revealLinkedSection}>
      <div className="section-heading">
        <span className="section-number" aria-hidden="true">{number}</span>
        <div>
          <h2 id={id + "-heading"}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
      </div>
      {children}
    </section>
  )
}

function Account({ email }: { email: string }) {
  const session = useSession()
  const binding = session.status === "signed-in" ? session.session.binding : null
  const switcher = session.status === "signed-in" && !!session.session.agents?.length
  const agent = binding && typeof binding === "object" && "agentID" in binding && typeof binding.agentID === "string"
    ? binding.agentID : null
  return (
    <div className="account-summary">
      <span className="account-avatar" aria-hidden="true">{accountInitials(email)}</span>
      <div>
        <strong>{email}</strong>
        {!switcher && <p>{agent ? "Agent · " + agent : "Your default agent"}</p>}
      </div>
      <Status tone="success">Signed in</Status>
    </div>
  )
}

function Progress({ state }: { state: SettingsState }) {
  return (
    <div className="runtime-grid">
      <Field>
        <FieldLabel htmlFor="pollSeconds">Poll interval</FieldLabel>
        <Input id="pollSeconds" type="number" inputMode="numeric" min={2} max={60} step={1} required
          value={state.draft.pollSeconds} onChange={event => state.update("pollSeconds", event.target.value)}
          aria-describedby="poll-hint" />
        <FieldDescription id="poll-hint">2–60 seconds</FieldDescription>
      </Field>
      <div className="streaming-field">
        <Checkbox id="streaming" isSelected={state.draft.streaming} isDisabled={state.pending}
          onChange={value => state.update("streaming", value)} aria-describedby="streaming-hint">
          Stream progress
        </Checkbox>
        <p id="streaming-hint" className="streaming-description">
          The agent checks for updates at the poll interval when streaming is off or unavailable.
        </p>
      </div>
    </div>
  )
}

function SaveFooter({ state, setup, editing, reviewModel }: { state: SettingsState; setup: boolean; editing: boolean; reviewModel: boolean }) {
  const { label, tone } = state.presentation
  return (
    <footer className="save-footer" data-editing={editing}>
      <div className="save-footer-inner">
        <div className="save-feedback" role="status" aria-atomic="true">
          <Status id="status" tone={tone}>{label}</Status>
          {!state.error && <span className="save-hint">{editing ? "Finish or cancel the open edit first." : "Defaults apply to future requests."}</span>}
        </div>
        <div className="save-actions">
          {state.error?.conflict ? <ReloadChanges state={state} /> : (
            <>
              {state.dirty && (
                <Button type="button" variant="ghost" onPress={state.discard} isDisabled={state.pending}>
                  Discard changes
                </Button>
              )}
              {setup ? <SetupAction state={state} editing={editing} reviewModel={reviewModel} /> : <Button id="save" type="submit" form="settings" pending={state.status === "saving"}
                pendingLabel="Saving…" isDisabled={editing || state.pending || !state.dirty}>
                Save settings
              </Button>}
            </>
          )}
        </div>
      </div>
      {state.error && <div className="save-error"><SaveIssue state={state} /></div>}
    </footer>
  )
}

function Preferences({ email }: { email: string }) {
  const session = useSession()
  const current = session.status === "signed-in" && activeAgent(session.session)
  if (current && current.role === "member") return (
    <main id="main" className="content-layout">
      <div className="page-heading"><h1>Settings</h1></div>
      <Section section={sections[0]}>
        <Account email={email} />
        <AgentSwitcher />
      </Section>
      <Section section={sections[1]}>
        <YourAccess agent={current} />
        <a href="/workspace/">Open Work</a>
      </Section>
    </main>
  )
  return <ManagedPreferences email={email} />
}

function isGithubDirty(edit?: GithubEdit) {
  return edit === "token" || edit === "disconnect" || edit === "code" || edit === "code-disconnect"
}

function ManagedPreferences({ email }: { email: string }) {
  const [nameDirty, setNameDirty] = useState(false)
  const [scheduleDirty, setScheduleDirty] = useState(false)
  const [teamDirty, setTeamDirty] = useState(false)
  const [slackDirty, setSlackDirty] = useState(false)
  const [keyDirty, setKeyDirty] = useState(false)
  const [githubEdit, setGithubEdit] = useState<GithubEdit>()
  const githubDirty = isGithubDirty(githubEdit)
  const state = useSettings(nameDirty || scheduleDirty || teamDirty || slackDirty || keyDirty || githubDirty)
  if (!state.loaded || !state.saved) return (
    <main id="main" className="content-layout">
      <div className="page-heading"><h1>Settings</h1></div>
      {state.error && <AgentSwitcher disabled={state.pending} />}
      <LoadPreferences state={state} />
    </main>
  )
  return <Editor state={state} email={email} setNameDirty={setNameDirty} setScheduleDirty={setScheduleDirty}
    setTeamDirty={setTeamDirty} setSlackDirty={setSlackDirty} setKeyDirty={setKeyDirty} githubEdit={githubEdit} setGithubEdit={setGithubEdit} />
}

function editFlags(state: SettingsState, switching: boolean, provider: boolean) {
  return { inactive: state.pending || switching, editing: provider || switching || state.managing, dirty: state.dirty || state.managing }
}

function useChannelKeyAccess() {
  const state = useSession()
  return state.status === "signed-in" && hasWorkspacePermission(activeAgent(state.session)?.role, "provider-keys.manage")
}

function githubGuards(state: SettingsState, provider: boolean, writing: boolean) {
  return {
    repository: state.saved?.workspaceRepo || "",
    leaveBlocked: state.dirty || state.managing || provider,
    switchingBlocked: state.pending || provider || writing,
  }
}

function Editor({ state, email, setNameDirty, setScheduleDirty, setTeamDirty, setSlackDirty, setKeyDirty, githubEdit, setGithubEdit }: {
  state: SettingsState; email: string
  githubEdit?: GithubEdit; setGithubEdit(value?: GithubEdit): void
  setKeyDirty(value: boolean): void
  setTeamDirty(value: boolean): void; setSlackDirty(value: boolean): void
  setNameDirty(value: boolean): void; setScheduleDirty(value: boolean): void
}) {
  const { setup, submit } = useOnboarding(state)
  const canManageKeys = useChannelKeyAccess()
  const models = useModels()
  const providers = useProviders(models.refresh)
  const [switching, setSwitching] = useState(false)
  const writing = usePendingWorkRequests()
  const { inactive, editing, dirty } = editFlags(state, switching, providers.editing)
  const github = githubGuards(state, providers.editing, writing)
  const reviewModel = setup && models.status === "ready" && !selectedModel(models, state.draft.model)
  return (
    <>
      <div className="app-layout agent-settings">
        <nav className="section-nav" aria-label="Settings sections">
          <p className="nav-label">Settings</p>
          <SectionLinks />
          <a className="gallery-link" href="/workspace/">Open Work <span aria-hidden="true">→</span></a>
        </nav>
        <main id="main" className="settings-main">
          <div className="page-heading">
            <h1>Settings</h1>
            <p className="lead">{setup
              ? "Connect a provider, choose a model and open your first conversation. You can change these settings anytime."
              : "Manage connections and set defaults for your agent."}</p>
            <details className="settings-jumps">
              <summary>Jump to a section</summary>
              <nav className="heading-spectrum" aria-label="Jump to a settings section"><SectionLinks /></nav>
            </details>
          </div>
          <Section section={sections[0]}>
            <Account email={email} />
            <AgentSwitcher disabled={github.switchingBlocked || githubEdit === "app" || githubEdit === "code"} dirty={dirty} onPendingChange={setSwitching} />
          </Section>
          <Section section={sections[1]} description="Workspace roles apply to all agents. Slack access is separate.">
            <WorkspaceTeamPanel disabled={inactive} onDirtyChange={setTeamDirty} />
          </Section>
          <Section section={sections[2]} description="Save name and schedule changes here, separately from agent defaults.">
            <AgentName disabled={inactive} onDirtyChange={setNameDirty} />
            <AgentAutomations disabled={inactive} onDirtyChange={setScheduleDirty} />
          </Section>
          <Section section={sections[3]} description="Bring your own API key or sign in to OpenCode. You don’t need an OpenCode account to use a provider key.">
            <Providers providers={providers} disabled={inactive} />
          </Section>
          <form id="settings" onSubmit={event => { event.preventDefault(); if (!editing && !reviewModel) submit() }}>
            <fieldset className="settings-fieldset" disabled={inactive} aria-busy={inactive}>
              <legend className="sr-only">Agent settings</legend>
              <Section section={sections[4]}>
                <ModelChoice state={state} catalogue={models} />
                <Progress state={state} />
              </Section>
              <Section section={sections[5]} description="Existing workspaces keep their files and branches.">
                <RepositoryChoice state={state} />
              </Section>
              <Section section={sections[6]} description="Set limits for new requests and decide which commands need approval.">
                {state.saved?.policyBounds ? <Policy state={state} /> : <p>Ask your operator to enable policy editing for this agent.</p>}
              </Section>
            </fieldset>
          </form>
          <Section section={sections[7]} description="Use Work in your browser with no other channels connected.">
            {canManageKeys && <OpenAIChannel disabled={inactive} onDirtyChange={setKeyDirty} />}
            <SlackAccess disabled={inactive} onDirtyChange={setSlackDirty} />
          </Section>
          <Section section={sections[8]}>
            <GithubPanel disabled={inactive} leaveBlocked={github.leaveBlocked}
              edit={githubEdit} onEdit={setGithubEdit} repository={github.repository} />
          </Section>
        </main>
      </div>
      <SaveFooter state={state} setup={setup} editing={editing} reviewModel={reviewModel} />
    </>
  )
}

export function SettingsApp() {
  return <AgentPage>{Preferences}</AgentPage>
}
