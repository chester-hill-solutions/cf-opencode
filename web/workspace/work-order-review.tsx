import { useEffect, useState } from "react"
import { Field, FieldDescription, FieldLabel } from "@aboiteau/ui"
import type { WorkOrder } from "../../src/work-order"
import { ApiError } from "../shared/api"
import { errorMessage, readTurn, type ListedTurn } from "./work-data"
import { workOrderFields } from "./work-order-fields"

export interface WorkOrderReviewSource {
  token: string
  conversation: string
  turns?: readonly Pick<ListedTurn, "id" | "acceptedAt">[]
  selectedTurnID?: string
}

const turnTimestampOptions = {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
} satisfies Intl.DateTimeFormatOptions

function shortTurnID(id: string): string {
  return id.length <= 16 ? id : `…${id.slice(-8)}`
}

function WorkOrderFacts({ order }: { order: WorkOrder }) {
  return <dl className="review-facts work-order-facts">
    <div><dt>Goal</dt><dd>{order.goal}</dd></div>
    {workOrderFields.map(({ key, label }) => order[key] && <div key={key}><dt>{label}</dt><dd>{order[key]}</dd></div>)}
  </dl>
}

function WorkOrderResult({ token, conversation, turnID, revision }: Pick<WorkOrderReviewSource, "token" | "conversation"> & {
  turnID: string; revision: number
}) {
  const [result, setResult] = useState<{ revision: number; order?: WorkOrder; error?: string } | null>(null)

  /**
   * @effect Resolve the work order only for the exact turn chosen in Review.
   * @effect-deps token, conversation, turnID, revision
   * @effect-side-effects Abort the retained turn request when the selection or refresh changes.
   * @effect-why-not-loader Review and turn selection are user disclosures in the current conversation.
   */
  useEffect(() => {
    const controller = new AbortController()
    void readTurn(token, conversation, turnID, controller.signal).then(({ turn }) => {
      if (controller.signal.aborted) return
      if (turn.id !== turnID) throw new Error("The selected Work turn could not be verified.")
      setResult({ revision, order: turn.workOrder })
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return
      const error = cause instanceof ApiError && cause.status === 404 ? "This Work turn is no longer retained." : errorMessage(cause)
      setResult({ revision, error })
    })
    return () => controller.abort()
  }, [token, conversation, turnID, revision])

  if (result?.revision !== revision) return <p role="status">Reading work order…</p>
  if (result.error) return <p role="alert" className="field-error">{result.error}</p>
  return result.order ? <WorkOrderFacts order={result.order} /> : <p className="connection-note">No work order recorded for this turn.</p>
}

export function WorkOrderReview({ token, conversation, turns = [], turnID, revision, summaryAvailable, onTurnChange }:
  Omit<WorkOrderReviewSource, "selectedTurnID"> & {
    turnID: string; revision: number; summaryAvailable: boolean; onTurnChange(turnID: string): void
  }) {
  if (!turnID && !turns.length) return null

  return <section className="review-check-group" aria-labelledby="work-order-review-heading">
    <h3 id="work-order-review-heading">Work order</h3>
    <Field>
      <FieldLabel htmlFor="work-order-review-turn">Work turn</FieldLabel>
      <select id="work-order-review-turn" className="question-input" value={turnID}
        aria-describedby={summaryAvailable ? "work-order-review-turn-description" : undefined}
        onChange={(event) => onTurnChange(event.target.value)}>
        <option value="">Select a turn</option>
        {turnID && !turns.some((turn) => turn.id === turnID) && <option value={turnID}>{shortTurnID(turnID)}</option>}
        {turns.map((turn) => <option key={turn.id} value={turn.id}>
          {new Date(turn.acceptedAt).toLocaleString("en-CA", turnTimestampOptions)} · {shortTurnID(turn.id)}
        </option>)}
      </select>
      {summaryAvailable && <FieldDescription id="work-order-review-turn-description">
        The review summary includes the work order for the selected turn, if recorded.
      </FieldDescription>}
    </Field>
    {turnID && <WorkOrderResult key={turnID} token={token} conversation={conversation} turnID={turnID} revision={revision} />}
  </section>
}
