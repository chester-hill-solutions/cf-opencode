import { z } from "zod"
import { resolveBranchScope } from "./branch-grant"
import type { Env } from "./env"
import {
  decideObjectiveAuthority, denyObjective, exceedsObjectiveBudget,
  type ObjectiveAuthorityInput, type ObjectiveDecision, type ObjectiveIntent,
} from "./objective-authority"
import { parseConversationKey, type AgentRef } from "./tenancy"
import { agentSettingsName } from "./vault"
import { ownerIdentity } from "./workspace-owner-identity"

type AuthorityEnv = Pick<Env,
  "TENANCY" | "TENANCY_MODE" | "API_TOKEN" | "MCP_TOKEN" | "BRANCH_MCP_GRANTS" | "WORKSPACE_PINNED_STARTS" | "SETTINGS">
export type ObjectiveSnapshot = Pick<ObjectiveAuthorityInput, "policyRevision" | "parent" | "grant" | "budget">
type LoadSnapshot = (query: { actor: AgentRef; subjectID: string; intent: ObjectiveIntent }) => Promise<ObjectiveSnapshot | undefined>

const settings = z.object({ dailyBudgetUSD: z.number().finite().nonnegative() })
const usage = z.object({
  date: z.string(), admittedUSD: z.number().finite().nonnegative(), historicalUsageUnreconciled: z.literal(false),
})

// Advisory preflight only. A paid turn still needs the existing atomic
// Settings reservation at admission. This check never acquires a hold.
async function checkHeadroom(env: AuthorityEnv, actor: AgentRef, requestedUSD: number) {
  if (requestedUSD === 0) return undefined
  try {
    const service = env.SETTINGS.getByName(agentSettingsName(actor))
    const [config, today] = await Promise.all([service.fetch("https://settings/get"), service.fetch("https://settings/usage/today")])
    if (!config.ok || !today.ok) return "budget_unavailable"
    const [limits, totals] = await Promise.all([config.json(), today.json()])
    const { dailyBudgetUSD } = settings.parse(limits)
    const { admittedUSD, date } = usage.parse(totals)
    if (date !== new Date().toISOString().slice(0, 10)) return "budget_unavailable"
    if (dailyBudgetUSD > 0 && exceedsObjectiveBudget(admittedUSD + requestedUSD, dailyBudgetUSD)) return "budget_exhausted"
    return undefined
  } catch { return "budget_unavailable" }
}

async function evaluate(input: ObjectiveAuthorityInput, refusal: Awaited<ReturnType<typeof checkHeadroom>>) {
  const decision = await decideObjectiveAuthority(input)
  if (refusal && decision.decision !== "deny") return { ...decision, decision: "deny" as const, reason: refusal }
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
    if (env.WORKSPACE_PINNED_STARTS !== "true") return denyObjective("branch_denied")
    const scope = await resolveBranchScope(request, env)
    if (scope instanceof Response) return denyObjective(scope.status === 503 ? "authority_unavailable" : "branch_denied")
    const actor = parseConversationKey(scope.branches.find(branch => branch.slot === intent.slot)?.key)
    if (!actor) return denyObjective("slot_denied")
    const owner = await ownerIdentity(env, actor)
    if (!owner) return denyObjective("subject_mismatch")
    const subjectID = owner.hash
    const snapshot = await load({ actor, subjectID, intent })
    if (!snapshot) return denyObjective("authority_unavailable")
    const refusal = await checkHeadroom(env, actor, snapshot.budget.requestedUSD)
    return await evaluate({ ...snapshot, scope, actor, subjectID, intent, now: Date.now() }, refusal)
  } catch { return denyObjective("authority_unavailable") }
}
