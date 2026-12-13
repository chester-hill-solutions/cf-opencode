import { useRef, useState } from "react"
import { Button } from "@aboiteau/ui"
import type { ConversationTurnList } from "../../src/conversation/turn-list"
import { isTerminalTurn } from "../../src/turn-policy"
import { ApiError } from "../shared/api"
import { cancelWork, errorMessage, type ListedTurn } from "./work-data"

type TurnAction = "stop" | "remove"
type Attempt =
  | { kind: "sending" | "acknowledged"; notice: string }
  | { kind: "recheck"; notice: string; revision: number }

function cancelAction(turn: ListedTurn, work: ConversationTurnList): TurnAction | undefined {
  if (work.slackConnected || turn.cancellation.requested) return
  if (isTerminalTurn(turn.state)) return
  if (turn.state === "queued") return turn.queuePosition === null ? undefined : "remove"
  if (work.activeTurnID !== turn.id) return
  if (work.phase === "running" || work.phase === "settling") return "stop"
  return undefined
}

function availableAction(turn: ListedTurn, context: TurnControlContext, attempt: Attempt | null) {
  if (attempt && (attempt.kind !== "recheck" || context.readRevision < attempt.revision)) return
  return cancelAction(turn, context.work)
}

function canResume(turn: ListedTurn, work: ConversationTurnList) {
  return !work.slackConnected && turn.cancellation.observedStop && turn.cancellation.settled
}

function unresolvedAccountingNotice(turn: ListedTurn) {
  if (turn.accounting?.state !== "unknown" || !isTerminalTurn(turn.state)) return
  const { requested, observedStop, settled } = turn.cancellation
  if (!requested) return "Final usage unavailable."
  const notice = settled ? "Reservation closed. Cost unknown." : "Settlement pending."
  return notice + (observedStop ? " Stop confirmed." : " Interruption unconfirmed.")
}

function durableNotice(turn: ListedTurn) {
  const { requested, observedStop, settled } = turn.cancellation
  const unknown = unresolvedAccountingNotice(turn)
  if (unknown) return unknown
  if (observedStop) return settled ? "Stop confirmed." : "Stop confirmed. Settlement pending."
  if (!requested) return ""
  if (settled && turn.state === "cancelled" && !turn.startedAt) return "Removed from queue."
  if (settled) return "Usage settled. Interruption unconfirmed."
  return "Stop requested. Interruption unconfirmed."
}

function cancelFailure(cause: unknown, action: TurnAction) {
  if (cause instanceof ApiError && cause.status === 409) {
    return "The turn could not be changed. Review its current status."
  }
  if (!(cause instanceof ApiError) || cause.status >= 500) {
    return action === "remove" ? "Queue removal could not be confirmed." : "Stop request could not be confirmed."
  }
  return errorMessage(cause)
}

const actionLabel: Record<TurnAction, string> = { stop: "Stop turn", remove: "Remove from queue" }

export interface TurnControlContext {
  work: ConversationTurnList
  readRevision: number
  token: string
  conversation: string
  onRefresh(): number
  onResume?: () => void
}

export function WorkTurnControls({ turn, context }: { turn: ListedTurn; context: TurnControlContext }) {
  const { work, token, conversation, onRefresh, onResume } = context
  const [attempt, setAttempt] = useState<Attempt | null>(null)
  const sending = useRef(false)
  const status = useRef<HTMLParagraphElement>(null)
  const action = availableAction(turn, context, attempt)
  const notice = durableNotice(turn) || attempt?.notice

  async function cancel(target: TurnAction) {
    if (sending.current) return
    sending.current = true
    status.current?.focus({ preventScroll: true })
    setAttempt({ kind: "sending", notice: target === "remove" ? "Removing from queue…" : "Requesting stop…" })
    try {
      const { cancellation } = await cancelWork(token, conversation, turn.id)
      if (!cancellation.requested) throw new Error("Cancellation acknowledgement was missing.")
      const notice = cancellation.queuedCleared && cancellation.settled
        ? "Removed from queue."
        : "Stop requested. Interruption unconfirmed."
      setAttempt({ kind: "acknowledged", notice })
      onRefresh()
    } catch (cause) {
      setAttempt({ kind: "recheck", notice: cancelFailure(cause, target), revision: onRefresh() })
    } finally {
      sending.current = false
    }
  }

  return (
    <div className="work-actions">
      {action && (
        <Button type="button" size="sm" variant="outline" onPress={() => void cancel(action)}>
          {actionLabel[action]}
        </Button>
      )}
      <p className="text-xs text-muted-foreground" ref={status} role={notice ? "status" : undefined} tabIndex={-1}>
        {notice}
      </p>
      {onResume && canResume(turn, work) && <Button type="button" size="sm" variant="outline" onPress={onResume}>Resume work</Button>}
    </div>
  )
}
