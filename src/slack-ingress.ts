import { slackAccess } from "./slack-access"
import { parseInteractionBody, verifySlackSignature, type SlackEventEnvelope } from "./adapters/slack"
import type { SlackEventRequest } from "./conversation"
import type { Env } from "./env"
import { logEvent } from "./log"
import { admitSlackActor } from "./slack-actor"
import { handleSlackCanaryRoute } from "./slack-canary"
import { handleSlackInteraction } from "./slack-interactivity"
import { acknowledgeSlackReceipt } from "./slack-receipt"
import { conversationKey, resolveChannelAgent, tenancyMode } from "./tenancy"
import { conversationStub, KEY_PATTERN, settingsDo } from "./worker-routes"
import { SLACK_INTAKE_PATH, slackIntakeStub } from "./slack-intake"
import { handleWorkspaceAccessAction, isWorkspaceAccessAction } from "./workspace-access-ingress"

type Event = NonNullable<SlackEventEnvelope["event"]>

const notFound = () => new Response("not found", { status: 404 })
const ok = () => new Response("ok")

/**
 * Slack ingress: signature, canary routing, actor admission, then dispatch to the
 * conversation that owns the thread.
 *
 * It lives outside the Worker entry so the entry stays a router, and it is split
 * by decision rather than by step: who sent this, whether it may act, and which
 * conversation owns the thread.
 */
export async function handleSlackIngress(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  if (request.method !== "POST") return notFound()
  if (!env.SLACK_SIGNING_SECRET) return new Response("slack adapter not configured", { status: 503 })
  const body = await request.text()
  if (!await signedBySlack(request, env.SLACK_SIGNING_SECRET, body)) {
    return new Response("invalid signature", { status: 401 })
  }
  const canary = await routeCanary(env, url, body)
  if (canary) return canary
  if (url.pathname === "/slack/events") return handleEventCallback(body, env, ctx, url)
  if (url.pathname === "/slack/interactivity") return handleInteraction(body, env, ctx)
  return notFound()
}

function signedBySlack(request: Request, secret: string, body: string): Promise<boolean> {
  return verifySlackSignature({
    signingSecret: secret,
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    body,
  })
}

/** A canary-claimed thread answers before the ordinary dispatch: the delegation
 * cannot act outside a thread it previously claimed. */
async function routeCanary(env: Env, url: URL, body: string): Promise<Response | undefined> {
  const canaryRoute = (kind: string | null, claim: boolean) => handleSlackCanaryRoute(body, kind, {
    channel: env.SLACK_CANARY_CHANNEL,
    newThreads: claim ? env.SLACK_CANARY_NEW_THREADS : "false",
    startTS: env.SLACK_CANARY_START_TS,
    botUserID: env.SLACK_BOT_USER_ID,
    ownership: (action, channel, threadTs) => canaryOwnership(env, action, channel, threadTs),
  })
  if (url.pathname === "/slack/canary-route") return canaryRoute(url.searchParams.get("kind"), true)
  if (!env.SLACK_CANARY_CHANNEL) return undefined
  if (!["/slack/events", "/slack/interactivity"].includes(url.pathname)) return undefined
  const decision = await canaryRoute(url.pathname === "/slack/events" ? "events" : "interactivity", false)
  if (!decision.ok) return decision
  return (await decision.json() as { route: string }).route === "canary" ? undefined : ok()
}

/** The Settings Durable Object owns canary membership; its answer is authoritative. */
async function canaryOwnership(
  env: Env,
  action: "claim" | "lookup",
  channel: string,
  threadTs: string,
): Promise<boolean> {
  const response = await settingsDo(env, "/slack/canary-thread", { action, channel, threadTs })
  if (!response.ok) throw new Error("Canary ownership unavailable")
  const result: unknown = await response.json()
  if (!result || typeof result !== "object" || Array.isArray(result) ||
    Object.keys(result).length !== 1 || typeof (result as { owned?: unknown }).owned !== "boolean") {
    throw new Error("Invalid canary ownership acknowledgement")
  }
  return (result as { owned: boolean }).owned
}

function parseEnvelope(body: string): SlackEventEnvelope | undefined {
  try {
    return JSON.parse(body) as SlackEventEnvelope
  } catch {
    return undefined
  }
}

/** Self, bot and edit/delete events never start work; the actor rule decides the rest. */
function admitted(env: Env, payload: SlackEventEnvelope, event: Event): boolean {
  const isFileShare = event.subtype === "file_share" && Boolean(event.files?.length)
  if (event.bot_id || (event.subtype && !isFileShare)) return false
  if (env.SLACK_BOT_USER_ID && event.user === env.SLACK_BOT_USER_ID) return false
  return admitSlackActor(env, event, payload.team_id)
}

/**
 * A DM, a mention, the configured code channel, or a thread message that is not
 * already a mention of the bot. `CODE_CHAT_CHANNEL` is the one channel where a
 * plain message is work, because automations and operators talk there directly.
 */
export function wantsReply(event: Event, env: Env): boolean {
  if (event.channel_type === "im" || event.type === "app_mention") return true
  if (event.type !== "message") return false
  if (env.CODE_CHAT_CHANNEL && event.channel === env.CODE_CHAT_CHANNEL) return true
  if (!event.thread_ts) return false
  return !(env.SLACK_BOT_USER_ID && event.text?.includes(`<@${env.SLACK_BOT_USER_ID}>`))
}

