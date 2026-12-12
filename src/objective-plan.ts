import { z } from "zod"
import { branchGrant, branchTargets, type BranchTarget } from "./branch-grant"
import { sha256Hex } from "./control-auth"
import { turnDigest } from "./turns"
import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT } from "./work-order"

// This pilot has one fixed dependency graph. Integration consumes both outputs.
// No dynamic fan-out, repository-supplied policy, or paid execution.
export const objectiveSlots = ["contract", "consumer"] as const
export type ObjectiveSlot = typeof objectiveSlots[number]
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
const goal = z.string().trim().min(1).max(WORK_ORDER_GOAL_LIMIT)
const detail = z.string().trim().min(1).max(WORK_ORDER_DETAIL_LIMIT)
const order = z.strictObject({ goal, acceptanceCriteria: detail, context: detail.optional(), constraints: detail.optional() })
const plan = branchGrant.pick({
  runID: true, tenantID: true, agentID: true, repository: true, baseBranch: true, expectedBaseCommit: true,
}).extend({
  subjectID: identifier, policyRevision: identifier, goal,
  checkerSHA256: z.string().regex(/^[0-9a-f]{64}$/),
  spendCeilingUSD: z.literal(0),
  orders: z.strictObject({ contract: order, consumer: order }),
})

export type ObjectivePlan = z.infer<typeof plan>
export type ObjectiveOrder = z.infer<typeof order> & { slot: ObjectiveSlot }

async function child(slot: ObjectiveSlot, targets: BranchTarget[], input: ObjectivePlan, fingerprint: string) {
  const target = targets.find(item => item.slot === slot)
  if (!target) throw new Error("objective_target_missing")
  const workOrder = input.orders[slot]
  const order = { slot, ...workOrder }
  const [digest, expectedTurn] = await Promise.all([
    sha256Hex(JSON.stringify([fingerprint, slot, order])),
    turnDigest({ text: order.goal, delivery: "queue", workOrder }),
  ])
  return { target, order, digest, expectedTurn }
}

/** Resolve a trusted host manifest. The durable record keeps fingerprints, never grants or task text. */
export async function prepareObjective(value: ObjectivePlan) {
  const valid = plan.safeParse(value)
  if (!valid.success) throw new Error("objective_invalid_plan")
  const input = valid.data
  const { branches, repository } = await branchTargets({ ...input, slots: [...objectiveSlots] })
  if (repository !== input.repository) throw new Error("objective_noncanonical_repository")
  const fingerprint = await sha256Hex(JSON.stringify(["objective-plan-v1", input]))
  const [contract, consumer] = await Promise.all([
    child("contract", branches, input, fingerprint), child("consumer", branches, input, fingerprint),
  ])
  return { objectiveID: input.runID, fingerprint, tasks: { contract, consumer } }
}
