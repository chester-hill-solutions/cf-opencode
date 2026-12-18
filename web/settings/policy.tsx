import { Button, Field, FieldDescription, FieldLabel, Input, Status, Textarea } from "@aboiteau/ui"
import type { AgentPolicyBounds } from "../../src/agent-preferences"
import { internetChanged, internetDraft } from "./internet-draft"
import { InternetAccess } from "./internet"
import { policyDraft, type PolicyDraft } from "./policy-draft"
import type { SettingsState } from "./use-settings"

function policyLimits({ dailyBudgetUSD, maxContainers }: AgentPolicyBounds) {
  const budget = dailyBudgetUSD ? `Enter more than 0 and up to $${dailyBudgetUSD}.` : "Enter 0 for no cap or up to $100,000."
  const slots = maxContainers === 1 ? "Your operator allows one container." : `Choose 1–${maxContainers}.`
  return [
    { key: "dailyBudgetUSD", label: "Daily budget (USD)", min: 0, max: dailyBudgetUSD || 100_000,
      hint: `${budget} The budget gates new turns and authorized broker or auxiliary calls at worst-case bounds, and resets at midnight UTC. It is not a provider spending cap; running or unpriced usage can exceed it.` },
    { key: "maxContainers", label: "Maximum concurrent containers", min: 1, max: maxContainers,
      hint: `${slots} This affects new containers. Running containers keep their slots.` },
  ] as const
}

const rules = [
  { key: "allow", label: "Allow", hint: "Run without asking." },
  { key: "ask", label: "Ask", hint: "Require approval." },
  { key: "deny", label: "Deny", hint: "Block execution." },
] as const

function fieldProps(state: SettingsState, key: keyof PolicyDraft) {
  const invalid = state.error?.field === key
  return {
    id: key,
    value: state.draft[key],
    "aria-invalid": invalid || undefined,
    "aria-describedby": key + "-hint" + (invalid ? " save-issue" : ""),
  }
}

function Protections({ bounds }: { bounds: AgentPolicyBounds }) {
  const { allow, ask, deny } = bounds.permissions
  return (
    <details className="policy-protections">
      <summary>Operator rules and built-in protections</summary>
      <p>The runtime also restricts access to agent credentials, environment files and internal metadata.</p>
      <dl>
        <div>
          <dt>Permitted Allow patterns</dt>
          <dd>{allow === null ? "You can define your own patterns." : <Patterns items={allow} />}</dd>
        </div>
        <div><dt>Operator requires approval</dt><dd><Patterns items={ask} /></dd></div>
        <div><dt>Operator blocks</dt><dd><Patterns items={deny} /></dd></div>
        <div><dt>Built-in blocks</dt><dd><Patterns items={bounds.mandatoryDeny} /></dd></div>
      </dl>
    </details>
  )
}

function Patterns({ items }: { items: string[] }) {
  return items.length ? <pre>{items.join("\n")}</pre> : <>None</>
}

function CommandList({ state, rule, saved, bounds }: {
  state: SettingsState
  rule: (typeof rules)[number]
  saved: string
  bounds: AgentPolicyBounds
}) {
  const { key, label, hint } = rule
  const permitted = key === "allow" ? bounds.permissions.allow : null
  const locked = permitted?.length === 0
  const patterns = state.draft[key].split("\n").filter(line => line.trim())
  const changed = state.draft[key] !== saved
  return (
    <Field>
      <div className="policy-label">
        <FieldLabel htmlFor={key}>{label}</FieldLabel>
        {changed && <Status tone="warning">Edited</Status>}
      </div>
      <FieldDescription id={key + "-hint"}>
        {locked ? "Disabled by your operator." : hint} {patterns.length} {patterns.length === 1 ? "pattern" : "patterns"}
      </FieldDescription>
      <Textarea {...fieldProps(state, key)} readOnly={locked} rows={6} autoCapitalize="none" autoComplete="off"
        spellCheck={false} onChange={event => state.update(key, event.target.value)} />
      {changed && (
        <details>
          <summary>Saved {label.toLowerCase()} patterns</summary>
          {saved ? <pre>{saved}</pre> : <p>No saved patterns.</p>}
        </details>
      )}
    </Field>
  )
}

export function Policy({ state }: { state: SettingsState }) {
  const bounds = state.saved?.policyBounds
  if (!state.saved || !bounds) return null
  const limits = policyLimits(bounds)
  const saved = policyDraft(state.saved)
  const internet = internetDraft(state.saved)
  const changeInternet = internetChanged(state.draft, state.saved)
  const edited = [...limits, ...rules].filter(({ key }) => state.draft[key] !== saved[key])
  const count = edited.length + Number(changeInternet)
  return (
    <>
      <div className="policy-limits">
        {limits.map(({ key, label, min, max, hint }) => (
          <Field key={key}>
            <FieldLabel htmlFor={key}>{label}</FieldLabel>
            <Input {...fieldProps(state, key)} type="number" min={min} max={max} readOnly={min === max} required
              step={key === "dailyBudgetUSD" ? "any" : 1} inputMode={key === "dailyBudgetUSD" ? "decimal" : "numeric"}
              onChange={event => state.update(key, event.target.value)} />
            <FieldDescription id={key + "-hint"}>
              {state.draft[key] !== saved[key] && <strong>Saved value {saved[key]}. </strong>}{hint}
            </FieldDescription>
          </Field>
        ))}
      </div>
      <InternetAccess state={state} />
      <h3>Shell command rules</h3>
      <p className="section-description">
        Changes apply on the next run. Deny takes priority over Ask, then Allow. Unmatched commands require approval.
        Locked rules always apply.
      </p>
      <Protections bounds={bounds} />
      <p className="policy-caution">
        Enter one pattern per line, up to 200 characters each and 200 per list including required rules.{" "}
        {bounds.permissions.allow === null
          ? <>Use narrow patterns. A wildcard like <code>*</code> in Allow can let commands run without your approval.</>
          : "Only exact patterns from the operator’s permitted list can go in Allow."}
      </p>
      <div className="policy-rules">
        {rules.map(rule => <CommandList key={rule.key} rule={rule} saved={saved[rule.key]} state={state} bounds={bounds} />)}
      </div>
      {count > 0 && (
        <div className="policy-restore">
          <p>{count} {count === 1 ? "field changed" : "fields changed"} in this section</p>
          <Button type="button" variant="outline" size="sm" isDisabled={state.pending}
            onPress={() => {
              for (const { key } of edited) state.update(key, saved[key])
              state.update("internetMode", internet.internetMode)
              state.update("internetHosts", internet.internetHosts)
            }}>
            Restore saved limits and rules
          </Button>
        </div>
      )}
    </>
  )
}
