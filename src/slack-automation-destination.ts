import { slackDestinationBackend as backend } from "./blood/api-slack-destination"
import type { SlackDestinationConfig as Config } from "./blood/api-slack-destination"
import type { AutomationScope } from "./conversation-state"
import { readBoundedJsonResponse } from "./http-json"
import { slackActorVerdict } from "./slack-auth"
import type { SlackAutomationDestination } from "./slack-automation-destination-contract"

function authorizedSlackDestination(
  raw: string | undefined, key: string | undefined, scope: AutomationScope | null | undefined,
): Config | undefined {
  if (!raw || raw.length > 4096 || !key || !scope) return
  try {
    return backend.slackDestinationConfig(JSON.parse(raw), key, scope)
  } catch { return undefined }
}

export function slackDestinationView({ workspaceHost, channelID, rootTs }: Config): SlackAutomationDestination {
  const url = backend.slackDestinationURL({ workspaceHost, channelID, rootTs })
  return { workspaceHost, channelID, rootTs, url }
}

export interface SlackDestinationBindings {
  key?: string
  env: Partial<Record<"SLACK_AUTOMATION_DESTINATION" | "SLACK_BOT_TOKEN" | "SLACK_BOT_USER_ID" | "SLACK_TEAM_ID" | "SLACK_ALLOWED_CHANNELS", string>>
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
  const identity = await readSlackMetadata(new URL("https://slack.com/api/auth.test"), { method: "POST" }, bearer, signal)
  if (!backend.slackDestinationIdentity(identity, target, botUserID)) return false

  const permalinkURL = new URL("https://slack.com/api/chat.getPermalink")
  permalinkURL.searchParams.set("channel", target.channelID)
  permalinkURL.searchParams.set("message_ts", target.rootTs)
  const result = await readSlackMetadata(permalinkURL, { method: "GET" }, bearer, signal)
  return backend.slackDestinationPermalink(result, target)
}
