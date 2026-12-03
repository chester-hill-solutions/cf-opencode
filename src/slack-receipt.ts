import { SLACK_ENGAGEMENT_PATH, type SlackEventEnvelope } from "./adapters/slack"
import type { Env } from "./env"
import { readBoundedJsonResponse } from "./http-json"
import { logEvent } from "./log"
import { conversationStub } from "./worker-routes"

/** A receipt on the original message, independent of runtime startup and dispatch. */
export async function acknowledgeSlackReceipt(env: Env, key: string, event: NonNullable<SlackEventEnvelope["event"]>): Promise<void> {
  const { channel, ts } = event
  if (!env.SLACK_BOT_TOKEN || !channel || !ts || !hasMessage(event)) return
  try {
    if (await isAddressedToBot(env, key, event)) await addEyesReaction(env.SLACK_BOT_TOKEN, channel, ts)
  } catch {
    logEvent("slack.receipt_failed")
  }
}

async function addEyesReaction(token: string, channel: string, ts: string): Promise<void> {
  try {
    const response = await fetch("https://slack.com/api/reactions.add", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(3_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ channel, timestamp: ts, name: "eyes" }),
    })
    const result = await readBoundedJsonResponse(response, 4_096, 3_000) as { ok?: boolean; error?: string } | null
    // Slack keeps one reaction of this kind per bot and message across retries.
    if (response.ok && (result?.ok === true || result?.error === "already_reacted")) return
    logEvent("slack.receipt_failed", { status: response.status })
  } catch {
    logEvent("slack.receipt_failed")
  }
}

function hasMessage(event: NonNullable<SlackEventEnvelope["event"]>): boolean {
  return Boolean(event.text?.trim() || event.files?.length)
}

async function isAddressedToBot(env: Env, key: string, event: NonNullable<SlackEventEnvelope["event"]>): Promise<boolean> {
  if (event.type === "app_mention" || event.channel_type === "im") return true
  if (!event.thread_ts) return false
  const engagement = await conversationStub(env, key).fetch(`https://conversation${SLACK_ENGAGEMENT_PATH}`, {
    signal: AbortSignal.timeout(1_500),
  })
  if (engagement.body) void engagement.body.cancel().catch(() => {})
  return engagement.status === 204
}
