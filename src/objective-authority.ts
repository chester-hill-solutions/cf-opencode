import { z } from "zod"
import { branchGrant, branchSlot, type BranchScope } from "./branch-grant"
import { sha256Hex } from "./control-auth"
import { conversationKey, type AgentRef } from "./tenancy"
import { parseWorkspaceRepositorySelection, sameWorkspaceRepositorySelection } from "./workspace-repository"

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
const amount = z.number().nonnegative().finite()
const timestamp = z.int().nonnegative().max(8_640_000_000_000_000)
const operation = z.enum(["claim", "dispatch", "recover", "cancel", "accept", "deliver", "incorporate", "receipt", "publish"])
const actor = branchGrant.pick({ tenantID: true, agentID: true })
const subject = { subjectID: id, actor }
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const limits = {
  ...subject, id, objectiveID: id, policyRevision: id, expiresAt: timestamp, revoked: z.boolean(),
  operations: z.array(operation).min(1).max(operation.options.length).refine(v => new Set(v).size === v.length),
  budgetUSD: amount, audience: id,
}
const parent = branchGrant.pick({
  runID: true, repository: true, baseBranch: true, expectedBaseCommit: true, slots: true,
}).extend(limits)
const grant = z.strictObject({ ...limits, parentID: id, taskID: id, slot: branchSlot, digest })
const request = z.strictObject({
  objectiveID: id, taskID: id, grantID: id, slot: branchSlot, audience: id, operation,
  // The approved task or exact proposed effect, computed by the host.
  digest,
})
const facts = z.strictObject({
  ...subject, now: timestamp, policyRevision: id, parent, grant, intent: request,
  budget: z.strictObject({ spentUSD: amount, reservedUSD: amount, requestedUSD: amount }),
})

export type ObjectiveParent = z.infer<typeof parent>
export type ObjectiveGrant = z.infer<typeof grant>
export type ObjectiveIntent = z.infer<typeof request>
export type ObjectiveAuthorityInput = z.infer<typeof facts> & { scope: BranchScope }

type Facts = z.infer<typeof facts>
const branch = z.strictObject({
  slot: branchSlot, key: z.string().min(1).max(256),
  selection: z.strictObject({
    repository: z.string().max(256), baseBranch: z.string().max(256),
    expectedBaseCommit: digest.or(z.string().regex(/^[a-f0-9]{40}$/)), workingBranch: z.string().max(256),
  }),
})
const scoped = branchGrant.pick({
  runID: true, expiresAt: true, repository: true, baseBranch: true, expectedBaseCommit: true,
}).extend({ branches: z.array(branch).min(1).max(8) })

function sameActor(a: AgentRef, b: AgentRef) {
  return a.tenantID === b.tenantID && a.agentID === b.agentID
}

function identityReason({ subjectID, actor, parent, grant, policyRevision, now }: Facts) {
  if (parent.revoked) return "parent_revoked"
  if (grant.revoked) return "grant_revoked"
  if (Math.min(parent.expiresAt, grant.expiresAt) <= now) return "expired"
  if (parent.subjectID !== subjectID || grant.subjectID !== subjectID) return "subject_mismatch"
  if (!sameActor(parent.actor, actor) || !sameActor(grant.actor, actor)) return "actor_mismatch"
  if (grant.policyRevision !== policyRevision || parent.policyRevision !== policyRevision) return "policy_changed"
  return undefined
}

function grantReason({ parent, grant, intent }: Facts) {
  if (grant.parentID !== parent.id || parent.id === grant.id || grant.id !== intent.grantID) return "grant_mismatch"
  if (parent.objectiveID !== grant.objectiveID || grant.objectiveID !== intent.objectiveID) return "objective_mismatch"
  if (grant.taskID !== intent.taskID || grant.digest !== intent.digest) return "task_mismatch"
  if (grant.audience !== parent.audience || intent.audience !== grant.audience) return "audience_mismatch"
  return undefined
}

function narrowingReason({ parent, grant, intent }: Facts) {
  if (grant.expiresAt > parent.expiresAt || grant.budgetUSD > parent.budgetUSD) return "limit_expanded"
  if (!grant.operations.every(op => parent.operations.includes(op))) return "operation_expanded"
  if (!grant.operations.includes(intent.operation)) return "operation_denied"
  if (!parent.slots.includes(grant.slot) || grant.slot !== intent.slot) return "slot_denied"
  return undefined
}

