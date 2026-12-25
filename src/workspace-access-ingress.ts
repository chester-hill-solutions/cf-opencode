import type { SlackInteractionPayload } from "./adapters/slack"
import { randomWorkspaceAccessCapability, WORKSPACE_ACCESS_INTERNAL_PATH } from "./workspace-access"
import type { Env } from "./env"
import { readBoundedResponseBytes } from "./http-json"
import { logEvent } from "./log"
import { slackAccess } from "./slack-access"
import { resolveChannelAgent, tenancyMode } from "./tenancy"
import { conversationStub } from "./worker-routes"
import { privateSlackReply } from "./workspace-access-slack"
import { backend } from "./blood/backend"

interface ConnectTarget { key: string; turnID: string }
interface SlackActor { user: string; team: string; channel: string }

export function isWorkspaceAccessAction(payload?: SlackInteractionPayload): boolean {
  return backend.workspaceAccessIngressIsAction({ payload: payload ?? null })
}

/**
 * Whether the channel currently routes to the agent that owns `key`.
 *
 * Strict tenancy denies an unbound channel even for a legacy key: two
 * `undefined`s are not proof of ownership. The explicit legacy mode keeps the
 * pre-tenancy projection, and a namespaced key never matches an unbound channel.
 */
export async function channelOwnsConversation(
  env: Pick<Env, "TENANCY" | "TENANCY_MODE">,
  team: string | undefined,
  channel: string | undefined,
  key: string | undefined,
): Promise<boolean> {
  const resolution = await resolveChannelAgent(env, team, channel)
  return backend.workspaceAccessIngressChannelOwns({
    key: key ?? null,
    resolutionState: resolution.state,
    resolutionAgent: resolution.state === "resolved" ? resolution.agent : null,
    tenancyPresent: false,
    tenancyMode: resolution.state === "unbound" ? tenancyMode(env) : null,
  })
}

/** Called only after the Slack signature and canary routing have been checked. */
export async function handleWorkspaceAccessAction(payload: SlackInteractionPayload | undefined, env: Env): Promise<void> {
  const plan = backend.workspaceAccessIngressActionPlan({
    payload: payload ?? null,
    botTokenPresent: Boolean(env.SLACK_BOT_TOKEN),
  })
  if (!plan.proceed) return
  const { actor, target } = plan
  try {
    if (!await canConnect(env, actor, target)) return
    const body = backend.workspaceAccessIngressLinkPayload({
      user: actor.user, team: actor.team, channel: actor.channel, turnID: target.turnID,
    })
    const response = await conversationStub(env, target.key).fetch(`https://conversation${WORKSPACE_ACCESS_INTERNAL_PATH}/link`, {
      method: "POST", body: JSON.stringify(body),
    })
    if (!response.ok) {
      return await privateSlackReply(env.SLACK_BOT_TOKEN, actor, backend.workspaceAccessIngressLinkRefusal({ status: response.status }))
    }
    const { origin, capability, thread } = await response.json() as { origin: string; capability: string; thread?: string }
    const link = new URL(backend.workspaceAccessIngressTargetPath(target), origin)
    link.hash = capability
    const message = backend.workspaceAccessIngressLinkMessage({ href: link.href })
    await privateSlackReply(env.SLACK_BOT_TOKEN, actor,
      message, thread)
  } catch {
    logEvent("workspace_access.private_link_failed")
  }
}

async function canConnect(env: Env, actor: SlackActor, target: ConnectTarget): Promise<boolean> {
  if (await slackAccess(env, actor, target.key, "link") !== "allowed") return false
  return channelOwnsConversation(env, actor.team, actor.channel, target.key)
}

function page(status: number, message: string, target?: ConnectTarget): Response {
  const nonce = randomWorkspaceAccessCapability()
  const plan = backend.workspaceAccessIngressPage({
    status, message, target: target ?? null, nonce,
  })
  const headers: Record<string, string> = {}
  for (const header of plan.headers) headers[header.name] = header.value
  return new Response(plan.html, { status: plan.status, headers })
}

async function readSubmission(request: Request) {
  if (!backend.workspaceAccessIngressSubmissionType({ contentType: request.headers.get("content-type") })) return undefined
  try {
    const body = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), 8_192, 5_000)
    const parsed = backend.workspaceAccessIngressSubmission({ body: new TextDecoder().decode(body) })
    return parsed.ok ? { capability: parsed.capability, key: parsed.key } : undefined
  } catch { return undefined }
}

export async function workspaceConnectPage(request: Request, env: Env, url: URL): Promise<Response> {
  const route = backend.workspaceAccessIngressConnectRoute({
    method: request.method,
    pathname: url.pathname,
    protocol: url.protocol,
    originHeader: request.headers.get("origin"),
    urlOrigin: url.origin,
  })
  if (route.action === "page") return page(route.page.status, route.page.message, route.page.target ?? undefined)
  const submission = await readSubmission(request)
  if (!submission) return page(route.page.status, route.page.message)
  return forwardSubmission(route.target, env, { ...submission, origin: url.origin })
}

async function forwardSubmission(target: ConnectTarget, env: Env, submission: { capability: string; key: string; origin: string }) {
  try {
    const body = backend.workspaceAccessIngressSubmitPayload({
      capability: submission.capability,
      key: submission.key,
      origin: submission.origin,
      turnID: target.turnID,
    })
    const response = await conversationStub(env, target.key).fetch(`https://conversation${WORKSPACE_ACCESS_INTERNAL_PATH}/submit`, {
      method: "POST", body: JSON.stringify(body),
    })
    const plan = backend.workspaceAccessIngressForwardPlan({ ok: response.ok, status: response.status })
    if (plan.status !== 503) return page(plan.status, plan.message)
  } catch {
    logEvent("workspace_access.submission_unavailable")
  }
  const fallback = backend.workspaceAccessIngressForwardPlan({ ok: false, status: 503 })
  return page(fallback.status, fallback.message)
}