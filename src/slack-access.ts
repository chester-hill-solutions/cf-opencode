import type { PolicyFacts } from "./blood/api-slack-access"
import type { Env } from "./env"
import { admitSlackActor } from "./slack-actor"
import { fetchChannelMembers } from "./slack-auth"
import type { SlackPolicy } from "./slack-policy"
import { slackAccessBackend as backend } from "./blood/api-slack-access"
import { workspaceAction, workspaceDirectory } from "./workspace-team-store"

export type ActorEnv = Pick<Env, "SLACK_TEAM_ID" | "SLACK_ALLOWED_USERS" | "SLACK_ALLOWED_CHANNELS" | "SLACK_BOT_TOKEN"> & Partial<Pick<Env, "SETTINGS">>
interface Principal { user?: string; channel?: string; team?: string }
interface Access { teamID: string; bindings: string[]; policy: SlackPolicy | null }
type Result = "allowed" | "denied" | "retry"
type Phase = "intake" | "dispatch" | "approval" | "link" | "history"

async function currentMember(env: ActorEnv, channel: string, user: string): Promise<Result> {
  const signal = AbortSignal.timeout(5000)
  const members = await fetchChannelMembers(channel, env.SLACK_BOT_TOKEN ?? "", (input, init) => fetch(input, { ...init, signal }))
  return backend.slackAccessPlan("member", { member: members?.has(user) })
}

/** Signed, previously bound channels retain their behavior until explicit
 * setup. A saved allowlist pins binding creation time, even for DMs. */
export async function slackAccess(env: ActorEnv, actor: Principal, key: string | undefined, phase: Phase): Promise<Result> {
  if (!admitSlackActor(env, actor, actor.team)) return "denied"
  const agent = backend.slackAccessPlan("target", { key, channel: actor.channel, user: Boolean(actor.user) })
  if (typeof agent === "string") return phase === "history" ? "denied" : agent
  if (!env.SETTINGS) return "retry"
  try {
    const response = await workspaceDirectory({ SETTINGS: env.SETTINGS }, agent.tenantID).fetch(workspaceAction("slack-check"), {
      method: "POST", body: JSON.stringify({ agentID: agent.agentID }),
    })
    if (!response.ok) return "retry"
    const result = await response.json<Access>()
    // Read policy inside the directory catch. Later list errors reject the
    // returned promise, as distinct from directory failures which retry.
    if (result.policy === null) return legacyAccess(env, actor, phase)
    return verifyPolicy(env, actor, result, { policy: result.policy, phase })
  } catch { return "retry" }
}

// Legacy delivery did not require membership. An additional read always does.
function legacyAccess(env: ActorEnv, actor: Principal, phase: Phase): Result | Promise<Result> {
  if (phase !== "history") return "allowed"
  return actor.channel && actor.user ? currentMember(env, actor.channel, actor.user) : "denied"
}

interface PolicyContext { policy: SlackPolicy | null; phase: Phase }

function policyFacts({ channel, user, team }: Principal, access: Access, { policy, phase }: PolicyContext): PolicyFacts {
  return {
    nullPolicy: policy === null, configured: Boolean(policy),
    principal: Boolean(channel && user), sameTeam: team === access.teamID,
    dm: Boolean(channel?.startsWith("D")), allowDMs: Boolean(policy?.allowDMs),
    mode: typeof policy?.mode === "string" ? policy.mode : undefined, phase,
  }
}

async function verifyPolicy(env: ActorEnv, actor: Principal, access: Access, context: PolicyContext): Promise<Result> {
  const { channel = "", user = "" } = actor
  const { policy } = context
  const facts = policyFacts(actor, access, context)
  // At most three list probes followed by the terminal decision.
  for (let step = 0; step <= 3; step++) {
    const plan = backend.slackAccessPlan("policy", facts)
    switch (plan) {
      case "bindings": facts.bound = access.bindings.includes(channel); break
      case "channels": if (policy) facts.channelListed = policy.channelIDs.includes(channel); break
      case "users": if (policy) facts.userListed = policy.userIDs.includes(user); break
      case "membership": return currentMember(env, channel, user)
      default: return plan
    }
  }
  throw new Error("Unexpected Slack access plan")
}
