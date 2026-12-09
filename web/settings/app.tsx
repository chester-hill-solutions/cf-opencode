import { useEffect, useState, type ReactNode } from "react"
import {
  Button,
  Checkbox,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  NativeSelect,
  Status,
  Textarea,
  type BrandAccent,
} from "@aboiteau/ui"
import { useSettings, ruleLines, type PermissionKind } from "./use-settings"
import { SiteHeader } from "../shared/site-header"

type SettingsState = ReturnType<typeof useSettings>

const sections: ReadonlyArray<{
  id: string
  number: string
  title: string
  accent: BrandAccent
}> = [
  {
    id: "connection",
    number: "01",
    title: "Account & agent",
    accent: "ultramarine",
  },
  { id: "repository", number: "02", title: "Repository defaults", accent: "vermilion" },
  {
    id: "model-runtime",
    number: "03",
    title: "Model & runtime",
    accent: "yellow",
  },
  { id: "permissions", number: "04", title: "Permissions", accent: "pink" },
]

function Section({
  id,
  number,
  accent,
  title,
  description,
  children,
}: {
  id: string
  number: string
  accent: BrandAccent
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section
      className="settings-section"
      id={id}
      data-accent={accent}
      aria-labelledby={id + "-heading"}
    >
      <div className="section-heading">
        <span className="section-number" aria-hidden="true">
          {number}
        </span>
        <div>
          <h2 id={id + "-heading"}>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      {children}
    </section>
  )
}

function AccountStrip({
  state,
  tokenFormOpen,
  onToggleTokenForm,
}: {
  state: SettingsState
  tokenFormOpen: boolean
  onToggleTokenForm(): void
}) {
  const { label: status, tone } = state.presentation
  return (
    <>
      <dl className="inspection-grid">
        <div>
          <dt>Account</dt>
          <dd>{state.authenticated ? "Signed in with an API token" : "Not signed in"}</dd>
        </div>
        <div>
          <dt>Agent</dt>
          <dd>{state.saved ? state.saved.model : "Load settings to see the active model"}</dd>
        </div>
      </dl>
      <div className="setup-actions">
        <Status tone={tone}>{status}</Status>
        <Button
          variant="outline"
          aria-expanded={tokenFormOpen}
          aria-controls="token-form"
          onPress={onToggleTokenForm}
        >
          {tokenFormOpen ? "Hide token form" : "Use an API token"}
        </Button>
      </div>
    </>
  )
}

function TokenFallback({ state }: { state: SettingsState }) {
  const { pending } = state
  const loadError = state.error?.scope === "load" ? state.error.message : undefined
  return (
    <div id="token-form">
      <form
        className="connect-row"
        aria-busy={pending}
        onSubmit={(event) => {
          event.preventDefault()
          void state.load()
        }}
      >
        <Field>
          <FieldLabel htmlFor="token">API token</FieldLabel>
          <Input
            id="token"
            name="token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={state.token}
            onChange={(event) => state.setToken(event.target.value)}
            disabled={pending || state.dirty}
            aria-invalid={!!loadError}
            aria-describedby={loadError ? "token-description token-error" : "token-description"}
          />
          {loadError && (
            <FieldError id="token-error" role="alert">
              {loadError}
            </FieldError>
          )}
        </Field>
        <Button
          id="load"
          type="submit"
          variant="outline"
          pending={state.status === "loading"}
          pendingLabel="Loading…"
          isDisabled={pending || state.dirty || !state.token.trim()}
        >
          Load settings
        </Button>
      </form>
      <p className="connection-note" id="token-description">
        Your token is remembered in this browser after a successful connection. Use a trusted
        device.
        {state.dirty ? " Save your changes before loading settings again." : ""}
      </p>
      {!state.storageAvailable && (
        <p className="connection-note">
          Browser storage is unavailable. You’ll need to enter your token again next time.
        </p>
      )}
    </div>
  )
}

