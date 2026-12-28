import { SLACK_ENGAGEMENT_PATH, type SlackEventEnvelope } from "./adapters/slack"
import { slackIngressBackend as backend } from "./blood/api-slack-ingress"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { logEvent } from "./log"
import { conversationStub } from "./worker-routes"

/** A receipt on the original message, independent of runtime startup and dispatch. */
export async function acknowledgeSlackReceipt(env: Env, key: string, event: NonNullable<SlackEventEnvelope["event"]>): Promise<void> {
  const target = { channel: event.channel, ts: event.ts }
  if (!backend.slackReceiptTarget(Boolean(env.SLACK_BOT_TOKEN), target)) return
  const text = Boolean(event.text?.trim())
  if (!backend.slackReceiptMessage(text, !text && Boolean(event.files?.length))) return
  try {
    if (await isAddressedToBot(env, key, event)) await addEyesReaction(env.SLACK_BOT_TOKEN, target.channel, target.ts)
  } catch {
    logEvent("slack.receipt_failed")
  }
}

async function addEyesReaction(token: Env["SLACK_BOT_TOKEN"], channel: string, ts: string): Promise<void> {
  try {
    const response = await fetch("https://slack.com/api/reactions.add", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(3_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ channel, timestamp: ts, name: "eyes" }),
    })
    const result = await readBoundedJsonResponse(response, 4_096, 3_000) as { ok?: boolean; error?: string } | null
    // Slack keeps one reaction of this kind per bot and message across retries.
    if (backend.slackReceiptSuccess(response.ok, result?.ok === true, result?.error === "already_reacted")) return
    logEvent("slack.receipt_failed", { status: response.status })
  } catch {
    logEvent("slack.receipt_failed")
  }
}

async function isAddressedToBot(env: Env, key: string, event: NonNullable<SlackEventEnvelope["event"]>): Promise<boolean> {
  const mention = event.type === "app_mention"
  const dm = !mention && event.channel_type === "im"
  const route = backend.slackReceiptRoute(mention, dm, !mention && !dm && Boolean(event.thread_ts))
  if (route !== "probe") return route === "react"
  const engagement = await conversationStub(env, key).fetch(`https://conversation${SLACK_ENGAGEMENT_PATH}`, {
    signal: AbortSignal.timeout(1_500),
  })
  if (engagement.body) void engagement.body.cancel().catch(() => {})
  return backend.slackReceiptEngaged(engagement.status)
}
