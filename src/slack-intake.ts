import { slackAccess } from "./slack-access"
import { z } from "zod"
import { KEY_PATTERN } from "./conversation-key"
import type { Env } from "./env"
import { logEvent } from "./log"
import { admitSlackActor } from "./slack-actor"
import {
  agentKeyPrefix, conversationKey, parseConversationKey, resolveChannelAgent, tenancyMode, type TenancyResolution,
} from "./tenancy"
import { conversationStub } from "./worker-routes"

export const SLACK_INTAKE_PATH = "/slack/intake"
const PENDING = "slack-intake:pending:"
const HISTORY = "slack-intake:receipt:"
const SEQUENCE = "slack-intake:sequence"
const MAX_PENDING = 32
const MAX_HISTORY = 200
const MAX_EVENT_BYTES = 96 * 1024
const RETENTION_MS = 24 * 60 * 60_000
// The shared publish route allows a 120s push and bounded GitHub calls after it.
const DISPATCH_TIMEOUT_MS = 240_000
const BACKOFF_MS = [1_000, 5_000, 15_000] as const
const MAX_ATTEMPTS = BACKOFF_MS.length + 1

const eventID = z.string().regex(/^[A-Za-z0-9:._-]{1,256}$/)
const slackField = z.string().max(256)
const file = z.object({
  id: slackField.optional(), name: slackField.optional(), mimetype: slackField.optional(),
  filetype: slackField.optional(), size: z.number().optional(),
  url_private: z.string().optional(), url_private_download: z.string().optional(),
})
const event = z.object({
  type: slackField, channel: eventID, ts: eventID, channel_type: slackField.optional(),
  thread_ts: eventID.optional(), text: z.string().optional(), user: slackField.optional(),
  bot_id: slackField.optional(), subtype: slackField.optional(), files: z.array(file).optional(),
})
const intake = z.object({
  key: z.string().regex(KEY_PATTERN),
  teamID: slackField.optional(),
  dispatch: z.object({
    eventID, appUrl: z.string().max(512).optional(), replyTs: eventID.optional(), event,
  }),
})
type Intake = z.infer<typeof intake>

type Terminal =
  | { state: "delivered" }
  | { state: "failed" | "unconfirmed"; reason: string }

interface Identity {
  eventID: string
  key: string
  digest: string
  attempts: number
  receivedAt: number
}
type Receipt = Identity & Terminal & { finishedAt: number; sequence: number }
type Pending = Identity & { input: Intake; sequence: number; nextAt: number }
type DispatchResult = Terminal | { state: "retry"; reason: string }

type IntakeStorage = Pick<DurableObjectStorage, "get" | "list">

function threadKey(key: string): string {
  const agent = parseConversationKey(key)
  return agent ? key.slice(agentKeyPrefix(agent).length) : key
}

/** Keep Slack retries in one mailbox even when the tenant binding changes. */
export function slackIntakeStub(env: Pick<Env, "SETTINGS">, key: string) {
  return env.SETTINGS.getByName(`slack-intake:${threadKey(key)}`)
}

async function pendingRows(storage: IntakeStorage) {
  const rows = await storage.list<Pending>({ prefix: PENDING })
  return [...rows.values()].sort((left, right) => left.sequence - right.sequence)
}

async function digestInput(input: Intake) {
  // The first receipt owns the route and app origin even if a replay arrives elsewhere.
  const { event, replyTs } = input.dispatch
  const bytes = new TextEncoder().encode(JSON.stringify([input.teamID ?? null, event, replyTs ?? null]))
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("")
}

function intactReceipt(receipt: Receipt | undefined, now: number): Receipt | undefined {
  return receipt && now - receipt.finishedAt < RETENTION_MS ? receipt : undefined
}

async function armHead(txn: DurableObjectTransaction, head: Pending | undefined) {
  if (head) await txn.setAlarm(head.nextAt)
  else await txn.deleteAlarm()
}

