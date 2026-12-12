import type { ReactNode } from "react"
import {
  Alert, AlertDescription, AlertTitle, Button, Field, FieldDescription, FieldError,
  FieldLabel, Input, NativeSelect, Status,
} from "@aboiteau/ui"
import { useSession } from "../shared/session"
import { SiteHeader } from "../shared/site-header"
import { AuthForm } from "../shared/token-form"
import type { SettingsState } from "./use-settings"

type Page = "settings" | "onboarding"

function Introduction({ page }: { page: Page }) {
  const setup = page === "onboarding"
  return (
    <div className="welcome-intro">
      <p className="eyebrow">{setup ? "Getting started" : "Agent settings"}</p>
      <h1>{setup ? "Set up your workspace" : "Manage your agent"}</h1>
      <p className="lead">{setup
        ? "Choose how your agent starts each conversation. You can change these defaults later in Settings."
        : "Sign in to manage workspace defaults, review command rules and check your limits."}</p>
      <ol className="welcome-steps">
        <li data-accent="ultramarine"><span className="section-number">01</span>
          <div><strong>Choose a model</strong><p>Keep your agent’s current model or select another.</p></div>
        </li>
        <li data-accent="vermilion"><span className="section-number">02</span>
          <div><strong>Pick a starting point</strong><p>Use a GitHub repository or start without code.</p></div>
        </li>
        <li data-accent="yellow"><span className="section-number">03</span>
          <div><strong>Start a conversation</strong><p>Review your request in Work before sending it.</p></div>
        </li>
      </ol>
    </div>
  )
}

function Welcome({ page, children }: { page: Page; children: ReactNode }) {
  return (
    <main id="main" className="welcome-layout">
      <Introduction page={page} />
      <div className="welcome-panel">{children}</div>
    </main>
  )
}

/** A change of session unmounts every draft and pending request handler. */
export function AgentPage({ page, children: Content }: {
  page: Page
  children: (props: { email: string }) => ReactNode
}) {
  const session = useSession()
  const body = session.status === "signed-in"
    ? <Content key={session.session.session.id} email={session.session.user.email} />
    : session.status === "loading" ? <Status role="status" tone="busy">Checking your account…</Status>
    : session.status === "error" ? (
      <Alert variant="destructive" role="alert">
        <AlertTitle>Couldn’t check your account</AlertTitle>
        <AlertDescription>{session.message}</AlertDescription>
        <Button variant="outline" onPress={() => void session.refresh(true)}>Try again</Button>
      </Alert>
    ) : <AuthForm />
  return (
    <>
      <SiteHeader page={page} />
      {page === "settings" && session.status === "signed-in" ? body : <Welcome page={page}>{body}</Welcome>}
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

export function ModelChoice({ state }: { state: SettingsState }) {
  const { models, draft, saved } = state
  const providers = [...new Set(models.map(model => model.providerID))]
  const current = saved?.model
  return (
    <div className="model-choice">
      <Field>
        <FieldLabel htmlFor="modelSelect">Default model</FieldLabel>
        <NativeSelect id="modelSelect" value={draft.model} disabled={!models.length}
          aria-describedby="model-hint" onChange={event => state.update("model", event.target.value)}>
          {current && !models.some(model => model.ref === current) && <option value={current}>{current} · current</option>}
          {providers.map(provider => (
            <optgroup key={provider} label={provider}>
              {models.filter(model => model.providerID === provider).map(model => (
                <option key={model.ref} value={model.ref}>
                  {model.name}{model.ref === state.recommended ? " · Recommended" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </NativeSelect>
        <FieldDescription id="model-hint">
          {models.length ? "Choose a provider your operator has connected. The catalogue doesn’t verify access."
            : "Model catalogue unavailable. You can keep the saved model and edit other settings."}
        </FieldDescription>
      </Field>
      {!models.length && <Button variant="outline" isDisabled={state.dirty || state.pending}
        onPress={() => void state.load()}>Retry catalogue</Button>}
    </div>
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
