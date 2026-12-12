import { useState } from "react"
import { Button, Checkbox, Field, FieldDescription, FieldLabel, Input } from "@aboiteau/ui"
import type { CreateKey, KeyList, Mode } from "./openai-channel-api"

const defaultDraft = { name: "", mode: "model" as Mode, daily: "10", days: "7", accepted: false }
type Draft = typeof defaultDraft

function within(value: string, high: number) {
  return /^[0-9]+$/.test(value) && +value >= 1 && +value <= high
}

function draftValid(draft: Draft, list: KeyList) {
  const name = draft.name.trim()
  if (!name || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)) return false
  if (!within(draft.daily, 100) || !within(draft.days, 90)) return false
  if (!list.enabled[draft.mode]) return false
  return draft.mode === "model" ? list.modelAvailable : draft.accepted
}

function KeyMode({ mode, change, disabled, available, enabled }: {
  mode: Mode
  change(next: Mode): void
  disabled: boolean
  available: boolean
  enabled: KeyList["enabled"]
}) {
  return (
    <fieldset className="channel-modes" disabled={disabled}>
      <legend>What can this key do?</legend>
      <div>
        <label>
          <input type="radio" name="api-key-mode" disabled={!enabled.model} value="model" checked={mode === "model"} aria-label="Model only"
            onChange={() => change("model")} />
          <span><strong>Model only</strong>
            <small>Calls GPT-6 Luna using this agent’s OpenAI key, up to 4,096 output tokens. Your client handles tool calls.</small>
          </span>
        </label>
        <label>
          <input type="radio" name="api-key-mode" disabled={!enabled.agent} value="agent" checked={mode === "agent"} aria-label="Agent access"
            onChange={() => change("agent")} />
          <span><strong>Agent access</strong>
            <small>Runs the configured model and tools in a fresh conversation sandbox for each request. Current approval rules apply.</small>
          </span>
        </label>
      </div>
      {!enabled[mode] && <p role="status">This deployment has disabled this access mode.</p>}
      {mode === "model" && enabled.model && !available && <p role="status">
        Connect an OpenAI API key under <a href="#providers">Providers &amp; API keys</a>, then reload keys.
      </p>}
    </fieldset>
  )
}

type FormProps = {
  list: KeyList
  disabled: boolean
  create(input: CreateKey): void
  mark(value: boolean): void
}

export function KeyForm({ list, disabled, create, mark }: FormProps) {
  const [draft, setDraft] = useState(defaultDraft)
  function edit(next: Draft) {
    setDraft(next)
    mark(Object.keys(defaultDraft).some(key => next[key as keyof Draft] !== defaultDraft[key as keyof Draft]))
  }
  const valid = !disabled && draftValid(draft, list)
  const nameIssue = /[\p{Cc}\p{Cf}]/u.test(draft.name.trim()) || (!!draft.name && !draft.name.trim())
  return (
    <form className="channel-key-form" onSubmit={event => {
      event.preventDefault()
      if (valid) create({ name: draft.name.trim(), mode: draft.mode, dailyRequests: +draft.daily, expiresDays: +draft.days })
    }}>
      <h4>New API key</h4>
      <KeyMode mode={draft.mode} disabled={disabled} available={list.modelAvailable} enabled={list.enabled}
        change={mode => edit({ ...draft, mode, accepted: false })} />
      <div className="channel-key-fields">
        <Field>
          <FieldLabel htmlFor="channel-key-name">Key name</FieldLabel>
          <Input id="channel-key-name" required autoComplete="off" disabled={disabled} maxLength={48}
            value={draft.name} onChange={event => edit({ ...draft, name: event.target.value })}
            aria-invalid={nameIssue} aria-describedby="channel-key-help" placeholder="Laptop" />
          <FieldDescription id="channel-key-help">Use 1–48 printable characters.</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="channel-daily">Daily requests</FieldLabel>
          <Input id="channel-daily" type="number" min={1} max={100} required inputMode="numeric" disabled={disabled}
            value={draft.daily} onChange={event => edit({ ...draft, daily: event.target.value })} />
          <FieldDescription>1–100 per UTC day</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="channel-expiry">Expires in days</FieldLabel>
          <Input id="channel-expiry" type="number" min={1} max={90} required inputMode="numeric" disabled={disabled}
            value={draft.days} onChange={event => edit({ ...draft, days: event.target.value })} />
          <FieldDescription>1–90 days</FieldDescription>
        </Field>
      </div>
      <p>Both modes can incur charges. Request limits don’t cap the cost of each request. Replies remain available internally for retries for up to 24 hours.</p>
      {draft.mode === "agent" && (
        <div className="channel-warning">
          <p>Anyone with this key can run work with the agent’s permissions, spend funds and make external changes.</p>
          <Checkbox isDisabled={disabled} isSelected={draft.accepted} onChange={accepted => edit({ ...draft, accepted })}>
            I authorize this key to run the agent and its tools
          </Checkbox>
        </div>
      )}
      <div className="channel-actions">
        <Button type="submit" size="sm" isDisabled={!valid}>Create API key</Button>
        <Button variant="ghost" type="button" size="sm" isDisabled={disabled} onPress={() => edit(defaultDraft)}>Clear form</Button>
      </div>
    </form>
  )
}