/** Receipt and wake commit together before Slack gets a successful acknowledgement. */
async function accept(storage: DurableObjectStorage, input: Intake, digest: string): Promise<Response> {
  const id = input.dispatch.eventID
  const now = Date.now()
  const result = await storage.transaction(async txn => {
    const [saved, pending] = await Promise.all([txn.get<Receipt>(HISTORY + id), pendingRows(txn)])
    const prior = pending.find(row => row.eventID === id) ?? intactReceipt(saved, now)
    if (prior) {
      if (prior.digest !== digest) return { status: 409, error: "Slack event identity conflict" }
      await armHead(txn, pending[0])
      return { status: 202, key: prior.key }
    }
    if (pending.length >= MAX_PENDING) return { status: 503, error: "Slack intake is full" }
    const sequence = ((await txn.get<number>(SEQUENCE)) ?? 0) + 1
    const row: Pending = { eventID: id, key: input.key, digest, attempts: 0, receivedAt: now, nextAt: now, sequence, input }
    await txn.put({ [PENDING + id]: row, [SEQUENCE]: sequence })
    await armHead(txn, pending[0] ?? row)
    return { status: 202, key: row.key }
  })
  return result.status === 202
    ? Response.json({ key: result.key }, { status: 202 })
    : Response.json({ error: result.error }, { status: result.status })
}

async function status(storage: DurableObjectStorage, key: string) {
  const [pending, history] = await Promise.all([pendingRows(storage), storage.list<Receipt>({ prefix: HISTORY })])
  const recent = [...history.values()].filter(row => intactReceipt(row, Date.now()))
  const deliveries = [...pending.map(row => ({ ...row, state: "pending" as const })), ...recent]
    .filter(row => row.key === key).sort((left, right) => right.sequence - left.sequence)
    .slice(0, MAX_HISTORY)
    .map(row => ({
      eventID: row.eventID, state: row.state, attempts: row.attempts, receivedAt: row.receivedAt,
      ...("reason" in row ? { reason: row.reason } : {}),
    }))
  return Response.json({ deliveries }, { headers: { "cache-control": "no-store" } })
}

export async function handleSlackIntake(request: Request, storage: DurableObjectStorage): Promise<Response> {
  if (request.method === "GET") {
    const key = new URL(request.url).searchParams.get("key")
    if (!key || !KEY_PATTERN.test(key)) return Response.json({ error: "invalid conversation key" }, { status: 400 })
    return status(storage, key)
  }
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } })
  const body = await request.text()
  if (new TextEncoder().encode(body).byteLength > MAX_EVENT_BYTES) return Response.json({ error: "Slack event is too large" }, { status: 413 })
  const parsed = intake.safeParse(parseBody(body))
  if (!parsed.success) return Response.json({ error: "invalid Slack event" }, { status: 400 })
  return accept(storage, parsed.data, await digestInput(parsed.data))
}

function parseBody(body: string): unknown {
  try { return JSON.parse(body) } catch { return null }
}

function retryTime(attempts: number): number {
  return BACKOFF_MS[attempts - 1] ?? BACKOFF_MS.at(-1) ?? 0
}

async function complete(txn: DurableObjectTransaction, row: Pending, result: Terminal) {
  const { eventID: id, key, digest, attempts, receivedAt } = row
  const finishedAt = Date.now()
  const receipt: Receipt = { eventID: id, key, digest, attempts, receivedAt, finishedAt, sequence: row.sequence, ...result }
  await txn.put(HISTORY + id, receipt)
  await txn.delete(PENDING + id)
  const history = await txn.list<Receipt>({ prefix: HISTORY })
  const ordered = [...history.entries()].sort(([, left], [, right]) => right.sequence - left.sequence)
  const expired = ordered.filter(([, entry], index) => index >= MAX_HISTORY || !intactReceipt(entry, finishedAt)).map(([entryKey]) => entryKey)
  await Promise.all([expired.slice(0, 128), expired.slice(128)].filter(keys => keys.length).map(keys => txn.delete(keys)))
  await armHead(txn, (await pendingRows(txn))[0])
}

/** Reserve a retry before crossing the DO boundary so a crash leaves a durable wake. */
function claimDelivery(storage: DurableObjectStorage): Promise<Pending | undefined> {
  return storage.transaction(async txn => {
    const row = (await pendingRows(txn))[0]
    if (!row) return undefined
    const now = Date.now()
    if (row.nextAt > now) {
      await armHead(txn, row)
      return undefined
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      await complete(txn, row, { state: "unconfirmed", reason: "retry-exhausted" })
      return undefined
    }
    const attempts = row.attempts + 1
    const claimed = { ...row, attempts, nextAt: now + DISPATCH_TIMEOUT_MS + retryTime(attempts) }
    await txn.put(PENDING + row.eventID, claimed)
    await armHead(txn, claimed)
    return claimed
  })
}

type DispatchAuthorization = "allowed" | "denied" | "retry"

/**
 * Re-check identity at dispatch, not only at ingress: a receipt may outlive a
 * binding change. Strict mode accepts only the key the current binding owns;
 * an unreadable database retries instead of delivering or silently dropping.
 */
