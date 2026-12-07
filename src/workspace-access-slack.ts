import { readBoundedJsonResponse } from "./http-json"

/** Private messages in the same Slack thread as the consent request. */
export async function privateSlackReply(token: string | undefined, actor: { channel: string; user: string }, text: string, thread?: string) {
  if (!token) throw new Error("Slack delivery is unavailable")
  const response = await fetch("https://slack.com/api/chat.postEphemeral", {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ channel: actor.channel, user: actor.user, text, thread_ts: thread, unfurl_links: false, unfurl_media: false }),
  })
  if (!response.ok || (await readBoundedJsonResponse(response, 16_384, 5_000) as { ok?: boolean }).ok !== true) {
    throw new Error("Slack did not acknowledge the private reply")
  }
}
