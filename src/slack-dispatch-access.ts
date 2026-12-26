import { logEvent } from "./log"
import { slackAccess, type ActorEnv } from "./slack-access"
import { admitSlackActor } from "./slack-actor"
import { agentKeyPrefix, resolveChannelAgent, type TenancyEnv } from "./tenancy"

interface DispatchIdentity {
  key: string
  teamID?: string
  user?: string
  channel: string
}

/**
 * A receipt can outlive a binding or policy change. Recheck current access
 * only. Callers remain responsible for binding the event to its thread and turn.
 */
export async function slackDispatchAccess(
  env: ActorEnv & TenancyEnv, { key, teamID, user, channel }: DispatchIdentity,
  phase: "dispatch" | "history" = "dispatch",
): Promise<"allowed" | "denied" | "retry"> {
  const actor = { user, channel, team: teamID }
  if (!admitSlackActor(env, actor, teamID)) return "denied"
  const resolution = await resolveChannelAgent(env, teamID, channel)
  if (resolution.state === "unavailable") {
    logEvent("tenancy.unavailable", { conversationKey: key })
    return "retry"
  }
  if (resolution.state !== "resolved" || !key.startsWith(agentKeyPrefix(resolution.agent))) return "denied"
  return slackAccess(env, actor, key, phase)
}
