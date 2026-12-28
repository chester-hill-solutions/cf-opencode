import { useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input, NativeSelect } from "@aboiteau/ui"
import { normalizeAgentName } from "../shared/contracts/agent-name"
import { agentApi } from "./agent-api"
import type { Editor } from "./agent-name"

export type NamePreferences = { model: string; limit: number }
type Policy = NamePreferences & {
  models: { id: string; name: string }[]; used: number; version: number; resetAt: number
}
type Props = { editor: Editor; blocked: boolean }
const endpoint = "/api/agent/name/suggest"

function check(policy: Policy) {
  if (!policy || !Array.isArray(policy.models) || typeof policy.model !== "string" || !Number.isSafeInteger(policy.version)) throw new Error()
  if (!Number.isInteger(policy.limit) || policy.limit < 0 || policy.limit > 10 || !Number.isInteger(policy.used)) throw new Error()
  if (!Number.isFinite(new Date(policy.resetAt).getTime())) throw new Error()
  return policy
}

async function read() {
  return check(await agentApi<Policy>(endpoint, { signal: AbortSignal.timeout(15_000) }))
}

function usePolicy({ draft, edit, run }: Editor) {
  const [policy, setPolicy] = useState<Policy>()
  const [notice, setNotice] = useState("")
  const load = () => run("preferences", async () => {
    setNotice("")
    setPolicy(undefined)
    setPolicy(await read())
  })
  const save = () => run("configure", async () => {
    if (!policy || !draft.policy) return
    setNotice("")
    const body = { model: draft.policy.model, limit: draft.policy.limit, expectedVersion: policy.version }
    setPolicy(check(await agentApi<Policy>(endpoint, { method: "PUT", body })))
    edit({ ...draft, policy: undefined })
    setNotice("Suggestion settings saved. Your agent name hasn’t changed.")
  })
  const request = () => run("suggest", async () => {
    if (!policy || draft.policy) return
    setNotice("")
    try {
      const body = { model: policy.model, expectedVersion: policy.version }
      const result = await agentApi<{ name: string }>(endpoint, { body })
      if (!normalizeAgentName(result?.name)) throw new Error()
      edit({ ...draft, suggestion: result.name })
    } finally {
      try { setPolicy(await read()) }
      catch {
        setPolicy(undefined)
        setNotice("Usage couldn’t be refreshed. Reopen suggestion settings before trying again.")
      }
    }
  })
  return { policy, notice, load, save, request, setNotice }
}

type Controller = ReturnType<typeof usePolicy>
type SettingsProps = Props & { controls: Controller; policy: Policy }

