/**
 * Slack ingress policy once tenancy is bound.
 *
 * A resolver miss or outage is not a licence to fall back to the legacy key:
 * that key reaches global settings, the vault and the legacy account seed.
 * Both cases refuse and tell the thread why, outside the conversation DO.
 */
import type { SlackEventEnvelope } from "./adapters/slack"
import type { Env } from "./env"
import { logEvent } from "./log"
import { resolveAgentForChannel, type AgentRef } from "./tenancy"

type SlackEventAgentResolution =
  | { ok: true; agent: AgentRef | undefined }
  | { ok: false }

export async function resolveSlackEventAgent(
  env: Env,
  teamID: string | undefined,
  event: NonNullable<SlackEventEnvelope["event"]> & { channel: string },
  ctx: ExecutionContext,
): Promise<AgentRef | undefined | false> {
  if (!env.TENANCY) return undefined
  let resolution: SlackEventAgentResolution
  try {
    resolution = { ok: true, agent: await resolveAgentForChannel(env, teamID, event.channel) }
  } catch {
    logEvent("tenancy.resolve_failed")
    resolution = { ok: false }
  }
  if (resolution.ok && resolution.agent) return resolution.agent
  ctx.waitUntil(postSlackTenancyNotice(env, event, resolution))
  return false
}

async function postSlackTenancyNotice(
  env: Env,
  event: NonNullable<SlackEventEnvelope["event"]>,
  resolution: SlackEventAgentResolution,
): Promise<void> {
  const text = resolution.ok
    ? "This channel isn't connected to an agent yet, so I didn't run that. An operator can connect it in the workspace settings."
    : "I couldn't confirm which agent this channel belongs to, so nothing ran. Try again shortly."
  if (resolution.ok) logEvent("tenancy.unbound", { channel: event.channel })
  if (!env.SLACK_BOT_TOKEN) return
  try {
    await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: event.channel, ...(event.thread_ts ? { thread_ts: event.thread_ts } : {}), text }),
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    logEvent("slack.event.feedback_failed")
  }
}