// Match Settings reservation rounding without treating zero as unlimited.
export function exceedsObjectiveBudget(admitted: number, limit: number) {
  if (!Number.isFinite(admitted)) return true
  const tolerance = Number.EPSILON * Math.max(admitted, limit) * 2
  return admitted - limit > tolerance
}

// Objective headroom is a conservative intersection. No extra counter, paid
// exception or reset on retry. A local zero-dollar ceiling is a hard limit.
function budgetReason({ grant, intent, budget }: Facts) {
  const { spentUSD, reservedUSD, requestedUSD } = budget
  // The existing ConversationBudgetReservations hold is $0.10 per dispatch.
  if (intent.operation === "dispatch" && requestedUSD < 0.1) return "missing_bound"
  if (requestedUSD === 0) return undefined // read/cancel remain available after exhaustion
  if (exceedsObjectiveBudget(spentUSD + reservedUSD + requestedUSD, grant.budgetUSD)) return "budget_exhausted"
  return undefined
}

async function scopeReason({ actor, parent, grant, now }: Facts, scope: z.infer<typeof scoped>) {
  if (Date.parse(scope.expiresAt) <= now) return "branch_expired"
  const { runID, repository, baseBranch, expectedBaseCommit } = parent
  if (scope.runID !== runID || scope.repository !== repository || scope.baseBranch !== baseBranch ||
    scope.expectedBaseCommit !== expectedBaseCommit) return "resource_mismatch"
  const targets = scope.branches.filter(item => item.slot === grant.slot)
  const target = targets[0]
  if (targets.length !== 1 || !target) return "slot_denied"
  // Match branchScope's token-independent resource ID, plus the separate
  // commit pin. A rotated single-slot credential may recover the same slot.
  const hash = await sha256Hex(JSON.stringify([runID, actor.tenantID, actor.agentID, repository, baseBranch]))
  if (target.key !== conversationKey(actor, "branch:" + hash + ":" + grant.slot)) return "actor_mismatch"
  const selection = parseWorkspaceRepositorySelection(target.selection)
  if (!sameWorkspaceRepositorySelection(selection, {
    repository, baseBranch, expectedBaseCommit, workingBranch: "aboiteau/" + hash + "/" + grant.slot,
  })) return "resource_mismatch"
  return undefined
}

type Refusal = ReturnType<typeof identityReason | typeof grantReason | typeof narrowingReason | typeof budgetReason> |
  Awaited<ReturnType<typeof scopeReason>> | "invalid_input" | "authority_unavailable" | "branch_denied" | "budget_unavailable"
export type ObjectiveDecision = {
  decision: "allow" | "deny" | "require_approval"
  reason: Exclude<Refusal, undefined> | "within_scope" | "review_required"
  policyRevision: string | null
  fingerprint: string | null
}

export function denyObjective(reason: Exclude<Refusal, undefined>): ObjectiveDecision {
  return { decision: "deny", reason, fingerprint: null, policyRevision: null }
}

async function decision(frozen: Facts, reason: Refusal): Promise<ObjectiveDecision> {
  // Only immutable identity enters the contract fingerprint. Rechecking
  // expiry, spend and live membership must never use a stored decision.
  const { subjectID, actor, parent, grant, intent, policyRevision } = frozen
  const fingerprint = await sha256Hex(JSON.stringify(["objective-v1", subjectID, actor, parent, grant, intent]))
  if (reason) return { decision: "deny", reason, fingerprint, policyRevision }
  if (intent.operation === "publish") return { decision: "require_approval", reason: "review_required", fingerprint, policyRevision }
  return { decision: "allow", reason: "within_scope", fingerprint, policyRevision }
}

/** Deterministic evaluation for trusted host snapshots and synthetic replay.
 * This result is evidence only. Never take the snapshot from a request body. */
export async function decideObjectiveAuthority(input: ObjectiveAuthorityInput): Promise<ObjectiveDecision> {
  try {
    const { scope, ...snapshot } = input
    const frozen = facts.parse(snapshot)
    const selected = scoped.parse(scope)
    const reason = identityReason(frozen) ?? grantReason(frozen) ?? narrowingReason(frozen)
      ?? await scopeReason(frozen, selected) ?? budgetReason(frozen)
    return await decision(frozen, reason)
  } catch { return denyObjective("invalid_input") }
}
