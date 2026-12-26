import type { Conversation } from "../../src/conversation"
import type { ConversationSlackAdapter } from "../../src/conversation/slack-adapter"
import { slackHistorySource } from "../../src/slack-history-source"

export function slackDeadline(instance: Conversation, key: string, target: { channel: string; replyTs: string }) {
  const adapter = Reflect.get(instance, "slackAdapter") as ConversationSlackAdapter
  let reply = ""
  adapter.postChunked = async (_, text) => { reply = text }
  const event = { type: "app_mention", channel: target.channel, ts: target.replyTs, user: "U123", text: "Work" }
  const input = { event, replyTs: target.replyTs, teamID: "T123", eventID: "Ev123" }
  const source = slackHistorySource(key, input)
  if (!source) throw new Error("Expected a valid Slack source")
  async function status(thread = target.replyTs, teamID = input.teamID) {
    reply = ""
    await adapter.handleControl("!status", {
      event: { ...event, ts: "124.2", thread_ts: thread, text: "!status" }, replyTs: thread, teamID, eventID: "Ev124",
    }, { ...target, replyTs: thread })
    return reply
  }
  return { status, source }
}