function Models({ policy, blocked, value, change }: {
  policy: Policy; blocked: boolean; value: NamePreferences; change(next: NamePreferences): void
}) {
  const available = policy.models.some(item => item.id === policy.model)
  return <Field>
    <FieldLabel htmlFor="name-model">Name suggestion model</FieldLabel>
    <NativeSelect id="name-model" disabled={blocked || !policy.models.length} value={value.model}
      onChange={e => change({ ...value, model: e.target.value })}>
      {!available && <option value={policy.model} disabled>{policy.model} · Unavailable</option>}
      {policy.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
    </NativeSelect>
    {!available && <FieldDescription>
      The saved model isn’t available. Check the provider connection and refresh, or save another available model.
    </FieldDescription>}
  </Field>
}

function Settings({ editor, controls, policy, blocked }: SettingsProps) {
  const { draft, pending, edit } = editor
  const value = draft.policy ?? policy
  const available = policy.models.some(item => item.id === value.model)
  function change(next: NamePreferences) {
    controls.setNotice("")
    const changed = next.model !== policy.model || next.limit !== policy.limit
    edit({ ...draft, policy: changed ? next : undefined })
  }
  return <>
    <Models policy={policy} value={value} blocked={blocked} change={change} />
    <Field>
      <FieldLabel htmlFor="name-limit">Daily attempts for this agent</FieldLabel>
      <NativeSelect id="name-limit" disabled={blocked} value={value.limit}
        onChange={e => change({ ...value, limit: Number(e.target.value) })}>
        <option value={0}>0 · Off</option>
        {Array.from({ length: 10 }, (_, index) => (
          <option key={index} value={index + 1} disabled={!available && index + 1 > policy.limit}>{index + 1}</option>
        ))}
      </NativeSelect>
      <FieldDescription>Zero turns suggestions off. Save this limit separately from the name.
        {!available && " You can lower the limit while the model is unavailable."}</FieldDescription>
    </Field>
    <div className="agent-name-actions">
      {draft.policy ? <>
        <Button type="button" size="sm" isDisabled={blocked} pending={pending === "configure"} pendingLabel="Saving…"
          onPress={() => void controls.save()}>Save suggestion settings</Button>
        <Button type="button" size="sm" variant="ghost" isDisabled={blocked}
          onPress={() => change(policy)}>Discard suggestion changes</Button>
      </> : <Button type="button" size="sm" variant="outline" isDisabled={blocked}
        onPress={() => void controls.load()}>Refresh suggestion settings</Button>}
    </div>
  </>
}

function Request({ policy, editor, controls, blocked }: SettingsProps) {
  const available = policy.models.some(model => model.id === policy.model)
  const remaining = Math.max(0, policy.limit - policy.used)
  const next = new Date(policy.resetAt)
  return <>
    <p id="suggestion-limit">
      {policy.limit ? remaining + (remaining === 1 ? " attempt left" : " attempts left") : "Suggestions off"} · {policy.used} used today · Saved limit {policy.limit}.{" "}
      Failed or cancelled requests count once submitted. Resets at{" "}
      <time dateTime={next.toISOString()}>{next.toLocaleString("en-CA", { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" })} UTC</time>.
    </p>
    <div>
      <Button type="button" size="sm" isDisabled={blocked || !remaining || !available || !!editor.draft.policy}
        aria-describedby="suggestion-cost suggestion-limit" pending={editor.pending === "suggest"}
        pendingLabel="Suggesting…" onPress={() => void controls.request()}>
        {editor.draft.suggestion === null ? "Suggest a name" : "Regenerate"}
      </Button>
    </div>
  </>
}

function Preview({ editor, blocked }: Props) {
  const { draft, edit } = editor
  const preview = draft.suggestion
  if (preview === null) return null
  return <>
    <Field>
      <FieldLabel htmlFor="suggested-name">Suggested name</FieldLabel>
      <Input id="suggested-name" autoComplete="off" disabled={blocked} value={preview}
        onChange={event => edit({ ...draft, suggestion: event.target.value })} />
      <FieldDescription>Use this suggestion to replace your draft, then save the name.</FieldDescription>
    </Field>
    <div className="agent-name-actions">
      <Button type="button" size="sm" isDisabled={blocked || !normalizeAgentName(preview)}
        onPress={() => edit({ ...draft, name: preview.trim(), suggestion: null })}>Use suggestion</Button>
      <Button type="button" size="sm" variant="ghost" isDisabled={blocked}
        onPress={() => edit({ ...draft, suggestion: null })}>Cancel suggestion</Button>
    </div>
  </>
}

export function NameSuggestions(props: Props) {
  const controls = usePolicy(props.editor)
  const { policy, notice, load } = controls
  return <div className="agent-suggestion">
    <p id="suggestion-cost">
      Suggestions use the agent owner’s connected OpenAI API key. <strong>OpenAI may bill requests separately.</strong>{" "}
      Workspace budgets don’t limit them, and workspace spend totals exclude them. No workspace data is sent.
    </p>
    {notice && <p role="status">{notice}</p>}
    {policy ? <>
      <Settings {...props} controls={controls} policy={policy} />
      <Request {...props} controls={controls} policy={policy} />
    </> : <div>
      <Button type="button" size="sm" variant="outline" isDisabled={props.blocked}
        pending={props.editor.pending === "preferences"} pendingLabel="Checking…" onPress={() => void load()}>
        Open name suggestions
      </Button>
    </div>}
    <Preview {...props} />
  </div>
}
