import { useEffect, useRef, useState } from "react"
import { Status } from "@aboiteau/ui"
import { ApiError } from "../shared/api"
import { dateTime, errorMessage, readTurn, type ListedTurn } from "./work-data"
import { admissionFailureGuidance } from "../../src/work-progress"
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

function WorkTurn({ turn, context, selection }: { turn: ListedTurn; context: TurnControlContext; selection?: WorkTurnSelection }) {
  const [open, setOpen] = useState(selection?.openReply ?? false)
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
        {turn.accounting.state === "held" && <span>Usage hold active</span>}
      </div>
      <div className="conversation-key">{turn.id}</div>
      {notice && <p className="connection-note" role="status">{notice}</p>}
      <WorkTurnControls turn={turn} context={context} />
      {turn.state !== "queued" && (
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>Read reply</summary>
          {open && <WorkTurnReply source={{ token: context.token, conversation: context.conversation, turnID: turn.id }}
            state={turn.state} failureReason={failureReason} />}
        </details>
      )}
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

export function WorkTurns({ selection, ...context }: TurnControlContext & { selection: WorkTurnSelection | null }) {
  const { retained, loading } = useRetainedTurn(context, selection)
  const recent = context.work.turns
  const extra = retained?.turn
  const turns = extra && !recent.some((turn) => turn.id === extra.id) ? [extra, ...recent] : recent
  return (
    <>
      {loading && <p role="status">Reading the selected turn…</p>}
      {retained?.error && <p role="alert" className="field-error">{retained.error}</p>}
      {turns.length ? <ul className="work-turns">
        {turns.map((turn) => <WorkTurn key={turn.id} turn={turn} context={context}
          selection={selection?.turnID === turn.id ? selection : undefined} />)}
      </ul> : <p className="connection-note">No turns recorded yet.</p>}
    </>
  )
}
