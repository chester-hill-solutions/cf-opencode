import { useEffect, useRef, useState } from "react"
import { LinkButton, Status } from "@aboiteau/ui"
import { workTurnPath } from "../shared/contracts/work-turn-link"
import { Prompt } from "../chat/message"
import { ApiError } from "../shared/api"
import { dateTime, errorMessage, readTurn, type ListedTurn } from "./work-data"
import { admissionFailureGuidance } from "../shared/contracts/work-progress"
import { WorkTurnControls, type TurnControlContext } from "./work-turn-controls"
import { WorkTurnReply } from "./work-turn-reply"

const turnLabels: Record<ListedTurn["state"], string> = {
  queued: "Queued",
  accepted: "Accepted",
  dispatched: "Dispatched",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  unknown: "Outcome unknown",
}

const failureLabels: Record<NonNullable<ListedTurn["failureReason"]>, string> = {
  execution_failed: "The run ended with an error.",
  turn_timed_out: "The run timed out.",
  operator_abandoned: "An operator closed this turn.",
  session_missing: "The runtime lost this session.",
  quota_stopped: "A quota limit stopped this run.",
}

export function turnNotice({ state, admissionFailure, failureReason, cancellation }: ListedTurn) {
  if (admissionFailure) return { notice: admissionFailureGuidance[admissionFailure] }
  if (state === "failed" && !cancellation.observedStop && typeof failureReason === "string" && Object.hasOwn(failureLabels, failureReason))
    return { notice: failureLabels[failureReason], failureReason }
  return {}
}

function useReplyDisclosure(selection?: WorkTurnSelection) {
  const [disclosure, setDisclosure] = useState<{ request?: number; open: boolean }>()
  const open = disclosure && disclosure.request === selection?.request ? disclosure.open : Boolean(selection?.openReply)
  return { open, toggle: (value: boolean) => setDisclosure({ request: selection?.request, open: value }) }
}

function TurnHelp({ failure, guidance }: { failure: ListedTurn["admissionFailure"]; guidance?: string }) {
  if (!guidance) return null
  if (failure !== "model_unavailable") return <p className="connection-note" role="status">{guidance}</p>
  return (
    <div className="work-actions my-3">
      <LinkButton href="/settings/#model-runtime" target="_blank" rel="noopener noreferrer" size="sm">
        Change model ↗
      </LinkButton>
      <p className="max-w-prose text-sm" role="status">
        {guidance} Save the model in the new tab, then return here. Work creates the key for each new request.
      </p>
    </div>
  )
}

function WorkTurn({ turn, context, selection }: { turn: ListedTurn; context: TurnControlContext; selection?: WorkTurnSelection }) {
  const { open, toggle } = useReplyDisclosure(selection)
  const link = workTurnPath(context.conversation, turn.id)
  const row = useRef<HTMLLIElement>(null)
  const focusRequest = selection?.request
  const { notice, failureReason } = turnNotice(turn)

  /**
   * @effect Bring the selected run's existing Work turn into view.
   * @effect-deps focusRequest
   * @effect-side-effects Focus the matching row after it mounts.
   * @effect-why-not-loader The selection originates in the rendered history.
   */
  useEffect(() => { if (focusRequest !== undefined) row.current?.focus() }, [focusRequest])

  return (
    <li className="work-turn" ref={row} tabIndex={-1} aria-label={focusRequest === undefined ? undefined : "Selected run turn"}>
      <div className="work-turn-meta">
        <Status>{turnLabels[turn.state]}</Status>
        <time dateTime={turn.acceptedAt}>{dateTime(turn.acceptedAt)}</time>
        {turn.queuePosition !== null && <span>Queue position {turn.queuePosition}</span>}
        {link && <a href={link} target="_blank" rel="noopener noreferrer">Open in new tab</a>}
      </div>
      <TurnHelp guidance={notice} failure={turn.admissionFailure} />
      <WorkTurnControls turn={turn} context={context} />
      {turn.state !== "queued" && (
        <details open={open} onToggle={(event) => toggle(event.currentTarget.open)}>
          <summary>Read reply</summary>
          {open && <>
            <Prompt conversation={context.conversation} id={turn.id} token={context.token} author="Request" />
            <WorkTurnReply source={{ token: context.token, conversation: context.conversation, turnID: turn.id }}
              state={turn.state} failureReason={failureReason} />
          </>}
        </details>
      )}
      <details className="turn-info">
        <summary>Turn details{turn.accounting.state === "held" && " · Usage hold active"}</summary>
        <div className="conversation-key">{turn.id}</div>
      </details>
    </li>
  )
}

