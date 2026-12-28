import { slackIngressBackend as backend } from "./blood/api-slack-ingress"
import { slackAccess } from "./slack-access"
import { parseInteractionBody, slackSignatureHeadersValid, verifySlackSignature, type SlackEventEnvelope } from "./adapters/slack"
import { boundApiRequest } from "./request-body"
import type { SlackEventRequest } from "./conversation"
import type { Env } from "./env"
import { logEvent } from "./log"
import { admitSlackActor } from "./slack-actor"
import { handleSlackCanaryRoute } from "./slack-canary"
import { handleSlackInteraction } from "./slack-interactivity"
import { acknowledgeSlackReceipt } from "./slack-receipt"
import { conversationKey, resolveChannelAgent } from "./tenancy"
import { SLACK_APPROVAL_HEADERS } from "./conversation/approval-context"
import { conversationStub, settingsDo } from "./worker-routes"
import { SLACK_INTAKE_PATH, slackIntakeStub } from "./slack-intake"
import { handleWorkspaceAccessAction, isWorkspaceAccessAction } from "./workspace-access-ingress"

type Event = NonNullable<SlackEventEnvelope["event"]>

const plan = backend.slackIngressPlan
const respond = ({ status, body }: { status: number; body: string }) => new Response(body, { status })
const ok = () => respond(plan("ok"))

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
  const method = plan("method", { method: request.method })
  if (method.action === "respond") return respond(method)
  const gate = plan("gate", { configured: Boolean(env.SLACK_SIGNING_SECRET) })
  if (gate.action === "respond") return respond(gate)
  const timestamp = request.headers.get("x-slack-request-timestamp")
  const signatureHeader = request.headers.get("x-slack-signature")
  // Reserve part of Slack's three-second acknowledgement window for dispatch.
  const input = slackSignatureHeadersValid(timestamp, signatureHeader) ? await boundApiRequest(request, 2_000) : null
  if (input instanceof Response) return input
  const body = input ? await input.text() : ""
  const valid = input !== null && await verifySlackSignature({
    signingSecret: env.SLACK_SIGNING_SECRET ?? "", timestamp, signature: signatureHeader, body,
  })
  const signature = plan("signature", { valid })
  if (signature.action === "respond") return respond(signature)
  return dispatchSigned(body, env, ctx, url)
}

async function dispatchSigned(body: string, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const route = plan("route", { path: url.pathname, canary: Boolean(env.SLACK_CANARY_CHANNEL) })
  if (route.action === "respond") return respond(route)
  if (route.action === "claim") return routeCanary(env, body, url.searchParams.get("kind"), env.SLACK_CANARY_NEW_THREADS)
  if (route.lookup) {
    const decision = await routeCanary(env, body, route.action, route.lookup.newThreads)
    const routeName = decision.ok ? (await decision.json<{ route: string }>()).route : undefined
    const next = plan("canary", { ok: decision.ok, route: routeName })
    if (next.action === "forward") return decision
    if (next.action === "respond") return respond(next)
  }
  if (route.action === "events") return handleEventCallback(body, env, ctx, url)
  return handleInteraction(body, env, ctx)
}

/** A canary-claimed thread answers before the ordinary dispatch: the delegation
 * cannot act outside a thread it previously claimed. */
function routeCanary(env: Env, body: string, kind: string | null, newThreads?: string) {
  return handleSlackCanaryRoute(body, kind, {
    channel: env.SLACK_CANARY_CHANNEL,
    newThreads,
    startTS: env.SLACK_CANARY_START_TS,
    botUserID: env.SLACK_BOT_USER_ID,
    ownership: (action, channel, threadTs) => canaryOwnership(env, action, channel, threadTs),
  })
}

/** The Settings Durable Object owns canary membership; its answer is authoritative. */
async function canaryOwnership(
  env: Env,
  action: "claim" | "lookup",
  channel: string,
  threadTs: string,
): Promise<boolean> {
  const response = await settingsDo(env, "/slack/canary-thread", { action, channel, threadTs })
  const next = plan("ownership", { ok: response.ok, value: response.ok ? await response.json() : undefined })
  if ("error" in next) throw new Error(next.error)
  return next.owned
}