function SaveFooter({ state }: { state: SettingsState }) {
  const { label: status, tone } = state.presentation
  const disabled = !state.authenticated || state.pending || state.tokenChanged
  return (
    <footer className="save-footer">
      <div className="save-footer-inner">
        <div className="save-feedback" role="status" aria-live="polite" aria-atomic="true">
          <Status id="status" tone={tone}>
            {status}
          </Status>
          <span className="save-hint">
            Saved settings apply to new turns. Running conversations restart to use them.
          </span>
        </div>
        <Button
          id="save"
          type="submit"
          form="settings"
          pending={state.status === "saving"}
          pendingLabel="Saving…"
          isDisabled={disabled || !state.dirty}
        >
          Save settings
        </Button>
      </div>
      {state.error?.scope === "save" && (
        <p id="errorDetail" className="save-error" role="alert">
          {state.error.message}
        </p>
      )}
    </footer>
  )
}

export function SettingsApp() {
  const state = useSettings()
  const { draft, update, pending } = state
  const [customSelected, setCustomSelected] = useState(false)
  const [tokenFormRequested, setTokenFormRequested] = useState<boolean | null>(null)
  const knownModel = state.models.some((model) => model.ref === draft.model)
  const custom = customSelected || !knownModel
  const disabled = !state.authenticated || pending || state.tokenChanged
  const groups = [...new Set(state.models.map((model) => model.providerID))]
  const recommended = state.models.find((model) => model.ref === state.recommended)
  const repositorySet = draft.workspaceRepo.trim().length > 0
  const loadError = state.error?.scope === "load" ? state.error.message : undefined
  const tokenFormOpen = tokenFormRequested ?? (!state.loaded || !!loadError)
  const fieldError = (name: string) =>
    state.error?.scope === "save" && state.error.message.startsWith(name)
      ? state.error.message
      : undefined

  /**
   * @effect Keep the fallback token form in step with the connection: open it when a
   *   load fails, close it once settings have loaded.
   * @effect-deps state.loaded, state.error
   * @effect-side-effects None; it only toggles the fallback form's visibility.
   * @effect-why-not-loader The loaded and error flags arrive asynchronously from the
   *   settings request, after the click that started it.
   */
  useEffect(() => {
    if (state.error?.scope === "load") setTokenFormRequested(true)
    else if (state.loaded) setTokenFormRequested(false)
  }, [state.loaded, state.error])

  return (
    <>
      <SiteHeader page="settings" />
      <div className="app-layout">
        <nav className="section-nav" aria-label="Settings sections">
          <p className="nav-label">Configure</p>
          {sections.map((section) => (
            <a href={"#" + section.id} key={section.id} data-accent={section.accent}>
              <span className="section-nav-number" aria-hidden="true">
                {section.number}
              </span>
              {section.title}
            </a>
          ))}
          <a className="gallery-link" href="/onboarding/">
            Get started <span aria-hidden="true">↗</span>
          </a>
          <a className="gallery-link" href="/ui-kit/">
            Aboiteau UI kit <span aria-hidden="true">↗</span>
          </a>
        </nav>
        <main className="settings-main" id="main">
          <div className="page-heading">
            <p className="eyebrow">Your agent. Your rules.</p>
            <h1>Settings</h1>
            <p className="lead">Choose how your agent works.</p>
            <nav
              className="heading-spectrum min-[52rem]:hidden!"
              aria-label="Jump to a settings section"
            >
              {sections.map((section) => (
                <a key={section.id} href={"#" + section.id} data-accent={section.accent}>
                  <span className="heading-spectrum-chip" aria-hidden="true">
                    {section.number}
                  </span>
                  <span>{section.title}</span>
                </a>
              ))}
            </nav>
          </div>
          <Section
            id="connection"
            accent="ultramarine"
            number="01"
            title="Account & agent"
            description="Your deployment sign-in and the agent these settings configure."
          >
            <AccountStrip
              state={state}
              tokenFormOpen={tokenFormOpen}
              onToggleTokenForm={() => setTokenFormRequested(!tokenFormOpen)}
            />
            {tokenFormOpen && <TokenFallback state={state} />}
          </Section>
          <form
            id="settings"
            onSubmit={(event) => {
              event.preventDefault()
              void state.save()
            }}
          >
            <fieldset
              className="settings-fieldset"
              disabled={disabled}
              aria-label="Agent settings"
              aria-busy={state.status === "loading"}
            >
              <legend className="sr-only">Agent settings</legend>
              <Section
                id="repository"
                accent="vermilion"
                number="02"
                title="Repository defaults"
                description="An optional repository and branch for new conversations; leave blank for general work."
              >
                <div className="fields-grid">
                  <Field className="field-wide">
                    <FieldLabel htmlFor="workspaceRepo">Repository URL</FieldLabel>
                    <Input
                      id="workspaceRepo"
                      type="url"
                      placeholder="https://github.com/your-team/your-repo"
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.workspaceRepo}
                      onChange={(event) => update("workspaceRepo", event.target.value)}
                      aria-invalid={!!fieldError("workspaceRepo")}
                      aria-describedby={
                        fieldError("workspaceRepo") ? "repo-hint repo-error" : "repo-hint"
                      }
                    />
                    <FieldDescription id="repo-hint">
                      The checkout new conversations start from. Leave blank for general work.
                    </FieldDescription>
                    {fieldError("workspaceRepo") && (
                      <FieldError id="repo-error">{fieldError("workspaceRepo")}</FieldError>
                    )}
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="workspaceBranch">Branch</FieldLabel>
                    <Input
                      id="workspaceBranch"
                      placeholder={repositorySet ? "main" : "Set a repository first"}
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.workspaceBranch}
                      onChange={(event) => update("workspaceBranch", event.target.value)}
                      required={repositorySet}
                      disabled={!repositorySet}
                      aria-invalid={!!fieldError("workspaceBranch")}
                      aria-describedby={
                        fieldError("workspaceBranch")
                          ? "branch-hint branch-error"
                          : "branch-hint"
                      }
                    />
                    <FieldDescription id="branch-hint">
                      {repositorySet
                        ? "The branch checked out for new conversations."
                        : "Available once a repository is set."}
                    </FieldDescription>
                    {fieldError("workspaceBranch") && (
                      <FieldError id="branch-error">{fieldError("workspaceBranch")}</FieldError>
                    )}
                  </Field>
                </div>
              </Section>
              <Section
                id="model-runtime"
                accent="yellow"
                number="03"
                title="Model & runtime"
                description="Choose a model and how you receive its progress."
              >
                <div className="fields-grid">
                  {state.catalogueAvailable && (
                    <Field className="field-wide">
                      <FieldLabel htmlFor="modelSelect">Model</FieldLabel>
                      <NativeSelect
                        id="modelSelect"
                        value={custom ? "__custom" : draft.model}
                        aria-describedby="modelHint"
                        onChange={(event) => {
                          const value = event.target.value
                          setCustomSelected(value === "__custom")
                          if (value !== "__custom") update("model", value)
                        }}
                      >
                        {groups.map((provider) => (
                          <optgroup key={provider} label={provider}>
                            {state.models
                              .filter((model) => model.providerID === provider)
                              .map((model) => (
                                <option key={model.ref} value={model.ref}>
                                  {model.name}
                                  {model.tags.length ? " · " + model.tags.join(" · ") : ""}
                                </option>
                              ))}
                          </optgroup>
                        ))}
                        <option value="__custom">Custom…</option>
                      </NativeSelect>
                      <FieldDescription id="modelHint">
                        {recommended
                          ? "Recommended: " + recommended.name
                          : "Choose from the catalogue or enter a custom model."}
                      </FieldDescription>
                    </Field>
                  )}
                  {(!state.catalogueAvailable || custom) && (
                    <Field className="field-wide" id="modelCustomWrap">
                      <FieldLabel htmlFor="modelCustom">
                        {state.catalogueAvailable ? "Custom model reference" : "Model reference"}
                      </FieldLabel>
                      <Input
                        id="modelCustom"
                        placeholder="provider/model"
                        value={draft.model}
                        onChange={(event) => update("model", event.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                        required
                        aria-describedby={
                          fieldError("model") ? "custom-model-hint model-error" : "custom-model-hint"
                        }
                        aria-invalid={!!fieldError("model")}
                      />
                      <FieldDescription id="custom-model-hint">
                        {state.loaded && !state.catalogueAvailable
                          ? "Model catalogue unavailable. Enter provider/model or provider/model#variant."
                          : "Use provider/model or provider/model#variant."}
                      </FieldDescription>
                      {fieldError("model") && (
                        <FieldError id="model-error">{fieldError("model")}</FieldError>
                      )}
                    </Field>
                  )}
                </div>
                <div className="runtime-grid">
                  <Field>
                    <FieldLabel htmlFor="pollSeconds">Poll interval</FieldLabel>
                    <Input
                      id="pollSeconds"
                      type="number"
                      inputMode="numeric"
                      min={2}
                      max={60}
                      step={1}
                      value={draft.pollSeconds}
                      onChange={(event) => update("pollSeconds", event.target.value)}
                      aria-describedby={
                        fieldError("pollSeconds") ? "poll-hint poll-error" : "poll-hint"
                      }
                      aria-invalid={!!fieldError("pollSeconds")}
                      required
                    />
                    <FieldDescription id="poll-hint">2–60 seconds</FieldDescription>
                    {fieldError("pollSeconds") && (
                      <FieldError id="poll-error">{fieldError("pollSeconds")}</FieldError>
                    )}
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="dailyBudgetUSD">Daily budget</FieldLabel>
                    <Input
                      id="dailyBudgetUSD"
                      type="number"
                      inputMode="decimal"
                      min={0}
                      step="0.01"
                      value={draft.dailyBudgetUSD}
                      onChange={(event) => update("dailyBudgetUSD", event.target.value)}
                      aria-describedby="budget-hint"
                    />
                    <FieldDescription id="budget-hint">
                      USD per day for new work. Enter 0 for unlimited — no daily admission cap.
                      Running turns can exceed any budget; this only gates admission.
                    </FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="maxContainers">Max containers</FieldLabel>
                    <Input
                      id="maxContainers"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={10}
                      step={1}
                      value={draft.maxContainers}
                      onChange={(event) => update("maxContainers", event.target.value)}
                      aria-describedby="containers-hint"
                    />
                    <FieldDescription id="containers-hint">
                      Maximum concurrent containers. New work can be refused when capacity is full.
                    </FieldDescription>
                  </Field>
                  <div className="streaming-field">
                    <Checkbox
                      id="streaming"
                      isSelected={draft.streaming}
                      isDisabled={disabled}
                      onChange={(value) => update("streaming", value)}
                      aria-describedby="streaming-hint"
                    >
                      Stream progress
                    </Checkbox>
                    <p id="streaming-hint" className="streaming-description">
                      Show updates as they arrive. Falls back to polling when streaming is
                      unavailable.
                    </p>
                  </div>
                </div>
              </Section>
              <Section
                id="permissions"
                accent="pink"
                number="04"
                title="Permissions"
                description="Decide what your agent can run. One shell pattern per line."
              >
                <div className="permissions-grid">
                  {(["allow", "ask", "deny"] as PermissionKind[]).map((kind) => (
                    <Field key={kind}>
                      <div className="permission-label">
                        <FieldLabel htmlFor={kind}>
                          {kind === "allow" ? "Allow" : kind === "ask" ? "Ask" : "Deny"}
                        </FieldLabel>
                        <span className="rule-count" aria-hidden="true">
                          {ruleLines(draft.permissions[kind]).length} rules
                        </span>
                      </div>
                      <FieldDescription id={kind + "-hint"}>
                        {kind === "allow"
                          ? "Run without asking"
                          : kind === "ask"
                            ? "Ask for your approval"
                            : "Always block"}
                      </FieldDescription>
                      <Textarea
                        id={kind}
                        value={draft.permissions[kind]}
                        onChange={(event) =>
                          update("permissions", {
                            ...draft.permissions,
                            [kind]: event.target.value,
                          })
                        }
                        aria-describedby={kind + "-hint"}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </Field>
                  ))}
                </div>
                <p className="permission-note">
                  Workspace reads and edits, and web access, are always allowed. Edits outside the
                  workspace ask for approval. Access to <code>.ssh</code> and <code>.env</code> is
                  denied.
                </p>
              </Section>
            </fieldset>
          </form>
        </main>
      </div>
      {state.loaded && <SaveFooter state={state} />}
    </>
  )
}
