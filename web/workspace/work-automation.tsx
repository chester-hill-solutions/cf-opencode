import { activeAgent } from "../shared/agent-scope"
import { useSession } from "../shared/session"
import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import { Button, FieldError, LinkButton, Status } from "@aboiteau/ui"
import type { DailyScheduleRule } from "../../src/automation-schedule"
import { defaults, executionLabel, reasonText, settings, ScheduleSummary, PreviewTimes, type Preview, scheduleUpdate, type Edit } from "./automation-settings"
import type { AutomationDraft, AutomationRun, AutomationStatus } from "../../src/workspace-automation"
import { automationReasonAdvice } from "../shared/contracts/automation-delivery"
import { dateTime, errorMessage, previewAutomation, readAutomation, saveAutomation } from "./work-data"
import { useAutomationRunRecovery, type ManualRunAction } from "./work-automation-run"
import { WorkAutomationEditor } from "./work-automation-editor"
import { WorkSlackDestination } from "./work-slack-destination"
import { useWorkPoll } from "./work-poll"

interface WorkAutomationProps {
  token: string
  conversation: string
  recoveryScope: string | null
  onSaved(): void
  onWorkChanged(): void
  onViewTurn(turnID: string): void
}

type Action = "save" | "toggle" | "preview" | ManualRunAction

const runStatus: Record<AutomationRun["status"], string> = {
  queued: "Admission accepted", skipped: "Admission skipped", blocked: "Admission blocked",
}

function TurnHistoryAction({ run, onViewTurn }: { run: AutomationRun; onViewTurn(turnID: string): void }) {
  if (!run.turnID) return null
  if (run.turnHistoryPath) return <LinkButton size="sm" variant="outline" href={run.turnHistoryPath}>View turn</LinkButton>
  if (run.executionState === "unknown") return null
  return <Button size="sm" variant="outline" onPress={() => onViewTurn(run.turnID ?? "")}>View turn</Button>
}

function deliveryText(run: AutomationRun): string | null {
  if (run.slackDelivery === "pending") return "Slack delivery pending."
  if (run.slackDelivery === "delivered") return "Delivered to Slack."
  if (run.slackDelivery === "blocked") {
    const advice = automationReasonAdvice[run.slackDeliveryReason ?? ""]
    return "Slack delivery blocked. " + (advice?.next ?? "Open this run in Work for details.")
  }
  return null
}

function useAutomationRead(
  { token, conversation, onWorkChanged }: WorkAutomationProps,
  open: boolean,
  writing: boolean,
  generation: RefObject<number>,
) {
  const [status, setStatus] = useState<AutomationStatus | null>(null)
  const [loadError, setLoadError] = useState("")
  const [revision, setRevision] = useState(0)
  const observedTurn = useRef<string | null>(null)
  const refresh = useCallback(() => setRevision((current) => current + 1), [])

  const acceptStatus = useCallback((next: AutomationStatus) => {
    setStatus(next)
    setLoadError("")
    const newest = next.runs.find((run) => run.turnID)?.turnID ?? null
    if (newest && newest !== observedTurn.current) onWorkChanged()
    observedTurn.current = newest
  }, [onWorkChanged])

  const poll = useCallback(async (signal: AbortSignal) => {
    const readGeneration = generation.current
    try {
      const next = await readAutomation(token, conversation, signal)
      if (!signal.aborted && generation.current === readGeneration) acceptStatus(next)
    } catch (cause) {
      if (!signal.aborted && generation.current === readGeneration) setLoadError(errorMessage(cause))
    }
  }, [token, conversation, acceptStatus, generation])
  useWorkPoll(open && !writing, poll, revision)

  return { status, loadError, acceptStatus, refresh }
}