export interface WorkTurnSelection {
  turnID: string
  request: number
  openReply?: boolean
}

function useRetainedTurn(context: TurnControlContext, selection: WorkTurnSelection | null) {
  const { token, conversation } = context
  const turnID = selection?.turnID
  const request = selection?.request
  const listed = context.work.turns.some((turn) => turn.id === turnID)
  const [result, setResult] = useState<{ id: string; request: number; turn?: ListedTurn; error?: string } | null>(null)

  /**
   * @effect Resolve a selected run that is outside the recent turns list.
   * @effect-deps token, conversation, turnID, request, listed
   * @effect-side-effects Abort the detail request when the selection changes.
   * @effect-why-not-loader A specific retained turn is opened from its receipt.
   */
  useEffect(() => {
    if (!turnID || request === undefined || listed) return
    const controller = new AbortController()
    void readTurn(token, conversation, turnID, controller.signal).then(({ turn }) => {
      if (!controller.signal.aborted) setResult({ id: turnID, request, turn: { ...turn, queuePosition: null } })
    }, (cause: unknown) => {
      if (controller.signal.aborted) return
      const error = cause instanceof ApiError && cause.status === 404 ? "This Work turn is no longer retained." : errorMessage(cause)
      setResult({ id: turnID, request, error })
    })
    return () => controller.abort()
  }, [token, conversation, turnID, request, listed])

  const retained = result?.id === turnID && result?.request === request ? result : null
  return { retained, loading: Boolean(turnID && !listed && !retained) }
}

function deadlineDuration(ms: number) {
  if (ms > 0 && ms < 1_000) return "under 1s"
  const seconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes ? minutes + "m " + (seconds % 60) + "s" : seconds + "s"
}

function deadlineClock(kind: "active" | "wall", elapsedMs: number, remainingMs: number) {
  const limit = remainingMs > 0 ? "effective limit " + deadlineDuration(elapsedMs + remainingMs) : "limit reached"
  return `${kind} ${deadlineDuration(remainingMs)} remaining, ${deadlineDuration(elapsedMs)} elapsed, ${limit}`
}

/** Read-only preview shared with Slack; it never steers, stops or settles a turn. */
function DeadlinePreview({ preview }: { preview: NonNullable<TurnControlContext["work"]["deadline"]> }) {
  const paused = preview.remainingMs > 0 ? Math.max(0, preview.wallElapsedMs - preview.activeElapsedMs) : 0
  const status = preview.stopReason
    ? "stop deadline due (" + (preview.stopReason === "wall" ? "wall clock" : "active time") + " limit)"
    : preview.due === "stop" ? "stop deadline due"
    : preview.due === "steer" ? "steering threshold due"
    : preview.due === "warn" ? "warning threshold due" : "within configured deadlines"
  return (
    <p className="connection-note" role="status">
      Current turn · Deadline preview (read-only; execution is not automatically stopped): {status}{paused > 0 ? ", " + deadlineDuration(paused) + " paused" : ""}.
      <br />{deadlineClock("active", preview.activeElapsedMs, preview.remainingActiveMs)}
      <br />{deadlineClock("wall", preview.wallElapsedMs, preview.remainingWallMs)}
    </p>
  )
}

export function WorkTurns({ selection, ...context }: TurnControlContext & { selection: WorkTurnSelection | null }) {
  const { retained, loading } = useRetainedTurn(context, selection)
  const recent = context.work.turns
  const extra = retained?.turn
  const selected = recent.find(turn => turn.id === selection?.turnID) ?? extra
  const turns = selected ? [selected, ...recent.filter(turn => turn.id !== selected.id)] : recent
  return (
    <>
      {context.work.deadline && <DeadlinePreview preview={context.work.deadline} />}
      {loading && <p role="status">Reading the selected turn…</p>}
      {retained?.error && <p role="alert" className="field-error">{retained.error}</p>}
      {turns.length ? <ul className="work-turns">
        {turns.map((turn) => <WorkTurn key={turn.id} turn={turn} context={context}
          selection={selection?.turnID === turn.id ? selection : undefined} />)}
      </ul> : <p className="connection-note">No turns recorded yet.</p>}
    </>
  )
}
