import { useState } from "react"
import { Button, Field, FieldLabel, NativeSelect, SecretInput, Status } from "@aboiteau/ui"
import type { AgentIntegration } from "../../src/agent-providers"
import type { ProviderAction, ProviderState } from "./use-providers"

type Start = ProviderState["start"]
type Connection = AgentIntegration["connections"][number]

function signInLabel(connection?: Connection) {
  if (!connection) return "Sign in"
  return connection.needsAuth ? "Sign in again" : "Switch account"
}

function connectionStatus(credential: Connection) {
  if (credential.needsAuth) return <Status tone="warning">Sign-in required</Status>
  return <p>{credential.type === "key" ? "API key saved" : "Signed in"}</p>
}

function ProviderMethods({ provider, start, replace }: { provider: AgentIntegration; start: Start; replace?: Connection }) {
  const oauth = provider.methods.filter(method => method.type === "oauth")
  return (
    <>
      {provider.methods.some(method => method.type === "key") && (
        <Button type="button" size="sm" variant={replace ? "outline" : "default"}
          onPress={() => start({ kind: "key", provider, replace: replace?.id })}>
          {replace ? (replace.type === "oauth" ? "Switch to API key" : "Replace API key") : "Add API key"}
        </Button>
      )}
      {oauth.map(method => (
        <Button key={method.id} type="button" size="sm" variant="outline"
          onPress={() => start({ kind: "oauth", method, provider, replace: replace?.id })}>
          {signInLabel(replace)}{!replace || oauth.length > 1 ? " · " + method.label : ""}
        </Button>
      ))}
    </>
  )
}

function Picker({ data, start }: { data: AgentIntegration[]; start: Start }) {
  const [selected, select] = useState("")
  const providers = data.filter(provider => provider.methods.length > 0 && !provider.connections.length)
  const active = providers.find(provider => provider.id === selected)
  const openCode = providers.find(provider => provider.id === "opencode")
  const account = openCode?.methods.find(method => method.type === "oauth")
  const connected = data.some(provider => provider.connections.length)
  if (!providers.length && connected) return null
  if (!providers.length) return <p>No providers available. Ask your operator to check OpenCode.</p>
  return (
    <div className="provider-picker">
      <Field>
        <FieldLabel htmlFor="provider">Connect a provider</FieldLabel>
        <NativeSelect id="provider" value={selected} onChange={event => select(event.target.value)}>
          <option value="">Choose a provider</option>
          {providers.map(provider => <option value={provider.id} key={provider.id}>{provider.name}</option>)}
        </NativeSelect>
      </Field>
      <div className="provider-actions">
        {active && <ProviderMethods provider={active} start={start} />}
        {!active && openCode && account && (
          <Button type="button" variant={connected ? "outline" : "default"}
            onPress={() => start({ kind: "oauth", provider: openCode, method: account })}>
            Sign in to OpenCode
          </Button>
        )}
      </div>
    </div>
  )
}

function Connections({ data, start }: { data: AgentIntegration[]; start: Start }) {
  const rows = data.flatMap(provider => provider.connections.map((credential, index) => (
    <li key={provider.id + "/" + credential.id}>
      <div>
        <strong>{provider.name}{provider.connections.length > 1 && " · " + (index + 1)}</strong>
        {provider.unavailable ? <Status tone="warning">Provider unavailable</Status> : connectionStatus(credential)}
      </div>
      <div className="provider-actions">
        <ProviderMethods provider={provider} start={start} replace={credential} />
        <Button type="button" size="sm" variant="ghost"
          onPress={() => start({ kind: "disconnect", provider, credential })}>Disconnect</Button>
      </div>
    </li>
  )))
  return (
    <>
      {rows.length > 0 && <ul className="provider-list" aria-label="Agent connections">{rows}</ul>}
      {!rows.length && data.some(provider => provider.methods.length) && (
        <p className="connection-note">Connect a provider to see its models, then choose a default model below.</p>
      )}
      <Picker data={data} start={start} />
    </>
  )
}

function Secret({ label }: { label: string }) {
  return (
    <Field>
      <FieldLabel htmlFor="provider-secret">{label}</FieldLabel>
      <SecretInput id="provider-secret" required maxLength={8192} pattern="\S+" title="Enter a value without spaces." />
    </Field>
  )
}