function RunHistory({ runs, onViewTurn }: { runs: AutomationRun[]; onViewTurn(turnID: string): void }) {
  const [limit, setLimit] = useState(10)
  return (
    <section className="automation-history" aria-label="Run history">
      <h3 className="m-0 text-sm font-semibold">Run history</h3>
      {!runs.length && <p className="connection-note">No runs recorded yet.</p>}
      {runs.length > 0 && (
        <ul className="work-turns">
          {runs.slice(0, limit).map((run) => (
            <li key={run.runID} className="work-turn">
              <div className="work-turn-meta">
                <Status>{runStatus[run.status]}</Status>
                {executionLabel(run) && <Status>{executionLabel(run)}</Status>}
                <span>{{ scheduled: "Scheduled", manual: "Run now", webhook: "Webhook" }[run.trigger]}</span>
                <time dateTime={new Date(run.dueAt ?? run.at).toISOString()}>{dateTime(run.dueAt ?? run.at)}</time>
                <TurnHistoryAction run={run} onViewTurn={onViewTurn} />
              </div>
              {run.status !== "queued" && <p className="connection-note">{reasonText(run)}</p>}
              {deliveryText(run) && <p className="connection-note">{deliveryText(run)}</p>}
            </li>
          ))}
        </ul>
      )}
      {runs.length > limit && <Button size="sm" variant="outline" onPress={() => setLimit(limit + 10)}>Show more runs</Button>}
    </section>
  )
}

function scheduleIdentity(status: AutomationStatus | null) {
  return { ruleID: status?.rule?.ruleID ?? null, revision: status?.rule?.revision ?? null }
}

function useScheduleDraft(status: AutomationStatus | null) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const [emptyDraft] = useState(defaults)
  const rule = status?.rule
  const scope = status?.scope
  const { ruleID, revision } = scheduleIdentity(status)
  const draft = edit?.draft ?? (rule ? settings(rule) : emptyDraft)
  const input = edit ?? (scope ? { draft, ruleID, revision, scope } : null)

  function change(next: AutomationDraft) {
    if (scope) setEdit((current) => ({ ...(current ?? { ruleID, revision, scope }), draft: next }))
  }

  function rebase(previous: number, next: DailyScheduleRule | null) {
    setEdit((current) => current?.revision === previous && next && current.ruleID === next.ruleID ? { ...current, revision: next.revision } : current)
  }

  return { input, hasEdits: edit !== null, draft, change, rebase, reset: () => setEdit(null) }
}

function runNotice(run: AutomationRun, action: "run" | "check" | "retry") {
  if (action !== "run") {
    const when = Number.isFinite(run.at) ? " on " + dateTime(run.at).replace(/\.$/, "") : ""
    const outcome = run.status === "queued" ? "Run accepted" + when + "." : runStatus[run.status] + when + ". " + reasonText(run)
    return "Previous request confirmed. " + outcome
  }
  if (run.status === "queued") return "Run accepted. Turn progress will refresh in Automations."
  return runStatus[run.status] + ". " + reasonText(run)
}

