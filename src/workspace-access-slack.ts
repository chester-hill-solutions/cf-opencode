import { workspaceAccessIngressBackend as backend } from "./blood/api-workspace-access-ingress"
import { readBoundedJsonResponse } from "./http-json"

/** Private messages in the same Slack thread as the consent request. */
export async function privateSlackReply(token: string | undefined, actor: { channel: string; user: string }, text: string, thread?: string) {
  const plan = backend.workspacePrivateReply(Boolean(token))
  if (plan.error !== null) throw new Error(plan.error)
  const response = await fetch(plan.url, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(plan.timeout),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ channel: actor.channel, user: actor.user, text, thread_ts: thread, ...plan.flags }),
  })
  // Bun includes this exact read expression in the native TypeError for JSON null.
  const ack = response.ok && (await readBoundedJsonResponse(response, 16_384, 5_000) as { ok?: boolean }).ok
  if (!backend.workspacePrivateReplyAck(response.ok, ack)) throw new Error(plan.failure)
}
