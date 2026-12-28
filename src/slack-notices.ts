import { slackCommandsBackend as backend } from "./blood/api-slack-commands"
import type { DeliveryControlResult } from "./conversation/delivery-controls"
import type { TurnRecord } from "./turns"

/** Keep the notification and screen-reader text complete when Block Kit is present. */
export function slackNotice(title: string, detail: string, context?: string) {
  return backend.slackNotice({ kind: "notice", title, detail, context })
}

export type SlackNoticeBlocks = ReturnType<typeof slackNotice>["blocks"]

export function slackStopRequested(result: DeliveryControlResult) {
  return backend.slackNotice({ kind: "requested", outcome: result.outcome, queue: result.queue })
}

export function slackStopOutcome(turn: TurnRecord) {
  return backend.slackNotice({ kind: "outcome", state: turn.state, cancellation: turn.cancellation })
}
