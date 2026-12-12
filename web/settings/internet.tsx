import { Field, FieldDescription, FieldError, FieldLabel, Status, Textarea } from "@aboiteau/ui"
import type { InternetPolicy } from "../../src/internet-policy"
import { DestinationTest } from "./destination-test"
import { internetChanged, internetError } from "./internet-draft"
import type { SettingsState } from "./use-settings"

type Mode = InternetPolicy["mode"]

const modes = [
  { mode: "on", label: "On", hint: "Use the sandbox’s usual network access." },
  { mode: "off", label: "Off", hint: "Block all Internet access from the sandbox." },
  { mode: "filtered", label: "Regex filtered", hint: "Allow only matching public hosts over HTTP or HTTPS." },
] as const
const example = String.raw`api\.example\.com`

function Restrictions({ bounds }: { bounds?: InternetPolicy }) {
  if (!bounds || bounds.mode === "on") return null
  if (bounds.mode === "off") {
    return <p className="policy-caution"><strong>Operator restriction.</strong> Internet access is blocked for every selection.</p>
  }
  return (
    <details className="policy-protections">
      <summary>Operator filter applies even when you select On</summary>
      <p>Each destination must pass both your policy and the operator’s filter.</p>
      <pre>{bounds.hosts.join("\n")}</pre>
    </details>
  )
}

function InternetOptions({ state }: { state: SettingsState }) {
  const { internetMode } = state.draft
  return (
    <fieldset className="internet-choice" aria-labelledby="internet-heading" aria-describedby="internet-timing"
      id={internetMode !== "filtered" && state.error?.field === "internet" ? "internet" : undefined}
      tabIndex={-1} disabled={state.pending}>
      <legend className="sr-only">Internet access</legend>
      <div className="internet-options">
        {modes.map(({ mode, label, hint }) => {
          const id = "internet-" + mode
          return (
            <label key={mode} htmlFor={id}>
              <input type="radio" name="internet-mode" value={mode} id={id} aria-labelledby={id + "-label"}
                aria-describedby={id + "-description"} checked={internetMode === mode}
                onChange={() => state.update("internetMode", mode)} />
              <span><strong id={id + "-label"}>{label}</strong><small id={id + "-description"}>{hint}</small></span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

function HostPatterns({ state }: { state: SettingsState }) {
  const validation = internetError(state.draft)
  const issue = state.error?.field === "internet" ? state.error.message : validation
  return (
    <Field>
      <FieldLabel htmlFor="internet">Allowed host patterns</FieldLabel>
      <FieldDescription id="internet-hint">
        Match the whole public hostname, ignoring case. Use <code>{example}</code> for <code>api.example.com</code>.
        Enter 1–32 patterns, one per line, up to 200 ASCII characters each.
        Omit protocols, ports, paths and IP addresses.
      </FieldDescription>
      <Textarea id="internet" rows={4} placeholder={example} autoCapitalize="none" autoComplete="off" spellCheck={false}
        aria-invalid={Boolean(issue)} aria-describedby={issue ? "internet-hint internet-error" : "internet-hint"}
        value={state.draft.internetHosts} onChange={event => state.update("internetHosts", event.target.value)} />
      {issue && <FieldError id="internet-error" aria-live="polite">{issue}</FieldError>}
      <details className="policy-protections">
        <summary>Pattern examples and syntax</summary>
        <p>Escape each literal dot with <code>\.</code>. A plain dot matches any one character.</p>
        <p><code>{String.raw`[a-z0-9-]+\.example\.com`}</code> matches a single subdomain, such as <code>docs.example.com</code>.</p>
        <p>Use <code>?</code>, <code>+</code> or <code>*</code> on one character or character class, and <code>|</code> between alternatives.
          Groups, flags and repetition braces are unsupported.</p>
      </details>
    </Field>
  )
}

function NetworkImpact({ mode, bounds }: { mode: Mode; bounds?: InternetPolicy }) {
  if (mode === "off" || bounds?.mode === "off") {
    return <p className="internet-impact">Off blocks OpenCode model calls and remote Git operations inside the sandbox.</p>
  }
  if (mode !== "filtered" && bounds?.mode !== "filtered") return null
  return (
    <p className="internet-impact">
      Filtering allows HTTP on port 80 and HTTPS on port 443 only. Include your model provider and Git hosts.
      Git over SSH is blocked. Some apps may reject the sandbox certificate.
    </p>
  )
}

function InternetEditor({ state, saved }: { state: SettingsState; saved: InternetPolicy }) {
  const bounds = state.saved?.internetBounds
  const mode = state.draft.internetMode
  return (
    <>
      <p id="internet-timing">
        Running work keeps its current Internet access. Aboiteau checkpoints and restarts the sandbox to apply changes
        before the next run. If the sandbox can’t enforce the saved policy, the run won’t start.
      </p>
      <Restrictions bounds={bounds} />
      <InternetOptions state={state} />
      <NetworkImpact mode={mode} bounds={bounds} />
      {mode === "filtered" && <HostPatterns state={state} />}
      {saved.mode === "filtered" && (
        <details className="policy-protections">
          <summary>Saved host patterns</summary>
          <pre>{saved.hosts.join("\n")}</pre>
        </details>
      )}
      <DestinationTest state={state} />
      <p className="internet-note">Provider setup in Settings and Aboiteau’s control services use separate network access.</p>
    </>
  )
}

export function InternetAccess({ state }: { state: SettingsState }) {
  const saved = state.saved?.internet
  const changed = state.saved && internetChanged(state.draft, state.saved)
  return (
    <section className="internet-access" aria-labelledby="internet-heading">
      <div className="policy-label">
        <h3 id="internet-heading">Internet access</h3>
        {saved && (
          <Status tone={changed ? "warning" : "neutral"}>
            {changed ? "Edited · Saved as " : "Saved · "}{modes.find(item => item.mode === saved.mode)?.label}
          </Status>
        )}
      </div>
      {saved ? <InternetEditor state={state} saved={saved} /> :
        <p role="status">This deployment doesn’t support sandbox Internet controls yet. Ask your operator about availability.</p>}
    </section>
  )
}