interface ThreadTarget {
  replyTs?: string
  legacyKey: string
}

/** Only a DM, a mention, or a thread the bot is already engaged in becomes work. */
function threadTarget(event: Event, env: Env): ThreadTarget | undefined {
  if (!event.channel || !wantsReply(event, env)) return undefined
  const isDm = event.channel_type === "im"
  const replyTs = isDm ? undefined : event.thread_ts ?? event.ts
  return {
    ...(replyTs ? { replyTs } : {}),
    legacyKey: isDm ? `${event.channel}:dm` : `${event.channel}:${event.thread_ts ?? event.ts}`,
  }
}

let loggedLegacyMode = false

/** One explicit notice per isolate that tenancy is off, rather than a silent fallback. */
function logLegacyMode(channel: string): void {
  if (loggedLegacyMode) return
  loggedLegacyMode = true
  logEvent("tenancy.legacy_mode", { channel })
}

/**
 * A channel binding selects the agent, which namespaces the conversation (and so
 * its state, checkpoints and account seed). Strict tenancy never turns an
 * unbound, invalid or unavailable lookup into a legacy key: only the explicit
 * "legacy" migration setting may keep an unbound channel on the old key.
 */
async function resolveConversationKey(env: Env, teamId: string | undefined, channel: string, legacyKey: string): Promise<string> {
  const resolution = await resolveChannelAgent(env, teamId, channel)
  switch (resolution.state) {
    case "resolved":
      return conversationKey(resolution.agent, legacyKey)
    case "legacy":
      logLegacyMode(channel)
      return legacyKey
    case "unbound":
      if (tenancyMode(env) === "legacy") {
        logEvent("tenancy.unbound_legacy", { channel })
        return legacyKey
      }
      logEvent("tenancy.unbound", { channel })
      throw new Error("Slack channel is not bound to an agent")
    case "invalid":
      logEvent("tenancy.invalid", { channel })
      throw new Error("Slack channel binding is invalid")
    case "unavailable":
      logEvent("tenancy.unavailable", { channel })
      throw resolution.cause instanceof Error ? resolution.cause : new Error("Tenancy database unavailable")
  }
}

async function handleEventCallback(body: string, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const payload = parseEnvelope(body)
  if (!payload) return new Response("invalid json", { status: 400 })
  if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge })
  const event = payload.event
  if (!event?.channel || !event.ts) return ok()
  if (!admitted(env, payload, event)) return ok()
  const target = threadTarget(event, env)
  if (!target) return ok()

  const dispatch: SlackEventRequest = {
    appUrl: url.origin,
    eventID: payload.event_id ?? `slack:${event.channel}:${event.ts}`,
    replyTs: target.replyTs,
    event,
  }
  const accepted = await persistSlackEvent(env, {
    legacyKey: target.legacyKey, teamID: payload.team_id, channel: event.channel,
  }, dispatch)
  if (accepted instanceof Response) return accepted
  ctx.waitUntil(acknowledgeSlackReceipt(env, accepted, event))
  // Use the original route on redelivery, even after a tenancy mapping changes.
  ctx.waitUntil(settingsDo(env, "/conversations", { key: accepted }).catch(() => undefined))
  return ok()
}

async function persistSlackEvent(
  env: Env,
  { legacyKey, teamID, channel }: { legacyKey: string; teamID?: string; channel: string },
  dispatch: SlackEventRequest,
): Promise<string | Response> {
  try {
    const key = await resolveConversationKey(env, teamID, channel, legacyKey)
    const result = await slackAccess(env, { ...dispatch.event, team: teamID }, key, "intake")
    if (result !== "allowed") return result === "denied" ? ok() : intakeUnavailable()
    const response = await slackIntakeStub(env, key).fetch(`https://settings${SLACK_INTAKE_PATH}`, {
      method: "POST", body: JSON.stringify({ key, teamID, dispatch }), signal: AbortSignal.timeout(2_500),
    })
    if (response.status !== 202) return response.ok ? intakeUnavailable() : response
    const accepted = await response.json() as { key?: unknown } | null
    if (typeof accepted?.key === "string" && KEY_PATTERN.test(accepted.key)) return accepted.key
  } catch {
    return intakeUnavailable()
  }
  return intakeUnavailable()
}

function intakeUnavailable() {
  return new Response("Slack intake is unavailable", { status: 503 })
}

/** Slack needs an acknowledgement in three seconds: authorization, application and
 * feedback stay in one background operation. */
function handleInteraction(body: string, env: Env, ctx: ExecutionContext): Response {
  const payload = parseInteractionBody(body)
  if (isWorkspaceAccessAction(payload)) {
    ctx.waitUntil(handleWorkspaceAccessAction(payload, env))
    return ok()
  }
  ctx.waitUntil(handleSlackInteraction(payload, {
    env,
    dispatch: (key, path, value) => conversationStub(env, key).fetch(`https://conversation${path}`, {
      method: "POST", body: JSON.stringify(value),
    }),
  }))
  return ok()
}
