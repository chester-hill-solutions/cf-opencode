import type { SlackInteractionPayload } from "./adapters/slack"
import { z } from "zod"
import { WORKSPACE_ACCESS_ACTION, validWorkspaceKey, WORKSPACE_ACCESS_CAPABILITY, WORKSPACE_CONNECT_PATH,
  WORKSPACE_ACCESS_INTERNAL_PATH, WORKSPACE_ACCESS_TURN_ID, randomWorkspaceAccessCapability, SLACK_ACTOR_ID } from "./workspace-access"
import type { Env } from "./env"
import { readBoundedResponseBytes } from "./http-json"
import { logEvent } from "./log"
import { slackAccess } from "./slack-access"
import { agentKeyPrefix, parseConversationKey, resolveChannelAgent, tenancyMode } from "./tenancy"
import { conversationStub, KEY_PATTERN, safeDecode } from "./worker-routes"
import { privateSlackReply } from "./workspace-access-slack"

interface ConnectTarget { key: string; turnID: string }
const actorID = z.string().regex(SLACK_ACTOR_ID)
const actorSchema = z.object({ user: actorID, team: actorID, channel: actorID })
type SlackActor = z.infer<typeof actorSchema>

function connectTarget(key: unknown, turnID: unknown): ConnectTarget | undefined {
  if (typeof key === "string" && KEY_PATTERN.test(key) && typeof turnID === "string" && WORKSPACE_ACCESS_TURN_ID.test(turnID)) {
    return { key, turnID }
  }
  return undefined
}

function pathFor(target: ConnectTarget) {
  return `${WORKSPACE_CONNECT_PATH}/${encodeURIComponent(target.key)}/${target.turnID}`
}

function buttonTarget(raw?: string) {
  try {
    const value = JSON.parse(raw ?? "null") as { key?: unknown; turnID?: unknown } | null
    return connectTarget(value?.key, value?.turnID)
  } catch { return undefined }
}

export function isWorkspaceAccessAction(payload?: SlackInteractionPayload): boolean {
  return payload?.actions?.[0]?.action_id === WORKSPACE_ACCESS_ACTION
}

function signedActor(payload: SlackInteractionPayload) {
  const parsed = actorSchema.safeParse({ user: payload.user?.id, team: payload.team?.id, channel: payload.channel?.id })
  return parsed.success ? parsed.data : undefined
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
  const owner = parseConversationKey(key)
  const resolution = await resolveChannelAgent(env, team, channel)
  switch (resolution.state) {
    case "resolved":
      return Boolean(owner && agentKeyPrefix(owner) === agentKeyPrefix(resolution.agent))
    case "unbound":
      return tenancyMode(env) === "legacy" && !owner
    case "legacy":
      return !owner
    case "invalid":
    case "unavailable":
      return false
  }
}

/** Called only after the Slack signature and canary routing have been checked. */
export async function handleWorkspaceAccessAction(payload: SlackInteractionPayload | undefined, env: Env): Promise<void> {
  if (!payload || !env.SLACK_BOT_TOKEN) return
  const target = buttonTarget(payload.actions?.[0]?.value)
  const actor = signedActor(payload)
  if (!target || !actor) return
  try {
    if (!await canConnect(env, actor, target)) return
    const response = await conversationStub(env, target.key).fetch(`https://conversation${WORKSPACE_ACCESS_INTERNAL_PATH}/link`, {
      method: "POST", body: JSON.stringify({ ...actor, turnID: target.turnID }),
    })
    if (!response.ok) return await privateSlackReply(env.SLACK_BOT_TOKEN, actor, linkRefusal(response.status))
    const { origin, capability, thread } = await response.json() as { origin: string; capability: string; thread?: string }
    const link = new URL(pathFor(target), origin)
    link.hash = capability
    await privateSlackReply(env.SLACK_BOT_TOKEN, actor,
      `<${link.href}|Enter the workspace API key>\nThis private link expires in 10 minutes.`, thread)
  } catch {
    logEvent("workspace_access.private_link_failed")
  }
}

async function canConnect(env: Env, actor: SlackActor, target: ConnectTarget): Promise<boolean> {
  if (await slackAccess(env, actor, target.key, "link") !== "allowed") return false
  return channelOwnsConversation(env, actor.team, actor.channel, target.key)
}

