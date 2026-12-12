import { useReducer, useRef, useState } from "react"
import { Button, Checkbox } from "@aboiteau/ui"
import type { SlackAccessView, SlackPolicy } from "../../src/slack-policy"
import { ApiError } from "../shared/api"
import { agentApi } from "./agent-api"
import { coverage, slackEdited, slackIssue, slackSelection, type EditableView } from "./slack-draft"
import { SlackEditor } from "./slack-editor"

const path = "/api/agent/slack-access"
type Props = { disabled: boolean; onDirtyChange(value: boolean): void }
type Stage = "view" | "edit" | "review" | "save" | "conflict"

function Audience({ policy }: { policy: SlackPolicy }) {
  if (policy.mode === "disabled") return <>Off</>
  if (policy.mode === "members") return <>All eligible Slack members</>
  return <>Selected Slack members · {policy.userIDs.join(", ")}</>
}

function Summary({ view, draft, title }: { view: EditableView; draft: SlackPolicy; title: string }) {
  const policy = slackSelection(view, draft)
  const { channels, direct } = coverage(view, policy)
  return (
    <div className="slack-summary">
      <strong>{title}</strong>
      <p><Audience policy={policy} /></p>
      {policy.mode !== "disabled" && (
        <>
          <p>Selected · {policy.channelIDs.join(", ") || "None"}</p>
          <p>After operator limits · {channels} channels and {direct} direct messages eligible</p>
          {channels + direct === 0 && <p className="policy-caution">No Slack conversations can send work or approvals.</p>}
        </>
      )}
    </div>
  )
}

function Constraints({ view }: { view: EditableView }) {
  return (
    <>
      <p>Slack team <code>{view.teamID}</code> · {view.role === "owner" ? "Workspace owner" : "Workspace administrator"}</p>
      <p>Slack messages and replies must come from linked conversations and meet the operator’s access limits.
        Approval buttons also require verified membership in the original Slack conversation.</p>
      {view.userLimit && <p>The operator further restricts eligible people. Adding a Slack ID cannot override this.</p>}
      {!view.teamAllowed && <p>The operator blocks this Slack team.</p>}
      {!view.configured && <p>Newly linked channels currently inherit access. After the first save, only selected channels can participate.</p>}
      <p>Changes affect new Slack requests and responses. They don’t change workspace membership, cancel accepted tasks or stop scheduled notifications.</p>
    </>
  )
}

function Review({ view, draft, disabled, save, back, saving }: {
  view: EditableView; draft: SlackPolicy; disabled: boolean; save(): void; back(): void; saving: boolean
}) {
  const [confirmed, setConfirmed] = useState(false)
  return (
    <div className="slack-review">
      <Summary view={view} draft={draft} title="After saving" />
      <p className="policy-caution">Excluded people may lose the ability to respond to pending approvals.
        Workspace owners and administrators can restore access from Settings.</p>
      <Checkbox isSelected={confirmed} onChange={setConfirmed} isDisabled={disabled}>I’ve reviewed who can start work and approve requests</Checkbox>
      <div className="slack-access-actions">
        <Button isDisabled={disabled || !confirmed} pending={saving} pendingLabel="Saving…" onPress={save}>Save Slack access</Button>
        <Button variant="outline" isDisabled={disabled} onPress={back}>Back to editing</Button>
      </div>
    </div>
  )
}

const stages: Record<Stage, Stage[]> = {
  view: ["edit"], edit: ["view", "review"], review: ["edit", "save"],
  save: ["view", "edit", "conflict"], conflict: [],
}
function nextStage(stage: Stage, next: Stage) {
  return stages[stage].includes(next) ? next : stage
}

function useSlackPolicy(initial: EditableView, onDirtyChange: Props["onDirtyChange"], reload: () => void) {
  const [view, setView] = useState(initial)
  const [draft, setDraft] = useState(initial.policy)
  const [stage, setStage] = useReducer(nextStage, "view")
  const [message, setMessage] = useState("")
  const [unadded, setUnadded] = useState(false)
  const submitting = useRef(false)
  function edit() {
    setStage("edit")
    setMessage("")
    onDirtyChange(true)
  }
  function reset(next: EditableView) {
    setView(next)
    setDraft(next.policy)
    setMessage("")
    setStage("view")
    setUnadded(false)
    onDirtyChange(false)
  }
  async function save() {
    if (submitting.current || stage !== "review" || slackIssue(view, draft)) return
    submitting.current = true
    setStage("save")
    setMessage("")
    try {
      const body = { expectedRevision: view.revision, policy: slackSelection(view, draft) }
      const next = await agentApi<SlackAccessView>(path, { method: "PUT", body })
      if (!("policy" in next)) return reload()
      reset(next)
      setMessage("Slack access saved.")
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) return reload()
      if (cause instanceof ApiError && cause.status === 409) {
        setStage("conflict")
        setMessage("Slack access or linked channels changed. Review your draft before discarding and reloading.")
      } else {
        setStage("edit")
        setMessage("Couldn’t confirm the change. Your draft is still here. Review the selections and try again.")
      }
    } finally { submitting.current = false }
  }
  return { view, draft, stage, message, unadded, edit, save, setDraft, setUnadded,
    review: () => setStage("review"), cancel: () => reset(view) }
}

