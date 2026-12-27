import { useRef, useState } from "react"
import { Button, Field, FieldDescription, FieldLabel, Input } from "@aboiteau/ui"
import { MAX_AGENT_NAME_LENGTH, normalizeAgentName } from "../shared/contracts/agent-name"
import { notifyTabs, sameBinding, scopeKey } from "../shared/agent-scope"
import { ApiError } from "../shared/api"
import { refreshSession, useSession, type BrowserAgent } from "../shared/session"
import { NameSuggestions, type NamePreferences } from "./name-suggestions"
import { agentApi } from "./agent-api"

type Props = { disabled: boolean; onDirtyChange(dirty: boolean): void }
type NameInfo = { name: string; canRename: boolean; suggestionAvailable: boolean }
type Operation = "load" | "save" | "suggest" | "preferences" | "configure"
type Draft = { name: string; suggestion: string | null; policy?: NamePreferences }
const endpoint = "/api/agent/name"

function readInfo(value: NameInfo) {
  if (typeof value?.name !== "string" || typeof value.canRename !== "boolean" ||
    typeof value.suggestionAvailable !== "boolean") throw new Error("Invalid agent name response")
  return value
}

function failure(operation: Operation, cause: unknown) {
  if (cause instanceof ApiError) {
    switch (cause.status) {
      case 401: return "Your session expired. Sign in again."
      case 403: return "You don’t have permission to change this agent’s name."
      case 409: return operation === "save" ? "The name changed elsewhere. Copy your draft, cancel and reopen Rename agent to see the latest name."
        : "Suggestion settings changed. Discard any unsaved suggestion settings and refresh to see the latest values."
      case 429: return "This agent reached its daily limit. Enter a name or try again after midnight UTC."
    }
  }
  return fallback(operation)
}

function fallback(operation: Operation) {
  if (operation === "preferences") return "Can’t load suggestion settings. Try again or enter a name yourself."
  if (operation === "configure") return "Can’t confirm your suggestion settings. Check the saved limits before requesting a name."
  if (operation === "suggest") return "Couldn’t suggest a name. Try again or enter one yourself."
  if (operation === "load") return "Couldn’t load the current name. Try Rename agent again."
  return "Couldn’t confirm the save. Your draft is still here. Check the current name before retrying."
}

function useAgentName(onDirtyChange: Props["onDirtyChange"]) {
  const [info, setInfo] = useState<NameInfo>()
  const [draft, setDraft] = useState<Draft>({ name: "", suggestion: null })
  const [pending, setPending] = useState<Operation>()
  const [feedback, setFeedback] = useState<{ kind: "saved" } | { kind: "error"; message: string }>()
  const lock = useRef(false)

  function edit(next: Draft) {
    setDraft(next)
    setFeedback(undefined)
    onDirtyChange(next.name !== info?.name || next.suggestion !== null || !!next.policy)
  }

  function close() {
    setInfo(undefined)
    setFeedback(undefined)
    onDirtyChange(false)
  }

  async function run(operation: Operation, task: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setPending(operation)
    setFeedback(undefined)
    try {
      await task()
    } catch (cause) {
      setFeedback({ kind: "error", message: failure(operation, cause) })
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }

  const open = () => run("load", async () => {
    const current = readInfo(await agentApi<NameInfo>(endpoint))
    setDraft({ name: current.name, suggestion: null })
    setInfo(current)
  })

  const save = () => run("save", async () => {
    const name = normalizeAgentName(draft.name)
    if (!info?.canRename || !name || draft.suggestion !== null || draft.policy) return
    const body = { name, expectedName: info.name }
    const result = readInfo(await agentApi<NameInfo>(endpoint, { method: "PUT", body }))
    if (result.name !== body.name) throw new Error("Unexpected saved name")
    notifyTabs()
    await refreshSession(true)
    close()
    setFeedback({ kind: "saved" })
  })

  return { info, draft, pending, feedback, edit, open, close, run, save }
}

export type Editor = ReturnType<typeof useAgentName>

function Rename({ editor, info, disabled }: { editor: Editor; info: NameInfo; disabled: boolean }) {
  const { draft, edit, pending, save, close } = editor
  const blocked = disabled || !!pending
  const name = normalizeAgentName(draft.name)
  const canSave = !blocked && !!name && name !== info.name && draft.suggestion === null && !draft.policy
  return (
    <form className="agent-name-form" onSubmit={event => { event.preventDefault(); if (canSave) void save() }}>
      <Field>
        <FieldLabel htmlFor="agent-name">Agent name</FieldLabel>
        <Input id="agent-name" autoComplete="off" disabled={blocked} value={draft.name} aria-invalid={!name} aria-describedby="agent-name-hint"
          onChange={event => edit({ ...draft, name: event.target.value })} />
        <FieldDescription id="agent-name-hint">
          Use 1–{MAX_AGENT_NAME_LENGTH} characters with at least one letter, number or emoji. The agent ID stays the same. Typing a name is free.
        </FieldDescription>
      </Field>
      {info.suggestionAvailable ? <NameSuggestions editor={editor} blocked={blocked} /> :
        <p>Suggestions require a supported OpenAI key. You can always enter a name yourself.</p>}
      <div className="agent-name-actions">
        <Button type="submit" size="sm" pending={pending === "save"} pendingLabel="Saving…" isDisabled={!canSave}>Save name</Button>
        <Button type="button" variant="ghost" size="sm" onPress={close} isDisabled={!!pending}>Cancel</Button>
      </div>
    </form>
  )
}

function NamePanel({ agent, disabled, onDirtyChange }: Props & { agent: BrowserAgent }) {
  const editor = useAgentName(onDirtyChange)
  const { info, pending, feedback } = editor
  return (
    <div className="agent-name">
      <div className="agent-name-heading">
        <div>
          <h3>{info?.name ?? agent.name}</h3>
          <p>{agent.slack || !agent.personal ? "This name is shared by everyone who uses this agent." : "Your personal agent"}</p>
        </div>
        {!info && (
          <Button type="button" size="sm" variant="outline" isDisabled={disabled || !!pending} onPress={() => void editor.open()}
            pending={pending === "load"} pendingLabel="Loading…">Rename agent</Button>
        )}
      </div>
      {info && <NameAccess info={info} disabled={disabled} editor={editor} />}
      {feedback && (feedback.kind === "error" ? <p role="alert">{feedback.message}</p> : <p role="status">Agent name saved.</p>)}
    </div>
  )
}

function NameAccess(props: Parameters<typeof Rename>[0]) {
  if (!props.info.canRename) return <p role="status">This agent’s name is read-only for your account. You can still manage its automations.</p>
  return <Rename {...props} />
}

export function AgentName(props: Props) {
  const state = useSession()
  if (state.status !== "signed-in" || !state.session.agentScope) return null
  const agent = state.session.agents?.find(item => sameBinding(state.session, item))
  if (!agent) return null
  return <NamePanel key={scopeKey(state.session)} agent={agent} {...props} />
}