async function dispatchAllowed(env: Env, input: Intake): Promise<DispatchAuthorization> {
  const { event: source } = input.dispatch
  if (!admitSlackActor(env, source, input.teamID)) return "denied"
  const resolution = await resolveChannelAgent(env, input.teamID, source.channel)
  if (resolution.state === "unavailable") {
    logEvent("tenancy.unavailable", { conversationKey: input.key })
    return "retry"
  }
  if (resolution.state === "invalid") return "denied"
  if (keyMatchesResolution(env, input, resolution) !== "allowed") return "denied"
  return slackAccess(env, { ...source, team: input.teamID }, input.key, "dispatch")
}

type UsableResolution = Extract<TenancyResolution, { state: "legacy" | "resolved" | "unbound" }>

function keyMatchesResolution(env: Env, input: Intake, resolution: UsableResolution): DispatchAuthorization {
  const namespaced = parseConversationKey(input.key)
  if (resolution.state === "resolved") {
    return input.key === conversationKey(resolution.agent, threadKey(input.key)) ? "allowed" : "denied"
  }
  if (resolution.state === "unbound") {
    return tenancyMode(env) === "legacy" && !namespaced ? "allowed" : "denied"
  }
  return namespaced ? "denied" : "allowed"
}

const handledResponse = z.object({
  ok: z.literal(true), duplicate: z.boolean().optional(), unconfirmed: z.boolean().optional(),
  queued: z.boolean().optional(), image: z.string().optional(),
})

async function forwardingResult(response: Response): Promise<DispatchResult> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status >= 500 || response.status === 429) return { state: "retry", reason: "dispatch-unavailable" }
    return { state: "failed", reason: `dispatch-http-${response.status}` }
  }
  const body = handledResponse.safeParse(await response.json().catch(() => null))
  if (!body.success) return { state: "retry", reason: "invalid-dispatch-ack" }
  if (body.data.duplicate || body.data.unconfirmed) return { state: "unconfirmed", reason: "dispatch-outcome-unknown" }
  if (body.data.queued === false || body.data.image) return { state: "failed", reason: "conversation-refused-event" }
  return { state: "delivered" }
}

async function forward(env: Env, row: Pending, signal: AbortSignal): Promise<DispatchResult> {
  const authorization = await dispatchAllowed(env, row.input)
  if (authorization === "retry") return { state: "retry", reason: "tenancy-unavailable" }
  if (authorization === "denied") return { state: "failed", reason: "authorization-changed" }
  signal.throwIfAborted()
  const response = await conversationStub(env, row.key).fetch("https://conversation/slack", {
    method: "POST", body: JSON.stringify({ ...row.input.dispatch, teamID: row.input.teamID }), signal,
  })
  return forwardingResult(response)
}

async function dispatch(env: Env, row: Pending): Promise<DispatchResult> {
  const controller = new AbortController()
  const retry = { state: "retry", reason: "dispatch-unavailable" } as const
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<DispatchResult>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(retry) }, DISPATCH_TIMEOUT_MS)
  })
  try {
    return await Promise.race([forward(env, row, controller.signal).catch(() => retry), deadline])
  } finally {
    clearTimeout(timer)
  }
}

function terminalResult(result: DispatchResult, attempts: number): Terminal {
  if (result.state === "retry") return { state: "unconfirmed", reason: "retry-exhausted" }
  if (result.state === "failed" && attempts > 1) return { state: "unconfirmed", reason: "prior-dispatch-unknown" }
  return result
}

export async function drainSlackIntake(storage: DurableObjectStorage, env: Env): Promise<void> {
  const row = await claimDelivery(storage)
  if (!row) return
  const result = await dispatch(env, row)
  const terminal = await storage.transaction(async txn => {
    const current = await txn.get<Pending>(PENDING + row.eventID)
    if (current?.sequence !== row.sequence || current.attempts !== row.attempts) return
    if (result.state === "retry" && row.attempts < MAX_ATTEMPTS) {
      const next = { ...row, nextAt: Date.now() + retryTime(row.attempts) }
      await txn.put(PENDING + row.eventID, next)
      await armHead(txn, next)
      return
    }
    const outcome = terminalResult(result, row.attempts)
    await complete(txn, row, outcome)
    return outcome
  })
  if (terminal && terminal.state !== "delivered") {
    logEvent("slack.intake.delivery", { conversationKey: row.key, state: terminal.state, reason: terminal.reason, attempts: row.attempts })
  }
}
