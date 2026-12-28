/**
 * Deliver automation-authored comments to one Slack channel.
 *
 * The channel accepts an id (`C…`/`G…`) or a name such as `code-chat`; a name
 * is resolved once per isolate. Delivery is best effort: a missing token, a
 * missing channel, or a Slack error never fails the publishing turn.
 * Comment conversion and channel classification run in blood/backend/code_chat.blood.
 */
import { policyBackend as backend } from "./blood/api-policy"

export interface CodeChatEnv {
  CODE_CHAT_CHANNEL?: string
  SLACK_BOT_TOKEN?: string
}

let resolved: { name: string; id: string } | undefined

/** Turn the GitHub comment into Slack mrkdwn: headings, bold, and links. */
export function codeChatText(comment: string): string {
  return backend.codeChatText(comment)
}

export function truncateMessage(text: string): string {
  return backend.truncateMessage(text)
}

/** One page of 1000 channels is enough for a workspace; a miss is skipped, never guessed. */
async function resolveChannel(token: string, name: string): Promise<string | undefined> {
  if (resolved?.name === name) return resolved.id
  const url = new URL("https://slack.com/api/conversations.list")
  url.searchParams.set("types", "public_channel,private_channel")
  url.searchParams.set("exclude_archived", "true")
  url.searchParams.set("limit", "1000")
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
  if (!response?.ok) return
  const body = await response.json().catch(() => undefined) as { ok?: boolean; channels?: Array<{ id?: string; name?: string }> } | undefined
  if (!body?.ok) return
  const match = body.channels?.find(channel => channel.name === name && typeof channel.id === "string")
  if (!match?.id) return
  resolved = { name, id: match.id }
  return match.id
}

export async function codeChatChannel(env: CodeChatEnv): Promise<string | undefined> {
  const configured = env.CODE_CHAT_CHANNEL
  const token = env.SLACK_BOT_TOKEN
  if (!configured || !token) return
  const kind = backend.codeChatChannelKind(configured)
  if (kind === 1) return configured
  if (kind !== 2) return
  return resolveChannel(token, configured)
}

/** Post one message. Returns whether Slack accepted it. */
export async function postCodeChat(env: CodeChatEnv, text: string): Promise<boolean> {
  const channel = await codeChatChannel(env).catch(() => undefined)
  if (!channel) return false
  const response = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ channel, text: truncateMessage(text), unfurl_links: false }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined)
  if (!response?.ok) return false
  const body = await response.json().catch(() => undefined) as { ok?: boolean } | undefined
  return body?.ok === true
}
