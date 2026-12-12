import type { ReactNode } from "react"
import {
  Alert, AlertDescription, AlertTitle, Button, Field, FieldDescription, FieldError,
  FieldLabel, Input, Status,
} from "@aboiteau/ui"
import { useSession } from "../shared/session"
import { SiteHeader } from "../shared/site-header"
import { AuthForm } from "../shared/token-form"
import { useSettingsIdentity } from "./agent-api"
import type { SettingsState } from "./use-settings"

function Welcome({ children }: { children: ReactNode }) {
  return (
    <main id="main" className="welcome-layout">
      <div className="welcome-intro">
        <p className="eyebrow">Aboiteau settings</p>
        <h1>Manage your agent</h1>
        <p className="lead">Sign in to Aboiteau to manage this workspace. You can bring your own API key without an OpenCode account.</p>
        <ol className="welcome-steps">
          <li data-accent="ultramarine"><span className="section-number">01</span>
            <div><strong>Connect a provider</strong><p>Add an API key or sign in to OpenCode.</p></div>
          </li>
          <li data-accent="vermilion"><span className="section-number">02</span>
            <div><strong>Choose your model</strong><p>Pick from the models OpenCode lists for your agent.</p></div>
          </li>
          <li data-accent="yellow"><span className="section-number">03</span>
            <div><strong>Open Work</strong><p>Start with a GitHub repository or an empty workspace.</p></div>
          </li>
        </ol>
      </div>
      <div className="welcome-panel">{children}</div>
    </main>
  )
}

function AccountGate() {
  const session = useSession()
  if (session.status === "loading") return <Status role="status" tone="busy">Checking your account…</Status>
  if (session.status === "error") return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>Couldn’t check your account</AlertTitle>
      <AlertDescription>{session.message}</AlertDescription>
      <Button variant="outline" onPress={() => void session.refresh(true)}>Try again</Button>
    </Alert>
  )
  return <AuthForm />
}

/** A change of session or agent unmounts the entire form, including all secrets. */
export function AgentPage({ children: Content }: { children: (props: { email: string }) => ReactNode }) {
  const session = useSession()
  useSettingsIdentity(session.status === "signed-in" ? session.session.session.id : undefined)
  return (
    <>
      <SiteHeader page="settings" />
      {session.status === "signed-in"
        ? <Content key={JSON.stringify([session.session.session.id, session.session.binding])} email={session.session.user.email} />
        : <Welcome><AccountGate /></Welcome>}
    </>
  )
}

export function LoadPreferences({ state }: { state: SettingsState }) {
  if (!state.error) return <Status role="status" tone="busy">Loading agent settings…</Status>
  return (
    <section className="settings-section">
      <Alert role="alert" variant="destructive">
        <AlertTitle>Agent settings unavailable</AlertTitle>
        <AlertDescription>{state.error.message}</AlertDescription>
      </Alert>
      <div className="setup-actions">
        <Button variant="outline" onPress={() => void state.load()}>Try again</Button>
        <a href="/workspace/">Return to Work</a>
      </div>
    </section>
  )
}

export function RepositoryChoice({ state }: { state: SettingsState }) {
  const { draft, update, error } = state
  const withRepo = draft.repositoryMode === "default"
  return (
    <fieldset className="repo-choice">
      <legend>Starting workspace</legend>
      <div className="repo-options">
        <label htmlFor="repo-choose">
          <input id="repo-choose" type="radio" name="repo-mode" checked={!withRepo} onChange={() => update("repositoryMode", "choose")} />
          <span className="font-bold">Choose each time<small className="font-normal">Repository optional</small></span>
        </label>
        <label htmlFor="repo-default">
          <input id="repo-default" type="radio" name="repo-mode" checked={withRepo} onChange={() => update("repositoryMode", "default")} />
          <span className="font-bold">Use GitHub<small className="font-normal">Set a default repository</small></span>
        </label>
      </div>
      {withRepo && (
        <>
          <div className="repo-fields">
            <Field>
              <FieldLabel htmlFor="workspaceRepo">GitHub repository URL</FieldLabel>
              <Input id="workspaceRepo" type="url" placeholder="https://github.com/owner/repo" required maxLength={256}
                autoComplete="off" spellCheck={false} autoCapitalize="none" value={draft.workspaceRepo}
                onChange={event => update("workspaceRepo", event.target.value)}
                aria-invalid={error?.field === "workspaceRepo"}
                aria-describedby={error?.field === "workspaceRepo" ? "repository-hint save-issue" : "repository-hint"} />
            </Field>
            <Field>
              <FieldLabel htmlFor="workspaceBranch">Base branch</FieldLabel>
              <Input id="workspaceBranch" required maxLength={200} autoComplete="off" spellCheck={false}
                autoCapitalize="none" value={draft.workspaceBranch} onChange={event => update("workspaceBranch", event.target.value)}
                aria-invalid={error?.field === "workspaceBranch"}
                aria-describedby={error?.field === "workspaceBranch" ? "repository-hint save-issue" : "repository-hint"} />
            </Field>
          </div>
          <FieldDescription id="repository-hint">
            New workspaces use this checkout unless you select another in Work. Private repositories need access from your operator.
          </FieldDescription>
        </>
      )}
    </fieldset>
  )
}

export function SaveIssue({ state }: { state: SettingsState }) {
  if (state.error?.scope !== "save") return null
  return <FieldError id="save-issue" role="alert">{state.error.message}</FieldError>
}

export function ReloadChanges({ state }: { state: SettingsState }) {
  return <Button variant="outline" type="button" isDisabled={state.pending} onPress={() => void state.load()}>Discard edits and reload</Button>
}