function parseEnvelope(body: string): SlackEventEnvelope | undefined {
  try {
    return JSON.parse(body) as SlackEventEnvelope
  } catch {
    return undefined
  }
}

function replyFacts(event: Event, env: Env) {
  return {
    type: event.type, channel: event.channel, channelType: event.channel_type, thread: event.thread_ts,
    text: event.text, bot: env.SLACK_BOT_USER_ID, codeChannel: env.CODE_CHAT_CHANNEL,
  }
}

// Preserve the runtime's native TypeError for a malformed signed event.
function invalidText(event: Event, env: Env) {
  event.text?.includes(`<@${env.SLACK_BOT_USER_ID}>`)
}

export function wantsReply(event: Event, env: Env): boolean {
  const action = plan("reply", replyFacts(event, env))
  if (action === "invalidText") invalidText(event, env)
  return action === "reply"
}

/**
 * A channel binding selects the agent, which namespaces the conversation (and so
 * its state, checkpoints and account seed). An unbound, invalid or unavailable
 * lookup fails closed and never falls back to a legacy key.
 */
async function resolveConversationKey(env: Env, teamId: string | undefined, channel: string, legacyKey: string): Promise<string> {
  const resolution = await resolveChannelAgent(env, teamId, channel)
  const next = plan("tenancy", { state: resolution.state, mode: "strict" })
  if (next.action === "namespace" && resolution.state === "resolved") return conversationKey(resolution.agent, legacyKey)
  if (next.action === "fail") {
    logEvent(next.log, { channel })
    if (resolution.state === "unavailable" && resolution.cause instanceof Error) throw resolution.cause
    throw new Error(next.error)
  }
  throw new Error("Unexpected tenancy resolution")
}

async function handleEventCallback(body: string, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const payload = parseEnvelope(body)
  const event = payload?.event ?? {}
  const next = plan("envelope", {
    present: Boolean(payload), type: payload?.type, channel: event.channel, ts: event.ts,
    botID: event.bot_id, user: event.user, bot: env.SLACK_BOT_USER_ID,
    subtype: event.subtype, filesLength: event.files?.length,
  })
  if (next.action === "respond") return respond(next)
  if (next.action === "challenge") return Response.json({ challenge: payload?.challenge })
  return dispatchEvent(env, ctx, url, { event, teamID: payload?.team_id, eventID: payload?.event_id })
}

async function dispatchEvent(env: Env, ctx: ExecutionContext, url: URL, { event, teamID, eventID }: SlackEventRequest) {
  if (!admitSlackActor(env, event, teamID)) return ok()
  const target = plan("target", { ...replyFacts(event, env), ts: event.ts, eventID })
  if (target.action === "invalidText") invalidText(event, env)
  if (target.action !== "reply") return ok()

  const dispatch: SlackEventRequest = {
    appUrl: url.origin, eventID: target.eventID, replyTs: target.replyTs, event,
  }
  const accepted = await persistSlackEvent(env, {
    legacyKey: target.legacyKey, teamID, channel: event.channel ?? "",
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
    const access = plan("access", { result })
    if (access.action === "respond") return respond(access)
    const response = await slackIntakeStub(env, key).fetch(`https://settings${SLACK_INTAKE_PATH}`, {
      method: "POST", body: JSON.stringify({ key, teamID, dispatch }), signal: AbortSignal.timeout(access.timeout),
    })
    const intake = plan("intake", { status: response.status, ok: response.ok })
    if (intake.action === "forward") return response
    if (intake.action === "respond") return respond(intake)
    const accepted = await response.json<{ key?: unknown } | null>()
    const receipt = plan("accepted", { key: accepted?.key })
    return receipt.action === "accept" ? receipt.key : respond(receipt)
  } catch {
    return respond(plan("retry"))
  }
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
      method: "POST", body: JSON.stringify(value), headers: SLACK_APPROVAL_HEADERS,
    }),
  }))
  return ok()
}
