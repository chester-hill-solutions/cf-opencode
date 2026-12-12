import type { ReactNode } from "react"
import { Button, Checkbox, Field, FieldDescription, FieldLabel, Input, Status } from "@aboiteau/ui"
import type { AgentPreferences } from "../../src/agent-preferences"
import { useSession } from "../shared/session"
import { accountInitials } from "../shared/site-header"
import {
  AgentPage, LoadPreferences, ModelChoice, ReloadChanges, RepositoryChoice, SaveIssue,
} from "./preferences"
import { useSettings, type SettingsState } from "./use-settings"

const sections = [
  { id: "connection", number: "01", accent: "ultramarine", title: "Account" },
  { id: "repository", number: "02", accent: "vermilion", title: "Workspace" },
  { id: "model-runtime", number: "03", accent: "yellow", title: "Model & progress" },
  { id: "permissions", number: "04", accent: "pink", title: "Limits & rules" },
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
  const agent = binding && typeof binding === "object" && "agentID" in binding && typeof binding.agentID === "string"
    ? binding.agentID : null
  return (
    <div className="account-summary">
      <span className="account-avatar" aria-hidden="true">{accountInitials(email)}</span>
      <div>
        <strong>{email}</strong>
        <p>{agent ? "Agent · " + agent : "Your default agent"}</p>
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

const rules = [
  { kind: "allow", title: "Run without asking" },
  { kind: "ask", title: "Ask for approval" },
  { kind: "deny", title: "Block" },
] as const

function Policy({ saved }: { saved: AgentPreferences }) {
  return (
    <>
      <dl className="inspection-grid">
        <div>
          <dt>Daily budget for new work</dt>
          <dd>{saved.dailyBudgetUSD === 0 ? "No daily cap" : "$" + saved.dailyBudgetUSD + " USD"}</dd>
        </div>
        <div><dt>Maximum concurrent containers</dt><dd>{saved.maxContainers}</dd></div>
      </dl>
      <p className="section-description">
        A budget can block new requests. Work already running can exceed it.
      </p>
      <h3>Shell command rules</h3>
      <div className="policy-rules">
        {rules.map(({ kind, title }) => {
          const patterns = saved.permissions[kind]
          return (
            <details key={kind}>
              <summary>{title} · {patterns.length} {patterns.length === 1 ? "pattern" : "patterns"}</summary>
              {patterns.length ? (
                <ul>{patterns.map((pattern, index) => (
                  <li key={index}><code>{pattern}</code></li>
                ))}</ul>
              ) : <p className="section-description">No explicit patterns in this group.</p>}
            </details>
          )
        })}
      </div>
    </>
  )
}

function SaveFooter({ state }: { state: SettingsState }) {
  const { label, tone } = state.presentation
  return (
    <footer className="save-footer">
      <div className="save-footer-inner">
        <div className="save-feedback" role="status" aria-atomic="true">
          <Status id="status" tone={tone}>{label}</Status>
          {!state.error && <span className="save-hint">Changes apply to future requests.</span>}
        </div>
        <div className="save-actions">
          {state.error?.conflict ? <ReloadChanges state={state} /> : (
            <>
              {state.dirty && (
                <Button type="button" variant="ghost" onPress={state.discard} isDisabled={state.pending}>
                  Discard changes
                </Button>
              )}
              <Button id="save" type="submit" form="settings" pending={state.status === "saving"}
                pendingLabel="Saving…" isDisabled={state.pending || !state.dirty}>
                Save settings
              </Button>
            </>
          )}
        </div>
      </div>
      {state.error && <div className="save-error"><SaveIssue state={state} /></div>}
    </footer>
  )
}

function Preferences({ email }: { email: string }) {
  const state = useSettings()
  if (!state.loaded || !state.saved) return (
    <main id="main" className="content-layout">
      <div className="page-heading"><h1>Settings</h1></div>
      <LoadPreferences state={state} />
    </main>
  )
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
            <p className="lead">Set defaults for your agent and review its limits.</p>
            <nav className="heading-spectrum" aria-label="Jump to a settings section"><SectionLinks /></nav>
          </div>
          <Section section={sections[0]}><Account email={email} /></Section>
          <form id="settings" onSubmit={event => { event.preventDefault(); void state.save() }}>
            <fieldset className="settings-fieldset" disabled={state.pending} aria-busy={state.pending}>
              <legend className="sr-only">Agent settings</legend>
              <Section section={sections[1]} description="Existing workspaces keep their files and branches.">
                <RepositoryChoice state={state} />
              </Section>
              <Section section={sections[2]}>
                <ModelChoice state={state} />
                <Progress state={state} />
              </Section>
            </fieldset>
          </form>
          <Section section={sections[3]} description="Your deployment operator manages these limits and shell rules.">
            <Policy saved={state.saved} />
          </Section>
        </main>
      </div>
      <SaveFooter state={state} />
    </>
  )
}

export function SettingsApp() {
  return <AgentPage page="settings">{Preferences}</AgentPage>
}
