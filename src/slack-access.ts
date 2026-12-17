import type { Env } from "./env"
import { admitSlackActor } from "./slack-actor"
import { fetchChannelMembers } from "./slack-auth"
import type { SlackPolicy } from "./slack-policy"
import { agentKeyPrefix, parseConversationKey } from "./tenancy"
import { workspaceAction, workspaceDirectory } from "./workspace-team-store"

export type ActorEnv = Pick<Env, "SLACK_TEAM_ID" | "SLACK_ALLOWED_USERS" | "SLACK_ALLOWED_CHANNELS" | "SLACK_BOT_TOKEN"> & Partial<Pick<Env, "SETTINGS">>
interface Principal { user?: string; channel?: string; team?: string }
interface Access { teamID: string; bindings: string[]; policy: SlackPolicy | null }
type Result = "allowed" | "denied" | "retry"
type Phase = "intake" | "dispatch" | "approval" | "link" | "history"

function permits(policy: SlackPolicy, channel: string, user: string) {
  if (!policy.channelIDs.includes(channel) || (channel.startsWith("D") && !policy.allowDMs)) return false
  return policy.mode === "members" || (policy.mode === "selected" && policy.userIDs.includes(user))
}

async function currentMember(env: ActorEnv, channel: string, user: string): Promise<Result> {
  const signal = AbortSignal.timeout(5000)
  const members = await fetchChannelMembers(channel, env.SLACK_BOT_TOKEN ?? "", (input, init) => fetch(input, { ...init, signal }))
  if (!members) return "retry"
  return members.has(user) ? "allowed" : "denied"
}

/** Signed, previously bound channels retain their behavior until explicit
 * setup. A saved allowlist pins binding creation time, even for DMs. */
export async function slackAccess(env: ActorEnv, actor: Principal, key: string | undefined, phase: Phase): Promise<Result> {
  if (!admitSlackActor(env, actor, actor.team)) return "denied"
  const agent = parseConversationKey(key)
  if (!agent) return phase === "history" ? "denied" : "allowed"
  if (!validTarget(actor, key, agentKeyPrefix(agent))) return "denied"
  if (!env.SETTINGS) return "retry"
  try {
    const response = await workspaceDirectory({ SETTINGS: env.SETTINGS }, agent.tenantID).fetch(workspaceAction("slack-check"), {
      method: "POST", body: JSON.stringify({ agentID: agent.agentID }),
    })
    if (!response.ok) return "retry"
    const result = await response.json<Access>()
    return result.policy === null ? legacyAccess(env, actor, phase) : verifyPolicy(env, actor, result, phase)
  } catch { return "retry" }
}

// Legacy delivery did not require membership. An additional read always does.
function legacyAccess(env: ActorEnv, actor: Principal, phase: Phase): Result | Promise<Result> {
  if (phase !== "history") return "allowed"
  return actor.channel && actor.user ? currentMember(env, actor.channel, actor.user) : "denied"
}

async function verifyPolicy(env: ActorEnv, actor: Principal, access: Access, phase: Phase): Promise<Result> {
  const { channel, user } = actor
  if (!channel || !user || actor.team !== access.teamID || !access.bindings.includes(channel)) return "denied"
  if (!access.policy) return "denied"
  if (!permits(access.policy, channel, user)) return "denied"
  if (phase === "approval" || phase === "intake") return "allowed"
  return currentMember(env, channel, user)
}

function validTarget({ user, channel }: Principal, key: string | undefined, prefix: string) {
  return Boolean(user && channel && key?.startsWith(prefix + channel + ":"))
}