function description(action: ProviderAction) {
  switch (action.kind) {
    case "disconnect": return {
      heading: "Disconnect " + action.provider.name + "?",
      copy: "Future requests may fail. Requests in progress and credentials already issued can still work. Revoke access at the provider if needed.",
      label: "Confirm disconnect",
    }
    case "key": return {
      heading: action.provider.name,
      copy: action.replace ? "Saving replaces the existing credential immediately." : "You can replace this key later. You won’t see it again here.",
      label: action.replace ? "Confirm replacement" : "Save API key",
    }
    case "oauth": return !action.replace ? {
      heading: "Sign in to " + action.provider.name,
      copy: "Opening a secure sign-in request…",
      label: "",
    } : {
      heading: "Reconnect " + action.provider.name + "?",
      copy: "Completing sign-in replaces this connection for the agent.",
      label: "Continue with " + action.method.label,
    }
    case "attempt": return {
      heading: "Sign in to " + action.provider.name,
      copy: action.attempt.instructions,
      label: action.attempt.mode === "code" || action.attempt.paste ? "Submit code" : "",
    }
  }
}

function focusEditor(node: HTMLHeadingElement | null) {
  node?.focus({ preventScroll: true })
  node?.closest("form")?.scrollIntoView({ block: "nearest", behavior: "instant" })
}

function ScopeNote() {
  return (
    <p className="connection-note section-description">
      All workspaces for this agent share one identity. Repository code may access provider credentials at runtime.
      Connect only if you trust the repositories and collaborators. Changes apply immediately.
    </p>
  )
}

function Editor({ action, providers }: { action: ProviderAction; providers: ProviderState }) {
  const { heading, copy, label } = description(action)
  const pending = providers.operation.status === "pending"
  return (
    <form className="provider-editor" autoComplete="off" onSubmit={event => {
      event.preventDefault()
      if (!label || pending) return
      const field = event.currentTarget.querySelector("input")
      const value = field?.value.trim() ?? ""
      if (field) field.value = ""
      void providers.run(action, value)
    }}>
      <h3 ref={focusEditor} key={action.kind} tabIndex={-1}>{heading}</h3>
      {copy && <p>{copy}</p>}
      <ScopeNote />
      {action.kind === "attempt" && (
        <>
          {!pending && <a target="_blank" rel="noopener noreferrer" href={action.attempt.url}>Open sign-in page in a new tab ↗</a>}
          {action.attempt.mode === "auto" && <p role="status">Waiting for sign-in… Return here when you’re done.</p>}
          {label && !pending && <Secret label="Authorization code" />}
        </>
      )}
      {action.kind === "key" && !pending && <Secret label="API key" />}
      <div className="provider-actions">
        {label && <Button type="submit" size="sm" pending={pending} pendingLabel="Working…" isDisabled={pending}>{label}</Button>}
        <Button type="button" size="sm" variant="outline" isDisabled={pending} onPress={() => providers.cancel(action)}>Cancel</Button>
      </div>
    </form>
  )
}

function summary(catalogue: ProviderState["catalogue"]) {
  if (catalogue.status === "error") return "Couldn’t load providers"
  if (catalogue.status === "loading") return "Loading providers…"
  const count = catalogue.data.flatMap(provider => provider.connections).length
  const label = count === 1 ? "1 saved connection" : count + " saved connections"
  return [count ? label : "No saved connections", catalogue.freshness].filter(Boolean).join(" · ")
}

export function Providers({ providers, disabled }: { providers: ProviderState; disabled: boolean }) {
  const { operation, catalogue, start } = providers
  return (
    <fieldset className="provider-panel" disabled={disabled}>
      <legend className="sr-only">Agent connections</legend>
      <div className="provider-status">
        <Status role="status" tone={catalogue.status === "error" ? "error" : "neutral"}>
          {summary(catalogue)}
        </Status>
        <Button type="button" size="sm" variant="outline" onPress={catalogue.refresh}
          isDisabled={providers.editing || catalogue.status === "loading"}>
          {catalogue.status === "error" ? "Retry providers" : "Refresh"}
        </Button>
      </div>
      {"message" in operation && operation.message &&
        <p role={operation.status === "error" ? "alert" : "status"}>{operation.message}</p>}
      {!providers.editing && <ScopeNote />}
      {"action" in operation ? <Editor action={operation.action} providers={providers} /> :
        catalogue.status === "ready" && <Connections data={catalogue.data} start={start} />}
    </fieldset>
  )
}
