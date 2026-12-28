import { z } from "zod"
import { workBackend as backend } from "./blood/api-work"
import { branchGrant, branchSlot, branchTargets, type BranchScope } from "./branch-grant"
import { sha256Hex } from "./control-auth"
import type { AgentRef } from "./tenancy"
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

// Match Settings reservation rounding without treating zero as unlimited.
export function exceedsObjectiveBudget(admitted: number, limit: number): boolean {
  return backend.exceedsObjectiveBudget(admitted, limit)
}

async function scopeReason({ actor, parent, grant, now }: Facts, scope: z.infer<typeof scoped>) {
  // Project comparisons only. Keys and raw repository selections stay off the plan ABI.
  const reason = backend.objectiveAuthorityReason<"branch_expired" | "resource_mismatch">({
    step: "scope", expiresAt: Date.parse(scope.expiresAt), now,
    run: scope.runID === parent.runID, repository: scope.repository === parent.repository,
    base: scope.baseBranch === parent.baseBranch, commit: scope.expectedBaseCommit === parent.expectedBaseCommit,
  })
  if (reason !== null) return reason
  return matchSlot(scope, actor, grant.slot)
}

async function matchSlot(scope: BranchScope, actor: AgentRef, slot: string) {
  const { runID, repository, baseBranch, expectedBaseCommit } = scope
  const index = backend.objectiveAuthorityReason<number | "slot_denied">({
    step: "slot", slot, slots: scope.branches.map(item => item.slot),
  })
  if (index === null) throw new Error("Missing objective slot plan")
  if (typeof index !== "number") return index
  const target = scope.branches[index]
  if (!target) return "slot_denied"
  const { branches } = await branchTargets({ runID, ...actor, repository, baseBranch, expectedBaseCommit, slots: [slot] })
  const expected = branches[0]
  const reason = backend.objectiveAuthorityReason<"actor_mismatch">({ step: "key", same: target.key === expected?.key })
  if (reason !== null) return reason
  if (!expected) return "actor_mismatch"
  const selection = parseWorkspaceRepositorySelection(target.selection)
  return backend.objectiveAuthorityReason<"resource_mismatch">({
    step: "selection", same: sameWorkspaceRepositorySelection(selection, expected.selection),
  }) ?? undefined
}

type PureRefusal = "parent_revoked" | "grant_revoked" | "expired" | "subject_mismatch" | "actor_mismatch" | "policy_changed" |
  "grant_mismatch" | "objective_mismatch" | "task_mismatch" | "audience_mismatch" | "limit_expanded" |
  "operation_expanded" | "operation_denied" | "slot_denied" | "missing_bound" | "budget_exhausted"
type Refusal = PureRefusal | Awaited<ReturnType<typeof scopeReason>> |
  "invalid_input" | "authority_unavailable" | "branch_denied" | "budget_unavailable"
export type ObjectiveDecision = {
  decision: "allow" | "deny" | "require_approval"
  reason: Exclude<Refusal, undefined> | "within_scope" | "review_required"
  policyRevision: string | null
  fingerprint: string | null
}

export function denyObjective(reason: Exclude<Refusal, undefined>): ObjectiveDecision {
  return { decision: "deny", reason, fingerprint: null, policyRevision: null }
}

async function decision(frozen: Facts, reason: Refusal | undefined): Promise<ObjectiveDecision> {
  // Only immutable identity enters the contract fingerprint. Rechecking
  // expiry, spend and live membership must never use a stored decision.
  const { subjectID, actor, parent, grant, intent, policyRevision } = frozen
  const fingerprint = await sha256Hex(JSON.stringify(["objective-v1", subjectID, actor, parent, grant, intent]))
  return backend.objectiveDecision<ObjectiveDecision>({
    reason: reason ?? null,
    operation: intent.operation,
    fingerprint,
    policyRevision,
  })
}

/** Deterministic evaluation for trusted host snapshots and synthetic replay.
 * This result is evidence only. Never take the snapshot from a request body. */
export async function decideObjectiveAuthority(input: ObjectiveAuthorityInput): Promise<ObjectiveDecision> {
  try {
    const { scope, ...snapshot } = input
    const frozen = facts.parse(snapshot)
    const selected = scoped.parse(scope)
    const own = backend.objectiveAuthorityReason<PureRefusal>(frozen)
    const scopedReason = await scopeReason(frozen, selected)
    const budget = backend.objectiveBudgetReason<"missing_bound" | "budget_exhausted">(frozen)
    const reason = backend.objectiveAuthorityReason<Refusal>({ step: "decision", own, scope: scopedReason ?? null, budget })
    return await decision(frozen, reason ?? undefined)
  } catch { return denyObjective("invalid_input") }
}
