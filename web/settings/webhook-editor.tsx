import { useEffect, useRef, useState } from "react"
import { Button, Checkbox, Field, FieldLabel, Input } from "@aboiteau/ui"
import type { AutomationWebhook } from "../../src/workspace-automation"
import { ApiError } from "../shared/api"
import { accessDenied, type Schedule } from "./automation-data"
import { focusHeading } from "./schedule-editor"
import { changeHook, hookFields, hookProblem, type HookPreview } from "./webhook-data"
import { HookEndpoint, HookHistory, HookSecret } from "./webhook-details"

type Props = { item: Schedule; scope: string; initial: AutomationWebhook | null; disabled: boolean; close(): void }
type Change = Parameters<typeof changeHook>[3]
type Confirm = "rotate" | "revoke"

function failure(cause: unknown) {
  if (accessDenied(cause)) return "Access changed. Sign in again to check your workspace permissions."
  if (cause instanceof ApiError && cause.status === 409) return "The automation or webhook changed. Copy your edits, then close and refresh automations."
  return "Couldn’t verify the result. Close and reopen the webhook to check its status. If the secret was lost, rotate it."
}

function useHookEditor({ item, initial, scope }: Props) {
  const [hook, setHook] = useState(initial)
  const [secret, setSecret] = useState("")
  const [confirm, setConfirm] = useState<Confirm>()
  const [preview, setPreview] = useState<HookPreview>()
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [action, setAction] = useState<Change["action"]>()
  /**
   * @effect Clear one-time credentials when the page leaves the foreground for history.
   * @effect-deps The mounted editor owns the listener and its stable state setter.
   * @effect-side-effects Subscribe to pagehide and detach on unmount.
   * @effect-why-not-loader History restoration can reuse an existing document.
   */
  useEffect(() => {
    function clear() { setSecret("") }
    window.addEventListener("pagehide", clear)
    return () => window.removeEventListener("pagehide", clear)
  }, [])
  const active = useRef(false)
  async function send(change: Change) {
    if (active.current) return
    active.current = true
    setAction(change.action)
    setPreview(undefined)
    setError("")
    setNotice("")
    try {
      const result = await changeHook(item, scope, hook, change)
      setHook(result.webhook)
      setSecret(result.secret ?? "")
      setPreview(result.preview)
      setNotice(messages[change.action])
      setConfirm(undefined)
    } catch (cause) {
      if (accessDenied(cause)) setHook(null)
      setError(failure(cause))
    } finally {
      setAction(undefined)
      active.current = false
    }
  }
  return { hook, secret, confirm, preview, error, notice, pending: !!action, send, setSecret, setConfirm, setPreview }
}

type Editor = ReturnType<typeof useHookEditor>
const messages = {
  create: "Webhook created.", update: "Webhook saved.", rotate: "URL and signing secret replaced.",
  revoke: "Webhook revoked. The previous URL and signing secret no longer work.", test: "Sample tested. No task was started.",
}

function ConfirmChange({ editor, action }: { editor: Editor; action: Confirm }) {
  const rotate = action === "rotate"
  return <>
    <h5 tabIndex={-1} ref={focusHeading}>{rotate ? "Replace URL and secret?" : "Revoke webhook?"}</h5>
    <p>The current URL and secret will stop working immediately. {rotate
      ? "Update your sender with both new values."
      : "The schedule, Run now and work already accepted are unaffected."}</p>
    <div className="agent-automation-actions">
      <Button variant="outline" onPress={() => editor.setConfirm(undefined)}>Cancel</Button>
      <Button variant="destructive" onPress={() => void editor.send({ action })}>
        {rotate ? "Confirm rotation" : "Confirm revocation"}
      </Button>
    </div>
  </>
}

function TestHook({ editor, hook }: { editor: Editor; hook: AutomationWebhook }) {
  const [event, setEvent] = useState(hook.event)
  const sample = { ...Object.fromEntries(hook.fields.map(name => [name, "example"])), event }
  const preview = editor.preview
  return <>
    <h5>Test saved filter</h5>
    <p>Check a sample against the saved mapping without starting a run. This doesn’t test delivery or signatures.</p>
    <Field>
      <FieldLabel htmlFor="hook-sample">Sample event</FieldLabel>
      <Input id="hook-sample" value={event} autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={64}
        onChange={e => { setEvent(e.target.value); editor.setPreview(undefined) }} />
    </Field>
    <code>{JSON.stringify(sample)}</code>
    <div><Button variant="outline" isDisabled={!!hookProblem({ ...hook, event })}
      onPress={() => void editor.send({ action: "test", sample })}>Test without running</Button></div>
    {preview && <p role="status">{preview.matched
      ? <>Event matched. Mapped values <code>{JSON.stringify(preview.data)}</code></>
      : "Event did not match. This delivery would be skipped."}</p>}
  </>
}

