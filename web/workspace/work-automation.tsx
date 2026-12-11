import { useCallback, useRef, useState, type RefObject } from "react"
import { Button, FieldError, LinkButton, Status } from "@aboiteau/ui"
import type { DailyOccurrence, DailyScheduleRule } from "../../src/automation-schedule"
import type { AutomationScope } from "../../src/conversation-state"
import type { AutomationDraft, AutomationRun, AutomationStatus } from "../../src/workspace-automation"
import { automationReasonAdvice } from "../../src/automation-delivery"
import { dateTime, errorMessage, previewAutomation, readAutomation, runAutomation, saveAutomation } from "./work-data"
import { WorkAutomationEditor } from "./work-automation-editor"
import { WorkSlackDestination } from "./work-slack-destination"
import { useWorkPoll } from "./work-poll"

interface WorkAutomationProps {
  token: string
  conversation: string
  onSaved(): void
  onWorkChanged(): void
  onViewTurn(turnID: string): void
}

interface Edit {
  draft: AutomationDraft
  revision: number | null
  scope: AutomationScope
}

type Action = "save" | "toggle" | "preview" | "run"

const runStatus: Record<AutomationRun["status"], string> = {
  queued: "Admission accepted", skipped: "Admission skipped", blocked: "Admission blocked",
}

const executionStatus: Record<NonNullable<AutomationRun["executionState"]>, string> = {
  queued: "Turn queued", accepted: "Turn accepted", dispatched: "Turn starting", running: "Turn running",
  completed: "Turn completed", failed: "Turn failed", cancelled: "Turn cancelled", unknown: "Execution state unknown",
}

function executionLabel(run: AutomationRun): string | null {
  if (!run.executionState) return null
  if (run.executionState === "unknown" && !run.turnHistoryPath) return "Turn history unavailable"
  return executionStatus[run.executionState]
}

function TurnHistoryAction({ run, onViewTurn }: { run: AutomationRun; onViewTurn(turnID: string): void }) {
  if (!run.turnID) return null
  if (run.turnHistoryPath) return <LinkButton size="sm" variant="outline" href={run.turnHistoryPath}>View turn</LinkButton>
  if (run.executionState === "unknown") return null
  return <Button size="sm" variant="outline" onPress={() => onViewTurn(run.turnID ?? "")}>View turn</Button>
}

const nextRunLabel: Record<NonNullable<AutomationStatus["nextRun"]>["disposition"], string> = {
  scheduled: "Next run", due: "Due now", "catch-up": "Catch-up due", missed: "Missed occurrence",
}

