import { authority, budgetOverrides, dailyHeadroom, needsHeadroom, scopeRefusal } from "./blood/api-objective-authority"
import { resolveBranchScope } from "./branch-grant"
import type { Env } from "./env"
import {
  decideObjectiveAuthority, denyObjective,
  type ObjectiveAuthorityInput, type ObjectiveDecision, type ObjectiveIntent,
} from "./objective-authority"
import { parseConversationKey, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { ownerIdentity } from "./workspace-owner-identity"

type AuthorityEnv = Pick<Env,
  "TENANCY" | "TENANCY_MODE" | "API_TOKEN" | "MCP_TOKEN" | "BRANCH_MCP_GRANTS" | "WORKSPACE_PINNED_STARTS" | "SETTINGS">
export type ObjectiveSnapshot = Pick<ObjectiveAuthorityInput, "policyRevision" | "parent" | "grant" | "budget">
type LoadSnapshot = (query: { actor: AgentRef; subjectID: string; intent: ObjectiveIntent }) => Promise<ObjectiveSnapshot | undefined>

// Advisory preflight only. A paid turn still needs the existing atomic
// Settings reservation at admission. This check never acquires a hold.
async function checkHeadroom(env: AuthorityEnv, actor: AgentRef, requestedUSD: number) {
  if (!needsHeadroom(requestedUSD)) return undefined
  try {
    const service = env.SETTINGS.getByName(agentSettingsName(actor))
    const [config, today] = await Promise.all([service.fetch(authority.settings), service.fetch(authority.usage)])
    if (!config.ok || !today.ok) return authority.budget[1]
    const [limits, totals] = await Promise.all([config.json(), today.json()])
    return dailyHeadroom(limits, totals, requestedUSD)
  } catch { return authority.budget[1] }
}

async function evaluate(input: ObjectiveAuthorityInput, refusal: Awaited<ReturnType<typeof checkHeadroom>>) {
  const decision = await decideObjectiveAuthority(input)
  if (refusal && budgetOverrides(decision.decision === "deny")) return { ...decision, decision: "deny" as const, reason: refusal }
  return decision
}

/** Internal host check. A branch credential identifies a delegated agent.
 * It never establishes that an owner approved this objective. Re-read the
 * verified owner incarnation and host-held delegation on every attempt,
 * including recovery. Never use a caller-provided loader or cached decision. */
export async function checkObjectiveAuthority(
  request: Request, env: AuthorityEnv, intent: ObjectiveIntent, load: LoadSnapshot,
): Promise<ObjectiveDecision> {
  try {
    if (env.WORKSPACE_PINNED_STARTS !== authority.pinned) return denyObjective(authority.branch)
    const scope = await resolveBranchScope(request, env)
    if (scope instanceof Response) return denyObjective(scopeRefusal(scope.status))
    const actor = parseConversationKey(scope.branches.find(branch => branch.slot === intent.slot)?.key)
    if (!actor) return denyObjective(authority.slot)
    const owner = await ownerIdentity(env, actor)
    if (!owner) return denyObjective(authority.owner)
    const subjectID = owner.hash
    const snapshot = await load({ actor, subjectID, intent })
    if (!snapshot) return denyObjective(authority.unavailable)
    const refusal = await checkHeadroom(env, actor, snapshot.budget.requestedUSD)
    return await evaluate({ ...snapshot, scope, actor, subjectID, intent, now: Date.now() }, refusal)
  } catch { return denyObjective(authority.unavailable) }
}
