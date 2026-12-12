import { Button, Status } from "@aboiteau/ui"
import { AgentPage, LoadPreferences, ModelChoice, ReloadChanges, RepositoryChoice, SaveIssue } from "../settings/preferences"
import { useOnboarding } from "./use-onboarding"

function SetupForm({ email }: { email: string }) {
  const { state, continueSetup } = useOnboarding()
  if (!state.loaded) return <LoadPreferences state={state} />
  return (
    <form className="settings-section setup-card" onSubmit={event => {
      event.preventDefault()
      continueSetup()
    }}>
      <div className="section-heading">
        <div><h2>Conversation defaults</h2><p>{email}</p></div>
        <Status tone="success">Signed in</Status>
      </div>
      <fieldset className="settings-fieldset preference-fields" disabled={state.pending} aria-label="Conversation defaults">
        <ModelChoice state={state} />
        <RepositoryChoice state={state} />
      </fieldset>
      <div className="preference-actions">
        <SaveIssue state={state} />
        {state.error?.conflict ? <ReloadChanges state={state} /> : (
          <Button type="submit" pending={state.pending} pendingLabel="Saving…">
            {state.dirty ? "Save and open conversation" : "Open new conversation"} <span aria-hidden="true">→</span>
          </Button>
        )}
        <p>Nothing runs until you send a request. <a href="/settings/#permissions">Review limits and rules</a></p>
      </div>
    </form>
  )
}

export function OnboardingApp() {
  return <AgentPage page="onboarding">{SetupForm}</AgentPage>
}