function reasonText(run: AutomationRun): string {
  const advice = automationReasonAdvice[run.reason ?? ""]
  return advice ? advice.reason + " " + advice.next : "This run could not start. Open this run in Work for details."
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

function defaults(): AutomationDraft {
  return { task: "", localTime: "09:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, missedRunPolicy: "skip" }
}

function settings(rule: AutomationDraft): AutomationDraft {
  const { task, localTime, timeZone, missedRunPolicy } = rule
  return { task, localTime, timeZone, missedRunPolicy }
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

function ScheduleTime({ run, timeZone }: { run: DailyOccurrence; timeZone: string }) {
  const date = new Date(run.dueAt)
  return <time dateTime={date.toISOString()}>{date.toLocaleString("en-CA", { timeZone, dateStyle: "medium", timeStyle: "short" })} ({timeZone})</time>
}

function ScheduleSummary({ rule, nextRun }: { rule: DailyScheduleRule; nextRun: AutomationStatus["nextRun"] }) {
  return (
    <div className="work-actions automation-summary">
      <Status>{rule.enabled ? "Enabled" : "Paused"}</Status>
      {nextRun && <span>{nextRunLabel[nextRun.disposition]} <ScheduleTime run={nextRun} timeZone={rule.timeZone} /></span>}
    </div>
  )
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
                <span>{run.trigger === "scheduled" ? "Scheduled" : "Run now"}</span>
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

function useScheduleDraft(status: AutomationStatus | null) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const [emptyDraft] = useState(defaults)
  const rule = status?.rule
  const scope = status?.scope
  const revision = rule?.revision ?? null
  const draft = edit?.draft ?? (rule ? settings(rule) : emptyDraft)
  const input = edit ?? (scope ? { draft, revision, scope } : null)

  function change(next: AutomationDraft) {
    if (scope) setEdit((current) => ({ draft: next, revision: current ? current.revision : revision, scope: current?.scope ?? scope }))
  }

  function rebase(previous: number, next: DailyScheduleRule | null) {
    setEdit((current) => current?.revision === previous && next ? { ...current, revision: next.revision } : current)
  }

  return { input, hasEdits: edit !== null, draft, change, rebase, reset: () => setEdit(null) }
}

function useAutomationActions(props: WorkAutomationProps, open: boolean) {
  const { token, conversation, onSaved } = props
  const [pending, setPending] = useState<Action | null>(null)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const [preview, setPreview] = useState<DailyOccurrence | null>(null)
  const active = useRef(false)
  const attempt = useRef<string | null>(null)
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
    const next = await saveAutomation(token, conversation, scheduleUpdate({ draft: settings(rule), revision: rule.revision, scope }, !rule.enabled, slackDelivery, status.slackDestination?.url))
    acceptStatus(next)
    schedule.rebase(rule.revision, next.rule)
    setNotice(next.rule?.enabled ? "Schedule enabled." : "Schedule paused.")
  })

  const showPreview = () => perform("preview", async () => {
    const { localTime, timeZone } = schedule.draft
    const { nextRun } = await previewAutomation(token, conversation, { localTime, timeZone })
    setPreview(nextRun)
    if (!nextRun) setNotice("No future occurrence found.")
  })

  const runNow = () => perform("run", async () => {
    if (!status) return
    const requestID = attempt.current ??= crypto.randomUUID()
    const { run } = await runAutomation(token, conversation, requestID)
    attempt.current = null
    acceptStatus({ ...status, runs: [run, ...status.runs.filter((item) => item.runID !== run.runID)] })
    read.refresh()
    setNotice(run.status === "queued" ? "Run accepted. Turn progress will refresh in Daily Runs." : reasonText(run))
  })

  function clearDraftFeedback() { setPreview(null); setError("") }

  return { ...read, draft: schedule.draft, hasEdits: schedule.hasEdits, pending, notice, error, preview, save, toggle, showPreview, runNow, slackDelivery,
    setSlackDelivery: (value: boolean) => setSlackEdit(value),
    change: (next: AutomationDraft) => { schedule.change(next); clearDraftFeedback() },
    reset: () => { schedule.reset(); clearDraftFeedback() },
  }
}

function scheduleUpdate({ draft, revision, scope }: Edit, enabled: boolean, slackDelivery: boolean, slackURL: string | undefined) {
  return { ...draft, enabled, expectedRevision: revision, expectedProfileID: scope.profileID, expectedBindingID: scope.bindingID,
    slackDelivery, expectedSlackDestinationURL: slackDelivery ? slackURL ?? null : null }
}

type AutomationActions = ReturnType<typeof useAutomationActions>

function SavedSchedule({ status, actions }: { status: AutomationStatus; actions: AutomationActions }) {
  if (!status.rule) return null
  return (
    <>
      <ScheduleSummary rule={status.rule} nextRun={status.nextRun} />
      <div className="work-actions">
        <Button variant="outline" isDisabled={actions.pending !== null} pending={actions.pending === "toggle"} pendingLabel="Updating…" onPress={() => void actions.toggle()}>
          {status.rule.enabled ? "Pause schedule" : "Enable schedule"}
        </Button>
        <Button variant="outline" isDisabled={actions.pending !== null} pending={actions.pending === "run"} pendingLabel="Queueing…" onPress={() => void actions.runNow()}>Run now</Button>
        {actions.hasEdits && <span className="connection-note">Run now uses the saved task.</span>}
      </div>
    </>
  )
}

function AutomationLoadError({ message, onRefresh }: { message: string; onRefresh(): void }) {
  return (
    <div className="work-actions">
      <p role="alert" className="field-error">{message}</p>
      <Button size="sm" variant="outline" onPress={onRefresh}>Refresh daily runs</Button>
    </div>
  )
}

function AutomationNotice({ preview, notice, timeZone }: { preview: DailyOccurrence | null; notice: string; timeZone: string }) {
  if (!preview && !notice) return null
  return (
    <p role="status" className="connection-note">
      {preview ? <>Preview <ScheduleTime run={preview} timeZone={timeZone} /></> : notice}
    </p>
  )
}

function AutomationBody({ actions, token, conversation, onViewTurn }: Pick<WorkAutomationProps, "token" | "conversation" | "onViewTurn"> & { actions: AutomationActions }) {
  const { status, loadError, draft, preview, notice, error } = actions
  return (
    <div className="automation-body">
      {!status && !loadError && <p role="status">Reading daily runs…</p>}
      {loadError && <AutomationLoadError message={loadError} onRefresh={actions.refresh} />}
      {status && <AutomationSettings actions={actions} status={status} />}
      {status && <WorkSlackDestination token={token} conversation={conversation} status={status} />}
      <AutomationNotice preview={preview} notice={notice} timeZone={draft.timeZone} />
      <FieldError className="field-error">{error}</FieldError>
      {status?.rule && <RunHistory runs={status.runs} onViewTurn={onViewTurn} />}
    </div>
  )
}

function AutomationSettings({ actions, status }: { actions: AutomationActions; status: AutomationStatus }) {
  if (!status.scope) return <p className="connection-note">Daily runs are available in persistent Work conversations.</p>
  return (
    <>
      <SavedSchedule status={status} actions={actions} />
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
  const [open, setOpen] = useState(false)
  const actions = useAutomationActions(props, open)
  return (
    <details className="workspace-review" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><h3 className="m-0 text-sm font-semibold">Daily runs</h3></summary>
      {open && <AutomationBody actions={actions} token={props.token} conversation={props.conversation} onViewTurn={props.onViewTurn} />}
    </details>
  )
}