function linkRefusal(status: number): string {
  return status === 403 ? "Only the person who requested this workspace request can connect it."
    : "This workspace access request is unavailable. Try again from the original Slack thread."
}

function page(status: number, message: string, target?: ConnectTarget): Response {
  const nonce = randomWorkspaceAccessCapability()
  const form = target ? `<form action="${pathFor(target)}" method="post">
    <div id="private-link-field">
      <label for="private-link">Private link from Slack</label>
      <input id="private-link" name="link" type="password" required maxlength="1024" autocomplete="off">
    </div>
    <label for="api-key">Workspace API key</label>
    <input id="api-key" name="key" type="password" required maxlength="2048" autocomplete="off" aria-describedby="intro">
    <button type="submit">Connect and continue</button>
  </form>
  <script nonce="${nonce}">
    const token = location.hash.slice(1)
    if (/^[a-f0-9]{64}$/.test(token)) {
      const field = document.getElementById('private-link')
      field.value = token
      field.type = 'hidden'
      document.getElementById('private-link-field').hidden = true
      history.replaceState(null, '', location.pathname)
    }
  </script>` : ""
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Connect workspace</title>
    <style nonce="${nonce}">
      :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5 }
      main { max-inline-size: 30rem; margin: 8vh auto; padding: 1.25rem }
      h1 { line-height: 1.15 }
      label { display: block; font-weight: 600; margin-block-start: 1rem }
      input, button { font: inherit; min-block-size: 3rem; box-sizing: border-box; padding: .5rem .75rem }
      input { inline-size: 100%; margin-block-start: .25rem }
      button { margin-block-start: 1.25rem }
    </style>
    <main><h1>Connect workspace</h1><p id="intro">${message}</p>${form}</main></html>`, {
    // Native form submissions need a same-origin Origin header for the POST check.
    status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow",
      "content-security-policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'` },
  })
}

async function readSubmission(request: Request) {
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return undefined
  try {
    const body = await readBoundedResponseBytes(new Response(request.body, { headers: request.headers }), 8_192, 5_000)
    const fields = new URLSearchParams(new TextDecoder().decode(body))
    const capability = fields.get("link")?.trim().split("#").at(-1) ?? ""
    const key = fields.get("key")?.trim() ?? ""
    return WORKSPACE_ACCESS_CAPABILITY.test(capability) && validWorkspaceKey(key) ? { capability, key } : undefined
  } catch { return undefined }
}

export async function workspaceConnectPage(request: Request, env: Env, url: URL): Promise<Response> {
  const [, key, turnID, extra] = url.pathname.slice(WORKSPACE_CONNECT_PATH.length).split("/")
  const target = extra === undefined ? connectTarget(safeDecode(key ?? ""), turnID) : undefined
  if (!target || url.protocol !== "https:") return page(404, "Open the private link from Slack to connect the workspace.")
  if (request.method === "GET") return page(200, "Enter a workspace API key with read access. The agent will continue in the Slack thread where you asked.", target)
  if (request.method !== "POST" || request.headers.get("origin") !== url.origin) return page(403, "Open the private link from Slack to submit the key.")
  const submission = await readSubmission(request)
  if (!submission) return page(400, "Open your private Slack link again and enter a valid workspace API key.")
  return forwardSubmission(target, env, { ...submission, origin: url.origin })
}

async function forwardSubmission(target: ConnectTarget, env: Env, submission: { capability: string; key: string; origin: string }) {
  try {
    const response = await conversationStub(env, target.key).fetch(`https://conversation${WORKSPACE_ACCESS_INTERNAL_PATH}/submit`, {
      method: "POST", body: JSON.stringify({ ...submission, turnID: target.turnID }),
    })
    if (response.ok) return page(200, "Workspace access confirmed. Return to Slack while the agent continues your request.")
    if (response.status === 410) return page(410, "This link has expired or was already used. Return to Slack to check the request or get a fresh link.")
    if (response.status === 422) return page(422, "The service refused access. Check that the key can read this workspace, then reopen your private link.")
  } catch {
    logEvent("workspace_access.submission_unavailable")
  }
  return page(503, "Workspace access could not be checked right now. Reopen your private Slack link to try again.")
}