function Edit({ model, disabled }: { model: ReturnType<typeof useSlackPolicy>; disabled: boolean }) {
  const { view, draft, review, cancel } = model
  const issue = model.unadded ? "Add or clear the Slack member ID before reviewing." : slackIssue(view, draft)
  return (
    <>
      <SlackEditor view={view} draft={draft} update={model.setDraft} disabled={disabled} onPendingMemberChange={model.setUnadded} />
      {issue && <p role="alert">{issue}</p>}
      <div className="slack-access-actions">
        <Button isDisabled={disabled || !!issue || (view.configured && !slackEdited(view, draft))} onPress={review}>Review changes</Button>
        <Button variant="ghost" isDisabled={disabled} onPress={cancel}>Discard Slack edits</Button>
      </div>
    </>
  )
}

function PolicyEditor({ initial, disabled, onDirtyChange, reload }: Props & { initial: EditableView; reload(): void }) {
  const model = useSlackPolicy(initial, onDirtyChange, reload)
  const { view, draft, stage, message, edit, save } = model
  return (
    <>
      <Constraints view={view} />
      <Summary view={view} draft={view.policy} title={view.configured ? "Saved access" : "Inherited access"} />
      {message && <p role={stage === "view" ? "status" : "alert"}>{message}</p>}
      {stage === "view" && (
        <div className="slack-access-actions">
          <Button variant="outline" isDisabled={disabled} onPress={edit}>Edit Slack access</Button>
          <Button variant="ghost" isDisabled={disabled} onPress={reload}>Refresh Slack access</Button>
        </div>
      )}
      {stage === "edit" && <Edit model={model} disabled={disabled} />}
      {(stage === "review" || stage === "save") && <Review view={view} draft={draft} save={() => void save()}
        saving={stage === "save"} back={edit} disabled={disabled || stage === "save"} />}
      {stage === "conflict" && (
        <>
          <Summary view={view} draft={draft} title="Unsaved draft" />
          <Button variant="outline" isDisabled={disabled} onPress={reload}>Discard and reload Slack access</Button>
        </>
      )}
    </>
  )
}

type LoadState = "idle" | "loading" | "error" | "ready"
function loadStage(stage: LoadState, next: LoadState) {
  return stage === "loading" || next === "loading" ? next : stage
}

function useSlackAccess(onDirtyChange: Props["onDirtyChange"]) {
  const [view, setView] = useState<SlackAccessView>()
  const [status, setStatus] = useReducer(loadStage, "idle")
  async function load() {
    onDirtyChange(false)
    setView(undefined)
    setStatus("loading")
    try {
      const next = await agentApi<SlackAccessView>(path, { signal: AbortSignal.timeout(15_000) })
      setView(next)
      setStatus("ready")
    } catch { setStatus("error") }
  }
  return { view, status, load: () => void load() }
}

export function SlackAccess(props: Props) {
  const { view, status, load } = useSlackAccess(props.onDirtyChange)
  const role = view?.role
  return (
    <div className="slack-access">
      <h3>Slack</h3>
      {status === "error" && <p role="alert">Couldn’t check Slack access for this agent.</p>}
      {!view && <div className="slack-access-actions">
        <Button variant="outline" isDisabled={props.disabled || status === "loading"} onPress={load}
          pending={status === "loading"} pendingLabel="Checking…">{status === "error" ? "Retry Slack access" : "Check Slack access"}</Button>
      </div>}
      {role === "unlinked" && <p>No Slack team is connected to this agent. You can still use Work in your browser.</p>}
      {role === "restricted" && <p>Only workspace owners or administrators can manage this agent’s Slack access.</p>}
      {view && "policy" in view && <PolicyEditor initial={view} reload={load} {...props} />}
    </div>
  )
}
