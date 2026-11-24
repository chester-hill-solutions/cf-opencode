import { useEffect, useRef, useState } from "react"
import { Button, Status } from "@aboiteau/ui"
import { ApiError } from "../shared/api"
import { dateTime, errorMessage, readReply, readTurn, type ListedTurn, type TurnReply } from "./work-data"
import { WorkTurnControls, type TurnControlContext } from "./work-turn-controls"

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

type ReplySource = { token: string; conversation: string }

function ReplyText({ token, conversation, turnID }: ReplySource & { turnID: string }) {
  const [{ reply, error }, setReply] = useState<{ reply: TurnReply | null; error: string }>({
    reply: null,
    error: "",
  })
  const [revision, setRevision] = useState(0)

  /**
   * @effect Read the retained snapshot when the user opens or refreshes a reply.
   * @effect-deps token, conversation, turnID, revision
   * @effect-side-effects One abortable GET bound to the open reply.
   * @effect-why-not-loader The reply is requested by an inline disclosure.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readReply(token, conversation, turnID, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setReply({ reply: result, error: "" })
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setReply((current) => ({ ...current, error: errorMessage(cause) }))
      },
    )
    return () => controller.abort()
  }, [token, conversation, turnID, revision])

  return (
    <div className="work-reply">
      <p role="alert" className="field-error">{error}</p>
      {reply?.available && <pre>{reply.reply}</pre>}
      {reply && !reply.available && (
        <p>{reply.replay === "expired" ? "No reply is currently retained." : "No reply recorded yet."}</p>
      )}
      {!reply && !error && <p>Reading reply…</p>}
      <Button size="sm" variant="outline" onPress={() => {
        setReply((current) => ({ ...current, error: "" }))
        setRevision((current) => current + 1)
      }}>Refresh reply</Button>
    </div>
  )
}

function WorkTurn({ turn, context, focusRequest }: { turn: ListedTurn; context: TurnControlContext; focusRequest?: number }) {
  const [open, setOpen] = useState(false)
  const row = useRef<HTMLLIElement>(null)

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
      <WorkTurnControls turn={turn} context={context} />
      {turn.state !== "queued" && (
        <details onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>Read reply</summary>
          {open && <ReplyText token={context.token} conversation={context.conversation} turnID={turn.id} />}
        </details>
      )}
    </li>
  )
}

export interface WorkTurnSelection {
  turnID: string
  request: number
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
          focusRequest={selection?.turnID === turn.id ? selection.request : undefined} />)}
      </ul> : <p className="connection-note">No turns recorded yet.</p>}
    </>
  )
}
