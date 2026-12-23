/**
 * Slack transport helpers for the Workers implementation.
 *
 * These mirror the local bot's behaviour so the two can share tests and
 * eventually a package. Kept dependency-free so they run in workerd.
 */

import { backend } from "../blood/backend"
import { constantTimeEqual } from "../control-auth"

export const SLACK_ENGAGEMENT_PATH = "/slack/engagement"

export interface SlackEventEnvelope {
  type: "event_callback" | "url_verification"
  /** Slack workspace id on event callbacks. */
  team_id?: string
  challenge?: string
  event_id?: string
  event?: {
    type?: string
    channel?: string
    channel_type?: string
    ts?: string
    thread_ts?: string
    text?: string
    user?: string
    bot_id?: string
    subtype?: string
    files?: Array<{
      id?: string
      name?: string
      mimetype?: string
      size?: number
      url_private?: string
      url_private_download?: string
    }>
  }
}

export interface SlackInteractionPayload {
  type: "block_actions"
  team?: { id?: string }
  user?: { id?: string }
  channel?: { id?: string }
  message?: { ts?: string; text?: string; blocks?: Record<string, unknown>[] }
  container?: { type?: string; channel_id?: string; message_ts?: string }
  actions?: Array<{ action_id?: string; value?: string; text?: { text?: string } }>
}

/** Verify Slack's `X-Slack-Signature` over the raw request body. */
export async function verifySlackSignature(options: {
  signingSecret: string
  timestamp: string | null
  signature: string | null
  body: string
  now?: number
}): Promise<boolean> {
  const { signingSecret, timestamp, signature, body } = options
  if (!signingSecret || !timestamp || !signature) return false
  const seconds = Number(timestamp)
  if (!Number.isFinite(seconds)) return false
  const now = options.now ?? Date.now()
  if (Math.abs(now / 1000 - seconds) > 300) return false

  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  const hex = Array.from(new Uint8Array(mac))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
  return constantTimeEqual(`v0=${hex}`, signature)
}

export function parseInteractionBody(body: string): SlackInteractionPayload | undefined {
  const raw = backend.parseInteractionBody(body)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as SlackInteractionPayload
  } catch {
    return undefined
  }
}

/** Split text into chunks no longer than `limit` UTF-16 code units, preferring line then word breaks. */
export function chunkText(text: string, limit = 3900): string[] {
  return backend.chunkText(text, limit)
}

export function mrkdwnEscape(text: string): string {
  return backend.mrkdwnEscape(text)
}

export interface SlackContextMessage {
  user?: string
  text?: string
  bot_id?: string
  ts?: string
  subtype?: string
}

export function formatSlackContext(
  messages: SlackContextMessage[],
  options: { botUserId: string; excludeTs?: string; maxChars?: number },
): string {
  return backend.formatSlackContext({
    messages,
    botUserId: options.botUserId,
    excludeTs: options.excludeTs,
    maxChars: options.maxChars,
  })
}
