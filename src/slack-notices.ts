import { mrkdwnEscape } from "./adapters/slack"
import type { DeliveryControlResult } from "./conversation/delivery-controls"
import { hasVerifiedStop, type TurnRecord } from "./turns"

type NoticeBlock =
  | { type: "section"; text: { type: "mrkdwn"; text: string } }
  | { type: "context"; elements: [{ type: "plain_text"; text: string }] }

/** Keep the notification and screen-reader text complete when Block Kit is present. */
export function slackNotice(title: string, detail: string, context?: string) {
  const blocks: NoticeBlock[] = [{ type: "section", text: { type: "mrkdwn", text: `*${mrkdwnEscape(title)}*\n${mrkdwnEscape(detail)}` } }]
  if (context) blocks.push({ type: "context", elements: [{ type: "plain_text", text: context }] })
  return { text: [title + ".", detail, context].filter(Boolean).join(" "), blocks }
}

export type SlackNoticeBlocks = ReturnType<typeof slackNotice>["blocks"]

export function slackStopRequested(result: DeliveryControlResult) {
  const detail = result.outcome === "waiting_for_runtime"
    ? "Waiting to reconnect to the runtime."
    : "Waiting for the runtime to confirm the stop."
  const context = result.queue ? "Your new follow-up is queued." : "Queued follow-ups stay in place while the turn settles."
  return slackNotice("Stop requested", detail, context)
}

export function slackStopOutcome(turn: TurnRecord) {
  if (hasVerifiedStop(turn)) return slackNotice("Stopped", "Queued follow-ups can continue.")
  if (turn.state === "completed") return slackNotice("Turn completed", "It finished before the stop took effect.")
  return slackNotice("Turn ended", "The turn ended while the stop was pending. Use !status for details.")
}