function useFields(hook: AutomationWebhook | null) {
  const [enabled, setEnabled] = useState(hook?.enabled ?? false)
  const [event, setEvent] = useState(hook?.event ?? "")
  const [names, setNames] = useState(hook?.fields.join(", ") ?? "")
  const draft = hookFields(enabled, event, names)
  const problem = hookProblem(draft)
  return { enabled, setEnabled, event, setEvent, names, setNames, draft, problem }
}

function unsaved(hook: AutomationWebhook | null, draft: ReturnType<typeof hookFields>) {
  return !hook || hook.enabled !== draft.enabled || hook.event !== draft.event || hook.fields.join(",") !== draft.fields.join(",")
}

function HookForm({ editor }: { editor: Editor }) {
  const { hook } = editor
  const { enabled, setEnabled, event, setEvent, names, setNames, draft, problem } = useFields(hook)
  const dirty = unsaved(hook, draft)
  return <>
    <Checkbox isSelected={enabled} onChange={setEnabled}>Accept webhook deliveries</Checkbox>
    <Field>
      <FieldLabel htmlFor="hook-event">Exact event name</FieldLabel>
      <Input id="hook-event" value={event} onChange={e => setEvent(e.target.value)} maxLength={64} autoComplete="off"
        autoCapitalize="none" spellCheck={false} placeholder="release.published" />
      <p>Match the top-level JSON <code>event</code> exactly, including capitalization.</p>
    </Field>
    <Field>
      <FieldLabel htmlFor="hook-fields">Fields to send to the agent (optional)</FieldLabel>
      <Input id="hook-fields" value={names} onChange={e => setNames(e.target.value)} autoComplete="off" autoCapitalize="none"
        spellCheck={false} placeholder="version, project" maxLength={400} />
      <p>Choose up to eight comma-separated names for top-level scalar values. Strings can be up to 1,024 characters.
        Only use trusted senders. Never include secrets.</p>
    </Field>
    {problem && event && <p role="alert">{problem}</p>}
    <div className="agent-automation-actions">
      <Button isDisabled={!dirty || !!problem} onPress={() => void editor.send({ action: hook ? "update" : "create", ...draft })}>
        {hook ? "Save webhook" : "Create webhook"}
      </Button>
      {hook && <>
        <Button variant="outline" isDisabled={dirty} onPress={() => editor.setConfirm("rotate")}>Rotate URL and secret</Button>
        <Button variant="destructive" isDisabled={dirty} onPress={() => editor.setConfirm("revoke")}>Revoke webhook</Button>
      </>}
    </div>
    {hook && !dirty && <TestHook editor={editor} hook={hook} />}
  </>
}

function HookBody({ editor }: { editor: Editor }) {
  if (editor.secret) return <HookSecret value={editor.secret} clear={() => editor.setSecret("")} />
  if (editor.confirm) return <ConfirmChange editor={editor} action={editor.confirm} />
  return <HookForm key={editor.hook?.version} editor={editor} />
}

export function WebhookEditor(props: Props) {
  const editor = useHookEditor(props)
  const { hook, pending, secret, confirm, error, notice } = editor
  const paused = !props.item.status.rule?.enabled
  return <div className="agent-automation-edit webhook-editor">
    <h4 ref={focusHeading} tabIndex={-1}>Webhook trigger</h4>
    <p>Signed events can start the saved task and use the agent’s budget. Pausing the automation stops both scheduled and webhook triggers.</p>
    {hook && <>
      <strong>{paused ? "Automation paused" : hook.enabled ? "Webhook on" : "Webhook off"}</strong>
      <HookEndpoint key={hook.version} hook={hook} />
    </>}
    {error && <p role="alert">{error}</p>}
    <p role="status">{pending ? "Checking…" : notice}</p>
    <div className="agent-automation-edit" inert={props.disabled || pending}>
      <HookBody editor={editor} />
      {!secret && !confirm && <div><Button variant="ghost" onPress={props.close}>Close webhook</Button></div>}
    </div>
    <HookHistory item={props.item} />
  </div>
}
