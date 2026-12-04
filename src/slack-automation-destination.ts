import { z } from "zod"
import { KEY_PATTERN } from "./conversation-key"
import type { AutomationScope } from "./conversation-state"
import { readBoundedJsonResponse } from "./http-json"
import type { Env } from "./env"
import { slackActorVerdict } from "./slack-auth"
import type { SlackAutomationDestination } from "./slack-automation-destination-contract"

const scopeID = z.string().min(1).max(256)
const destinationConfig = z.strictObject({
  conversationKey: z.string().regex(KEY_PATTERN),
  profileID: scopeID,
  bindingID: scopeID.nullable(),
  teamID: z.string().regex(/^T[A-Z0-9]{2,31}$/),
  workspaceHost: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.slack\.com$/),
  channelID: z.string().regex(/^C[A-Z0-9]{2,31}$/),
  rootTs: z.string().regex(/^\d{10}\.\d{6}$/),
})

type Config = z.infer<typeof destinationConfig>

function authorizedSlackDestination(
  raw: string | undefined, key: string | undefined, scope: AutomationScope | null | undefined,
): Config | undefined {
  if (!raw || raw.length > 4096 || !key || !scope) return
  try {
    const parsed = destinationConfig.safeParse(JSON.parse(raw))
    if (!parsed.success) return
    const target = parsed.data
    if (target.conversationKey === key && target.profileID === scope.profileID && target.bindingID === scope.bindingID) return target
    return undefined
  } catch { return undefined }
}

export function slackDestinationView({ workspaceHost, channelID, rootTs }: Config): SlackAutomationDestination {
  const url = `https://${workspaceHost}/archives/${channelID}/p${rootTs.replace(".", "")}`
  return { workspaceHost, channelID, rootTs, url }
}

export interface SlackDestinationBindings {
  key?: string
  env: Pick<Env, "SLACK_AUTOMATION_DESTINATION" | "SLACK_BOT_TOKEN" | "SLACK_BOT_USER_ID" | "SLACK_TEAM_ID" | "SLACK_ALLOWED_CHANNELS">
}

export function resolveSlackDestination(bindings: SlackDestinationBindings | undefined, scope: AutomationScope | null) {
  if (!bindings) return
  const { key, env } = bindings
  const target = authorizedSlackDestination(env.SLACK_AUTOMATION_DESTINATION, key, scope)
  if (!target || !env.SLACK_BOT_TOKEN) return
  if (slackActorVerdict({ teamId: target.teamID, channelId: target.channelID,
    allowedTeams: env.SLACK_TEAM_ID, allowedChannels: env.SLACK_ALLOWED_CHANNELS }) !== "allow") return
  return { target, view: slackDestinationView(target), token: env.SLACK_BOT_TOKEN, botUserID: env.SLACK_BOT_USER_ID }
}

const authentication = z.object({ ok: z.literal(true), team_id: z.string(), url: z.string(), user_id: z.string().min(1), bot_id: z.string().regex(/^B[A-Z0-9]{2,31}$/) })
const rootPermalink = z.object({ ok: z.literal(true), channel: z.string(), permalink: z.string() })

async function readSlackMetadata(url: URL, options: RequestInit, bearer: string, signal: AbortSignal): Promise<unknown> {
  const result = await fetch(url, { ...options, headers: { authorization: `Bearer ${bearer}` }, signal, redirect: "manual" })
  if (!result.ok) {
    void result.body?.cancel().catch(() => {})
    throw new Error("Slack metadata unavailable")
  }
  return readBoundedJsonResponse(result, 8192, 3500)
}

/** Confirm the installed workspace and exact configured root using metadata only. */
export async function verifySlackRoot(target: Config, bearer: string, botUserID: string | undefined, requestSignal: AbortSignal): Promise<boolean> {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(6000)])
  const identity = authentication.safeParse(await readSlackMetadata(new URL("https://slack.com/api/auth.test"), { method: "POST" }, bearer, signal))
  if (!identity.success || identity.data.team_id !== target.teamID || identity.data.url !== `https://${target.workspaceHost}/`) return false
  if (botUserID && identity.data.user_id !== botUserID) return false

  const permalinkURL = new URL("https://slack.com/api/chat.getPermalink")
  permalinkURL.searchParams.set("channel", target.channelID)
  permalinkURL.searchParams.set("message_ts", target.rootTs)
  const result = rootPermalink.safeParse(await readSlackMetadata(permalinkURL, { method: "GET" }, bearer, signal))
  return Boolean(result.success && result.data.channel === target.channelID && result.data.permalink === slackDestinationView(target).url)
}
