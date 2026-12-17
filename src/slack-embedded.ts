// Alternative Worker entrypoint. The default index does not import the SDK.
import { Conversation as Controller } from "./conversation"
import type { Env } from "./env"
import { slackHost, selectSlackHost } from "./conversation/slack-host"
import { slackHistorySource } from "./slack-history-source"
import { parseSlackCommand } from "./slack-command-format"
import type { SlackEventRequest } from "./conversation/requests"
export { default, Settings, BrokerEgress, GitEgress, ProviderEgress, WorkspaceEgress } from "./index"

function supported(event: SlackEventRequest, key: string, bot?: string) {
  if (!slackHistorySource(key, event) || event.event.files?.length) return false
  const text = event.event.text ?? ""
  const command = parseSlackCommand(bot ? text.replaceAll(`<@${bot}>`, "") : text)
  return !command || (command.name === "stop" && !command.args)
}

export class Conversation extends Controller {
  private readonly isolatedKey?: string

  constructor(ctx: DurableObjectState, env: Env & { SLACK_EMBEDDED_KEY?: string }) {
    const key = selectSlackHost(ctx, env)
    super(ctx, env, key ? slackHost(ctx, key, env) : undefined)
    this.isolatedKey = key
  }

  override async fetch(request: Request) {
    if (!this.isolatedKey) return super.fetch(request)
    if (request.method !== "POST" || request.url !== "https://conversation/slack" ||
        request.headers.get("x-conversation-key") !== this.isolatedKey) return new Response(null, { status: 403 })
    const event = await request.clone().json<SlackEventRequest>()
    if (!supported(event, this.isolatedKey, this.env.SLACK_BOT_USER_ID)) return new Response(null, { status: 403 })
    return super.fetch(request)
  }
}