function useAutomationActions(props: WorkAutomationProps, open: boolean) {
  const { token, conversation, onSaved } = props
  const [pending, setPending] = useState<Action | null>(null)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const [preview, setPreview] = useState<Preview | null>(null)
  const active = useRef(false)
  const [recoveredRun, setRecoveredRun] = useState<AutomationRun | null>(null)
  const generation = useRef(0)
  const read = useAutomationRead(props, open, pending !== null, generation)
  const { status, acceptStatus } = read
  const [slackEdit, setSlackEdit] = useState<boolean | null>(null)
  const slackDelivery = slackEdit ?? status?.slackDelivery ?? false
  const schedule = useScheduleDraft(status)

  async function perform(action: Action, operation: () => Promise<void>) {
    if (active.current) return
    active.current = true
    generation.current++
    setPending(action)
    setRecoveredRun(null)
    setNotice("")
    setError("")
    try { await operation() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { active.current = false; setPending(null) }
  }

  const save = () => perform("save", async () => {
    if (!schedule.input) return
    const next = await saveAutomation(token, conversation, scheduleUpdate(schedule.input, status?.rule?.enabled ?? true, slackDelivery, status?.slackDestination?.url))
    acceptStatus(next)
    setSlackEdit(null)
    schedule.reset()
    setPreview(null)
    setNotice("Schedule saved.")
    onSaved()
  })

  const toggle = () => perform("toggle", async () => {
    if (!status?.rule || !status.scope) return
    const { rule, scope } = status
    const next = await saveAutomation(token, conversation, scheduleUpdate({ draft: settings(rule), ruleID: rule.ruleID, revision: rule.revision, scope }, !rule.enabled, slackDelivery, status.slackDestination?.url))
    acceptStatus(next)
    schedule.rebase(rule.revision, next.rule)
    setNotice(next.rule?.enabled ? "Automation enabled." : "Automation paused.")
  })

  const showPreview = () => perform("preview", async () => {
    setPreview(await previewAutomation(token, conversation, schedule.draft))
  })

  const recovery = useAutomationRunRecovery(props, status, {
    perform,
    reportNotice: setNotice,
    reportRun(run, action) {
      read.refresh()
      if (action === "run" && status) acceptStatus({ ...status, runs: [run, ...status.runs.filter((item) => item.runID !== run.runID)] })
      else setRecoveredRun(run)
      setNotice(runNotice(run, action))
    },
  })

  function clearDraftFeedback() { setPreview(null); setError("") }

  return { ...read, draft: schedule.draft, hasEdits: schedule.hasEdits, pending, notice, error, preview, save, toggle, showPreview, recovery, recoveredRun, slackDelivery,
    setSlackDelivery: (value: boolean) => setSlackEdit(value),
    change: (next: AutomationDraft) => { schedule.change(next); clearDraftFeedback() },
    reset: () => { schedule.reset(); clearDraftFeedback() },
  }
}

type AutomationActions = ReturnType<typeof useAutomationActions>

function RunControls({ rule, actions }: { rule: DailyScheduleRule | null; actions: AutomationActions }) {
  const { recovery, pending, loadError } = actions
  if (recovery.attempt) return <RecoveryControls actions={actions} />
  return (
    <div className="work-actions">
      {rule && <Button variant="outline" isDisabled={pending !== null || !!loadError || !recovery.available} pending={pending === "run"}
        pendingLabel="Queueing…" onPress={() => void recovery.run()}>Run now</Button>}
      {recovery.error && <p role="alert" className="field-error">{recovery.error}</p>}
      {actions.hasEdits && <span className="connection-note">Save your edits to run the updated task.</span>}
    </div>
  )
}

function RecoveryControls({ actions }: { actions: AutomationActions }) {
  const { recovery, pending, loadError } = actions
  const disabled = pending !== null
  return (
    <section aria-label="Previous run recovery">
      <p className="connection-note">Work could not confirm the previous run. Check its status to recover the original result.</p>
      <div className="work-actions">
        <Button variant="outline" isDisabled={disabled} pending={pending === "check"}
          pendingLabel="Checking…" onPress={() => void recovery.check()}>Check previous run</Button>
        {recovery.canRetry && <Button variant="outline" isDisabled={disabled || !!loadError} pending={pending === "retry"}
          pendingLabel="Retrying…" onPress={() => void recovery.retry()}>Retry this run</Button>}
        <Button variant="outline" isDisabled={disabled} onPress={() => void recovery.dismiss()}>Forget saved request</Button>
      </div>
      <p className="connection-note">Forgetting the request clears this tab’s recovery record. Starting another run could repeat work.</p>
    </section>
  )
}

function SavedSchedule({ status, actions }: { status: AutomationStatus; actions: AutomationActions }) {
  if (!status.scope || !status.rule) return null
  return (
    <>
      <ScheduleSummary rule={status.rule} nextRun={status.nextRun} />
      <div className="work-actions">
        <Button variant="outline" isDisabled={actions.pending !== null} pending={actions.pending === "toggle"} pendingLabel="Updating…" onPress={() => void actions.toggle()}>
          {status.rule.enabled ? "Pause automation" : "Enable automation"}
        </Button>
      </div>
    </>
  )
}

function AutomationLoadError({ message, onRefresh }: { message: string; onRefresh(): void }) {
  return (
    <div className="work-actions">
      <p role="alert" className="field-error">{message}</p>
      <Button size="sm" variant="outline" onPress={onRefresh}>Refresh automations</Button>
    </div>
  )
}

function AutomationNotice({ preview, notice, timeZone }: { preview: Preview | null; notice: string; timeZone: string }) {
  if (preview) return <PreviewTimes preview={preview} timeZone={timeZone} />
  return notice ? <p role="status" className="connection-note">{notice}</p> : null
}

function RecoveredRun({ run, notice, onViewTurn }: { run: AutomationRun; notice: string; onViewTurn(turnID: string): void }) {
  const result = useRef<HTMLParagraphElement>(null)
  /**
   * @effect Move focus to the confirmed result when its activated recovery control disappears.
   * @effect-deps none
   * @effect-side-effects Focus the rendered result announced to the reviewer.
   * @effect-why-not-loader The original control disappears only after this explicit client action.
   */
  useEffect(() => { result.current?.focus() }, [])
  return <div className="work-actions">
    <p ref={result} tabIndex={-1} role="status" className="connection-note">{notice}</p>
    <TurnHistoryAction run={run} onViewTurn={onViewTurn} />
  </div>
}

type AutomationBodyProps = Pick<WorkAutomationProps, "token" | "conversation" | "onViewTurn"> & { actions: AutomationActions }

function AutomationFeedback({ actions, onViewTurn }: Pick<AutomationBodyProps, "actions" | "onViewTurn">) {
  const { recoveredRun, preview, notice, draft, error } = actions
  return <>
    {recoveredRun ? <RecoveredRun run={recoveredRun} notice={notice} onViewTurn={onViewTurn} />
      : <AutomationNotice preview={preview} notice={notice} timeZone={draft.timeZone} />}
    <FieldError className="field-error">{error}</FieldError>
  </>
}

function LoadedAutomation({ actions, status, token, conversation, onViewTurn }: AutomationBodyProps & { status: AutomationStatus }) {
  return <>
    {status.rule && <SavedSchedule status={status} actions={actions} />}
    <RunControls rule={status.rule} actions={actions} />
    <AutomationFeedback actions={actions} onViewTurn={onViewTurn} />
    <AutomationSettings actions={actions} status={status} />
    <WorkSlackDestination token={token} conversation={conversation} status={status} />
    {status.rule && <RunHistory runs={status.runs} onViewTurn={onViewTurn} />}
  </>
}

function AutomationBody(props: AutomationBodyProps) {
  const { status, loadError, refresh } = props.actions
  return (
    <div className="automation-body">
      {loadError && <AutomationLoadError message={loadError} onRefresh={refresh} />}
      {status ? <LoadedAutomation {...props} status={status} /> : !loadError && <p role="status">Reading automations…</p>}
    </div>
  )
}

function AutomationSettings({ actions, status }: { actions: AutomationActions; status: AutomationStatus }) {
  if (!status.scope) return <p className="connection-note">Automations are available in persistent Work conversations.</p>
  return (
    <>
      {status.slackDestination && <div className="review-sync-option">
        <input id="automation-slack-delivery" type="checkbox" checked={actions.slackDelivery} disabled={actions.pending !== null}
          onChange={(event) => actions.setSlackDelivery(event.currentTarget.checked)} />
        <label htmlFor="automation-slack-delivery">Deliver run results in Slack</label>
      </div>}
      {status.slackDestination && <p className="connection-note">Saved with the schedule: posts each result, or its blocked/skipped reason, to the verified thread.</p>}
      <WorkAutomationEditor draft={actions.draft} onChange={actions.change} onSave={() => void actions.save()}
        onPreview={() => void actions.showPreview()} disabled={actions.pending !== null} saving={actions.pending === "save"}
        previewing={actions.pending === "preview"} isNew={!status.rule} onReset={actions.hasEdits ? actions.reset : undefined} />
    </>
  )
}

export function WorkAutomation(props: WorkAutomationProps) {
  const session = useSession()
  if (session.status === "signed-in" && activeAgent(session.session)?.role === "member") return null
  return <AutomationPanel key={JSON.stringify([props.recoveryScope, props.conversation])} {...props} />
}

function AutomationPanel(props: WorkAutomationProps) {
  const [open, setOpen] = useState(false)
  const actions = useAutomationActions(props, open)
  return (
    <details className="workspace-review" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><h3 className="m-0 text-sm font-semibold">Automations</h3></summary>
      {open && <AutomationBody actions={actions} token={props.token} conversation={props.conversation} onViewTurn={props.onViewTurn} />}
    </details>
  )
}
