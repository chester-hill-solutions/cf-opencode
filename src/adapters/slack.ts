/**
 * Slack transport helpers for the Workers implementation.
 *
 * These mirror the local bot's behaviour so the two can share tests and
 * eventually a package. Kept dependency-free so they run in workerd.
 */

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
  return timingSafeEqual(`v0=${hex}`, signature)
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function parseInteractionBody(body: string): SlackInteractionPayload | undefined {
  const params = new URLSearchParams(body)
  const raw = params.get("payload")
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as SlackInteractionPayload
  } catch {
    return undefined
  }
}

export function chunkText(text: string, limit = 3900): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf("\n", limit)
    if (cut < limit / 2) cut = remaining.lastIndexOf(" ", limit)
    if (cut < limit / 2) cut = limit
    chunks.push(remaining.slice(0, cut))
    remaining = remaining.slice(cut).trimStart()
  }
  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}

export function mrkdwnEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export interface SlackContextMessage {
  user?: string
  text?: string
  bot_id?: string
  ts?: string
  edited?: { ts?: string; user?: string } | null
  subtype?: string
  channel?: string
  thread_ts?: string
}

interface SlackContextOptions {
  botUserId: string
  excludeTs?: string
  maxChars?: number
}

interface SlackHistoryOptions extends SlackContextOptions {
  channel: string
  threadTs?: string
  excludeTs: string
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)
}

// Slack timestamps are decimal strings. Rounding to Number can merge distinct messages.
function earlier(left: string, right: string): boolean {
  const [a = "", x = ""] = left.replace(/^0+/, "").split(".")
  const [b = "", y = ""] = right.replace(/^0+/, "").split(".")
  if (a.length !== b.length) return a.length < b.length
  if (a !== b) return a < b
  return x.padEnd(y.length, "0") < y.padEnd(x.length, "0")
}

function validRow(row: SlackContextMessage) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false
  if (row.text !== undefined && typeof row.text !== "string") return false
  return [row.user, row.bot_id, row.subtype, row.channel].every(
    value => value === undefined || (typeof value === "string" && value.trim().length > 0),
  )
}

function priorEdit(edited: SlackContextMessage["edited"], posted: string, trigger: string) {
  // Slack returns the latest wording, even when the original post predates the trigger.
  if (edited === undefined) return true
  const ts = edited?.ts
  return timestamp(ts) && !earlier(ts, posted) && earlier(ts, trigger)
}

function matchesScope(row: SlackContextMessage, scope: SlackHistoryOptions): row is SlackContextMessage & { ts: string } {
  if (!timestamp(row.ts)) return false
  if (row.channel !== undefined && row.channel !== scope.channel) return false
  const root = scope.threadTs
  if (!root) return row.thread_ts === undefined || row.thread_ts === row.ts
  if (row.thread_ts !== undefined && row.thread_ts !== root) return false
  return row.ts === root || earlier(root, row.ts)
}

function normalizeSlackText(text: string, mention: string | RegExp | undefined): string {
  return (mention ? text.replaceAll(mention, "") : text).trim()
}

export function stripSlackMention(text: string, botUserId: string | undefined): string {
  return normalizeSlackText(text, botUserId ? `<@${botUserId}>` : undefined)
}

export interface SlackCommand {
  name: string
  args: string
}

/** Parse a leading bang command; unknown names are retained for safe rejection. */
export function parseSlackCommand(text: string): SlackCommand | undefined {
  const match = text.trim().match(/^!([\w.-]+)(?:\s+([\s\S]*))?$/)
  if (!match) return undefined
  let name = (match[1] ?? "").toLowerCase()
  if (name === "help.") name = "help"
  return { name, args: (match[2] ?? "").trim() }
}

function historyLine(row: SlackContextMessage, botUserId: string, scope?: SlackHistoryOptions) {
  if (row.bot_id || row.subtype || row.user === botUserId) return
  if (scope) {
    if (!matchesScope(row, scope)) return { partial: true }
    if (!earlier(row.ts, scope.excludeTs)) return
    if (!priorEdit(row.edited, row.ts, scope.excludeTs)) return { partial: true }
  }
  const text = historyText(row.text)
  if (!text) return
  return { text: text.slice(0, 500), partial: text.length > 500 }
}

function historyText(raw: string | undefined) {
  if (!raw) return
  // We don't know which bot handled an old message. Remove mentions anywhere
  // for recognition only; live routing still strips just the configured bot.
  const candidate = normalizeSlackText(raw, /<@[\w-]+(?:\|[^<>]+)?>/g)
  const command = parseSlackCommand(candidate)
  if (command && ["remember", "memory", "forget"].includes(command.name)) return
  return raw.replace(/\s+/g, " ").trim()
}

function renderHistory(
  messages: SlackContextMessage[], botUserId: string, maxChars: number, scope?: SlackHistoryOptions,
) {
  const kept: string[] = []
  let partial = false, used = 0
  for (const row of messages.slice().reverse()) {
    if (!validRow(row)) {
      partial = true
      continue
    }
    const result = historyLine(row, botUserId, scope)
    if (!result) continue
    if (result.partial) partial = true
    if (!result.text) continue
    const author = row.user ? `<@${row.user}>` : "someone"
    const line = `${author}: ${result.text}`
    used += line.length + (kept.length ? 1 : 0)
    if (used > maxChars) {
      partial = true
      break
    }
    kept.push(line)
  }
  return { text: kept.reverse().join("\n"), partial }
}

/** Retain the newest complete lines from chronological history, strictly before the trigger. */
export function formatSlackHistory(messages: SlackContextMessage[], options: SlackHistoryOptions) {
  const { excludeTs, threadTs } = options
  if (!timestamp(excludeTs) || (threadTs !== undefined && (!timestamp(threadTs) || earlier(excludeTs, threadTs)))) {
    return { text: "", partial: true }
  }
  const maxChars = options.maxChars ?? 3000
  return renderHistory(messages, options.botUserId, maxChars < 3000 ? maxChars : 3000, options)
}

export function formatSlackContext(
  messages: SlackContextMessage[],
  options: SlackContextOptions,
): string {
  const included = options.excludeTs ? messages.filter(row => row?.ts !== options.excludeTs) : messages
  return renderHistory(included, options.botUserId, options.maxChars ?? 3000).text
}
