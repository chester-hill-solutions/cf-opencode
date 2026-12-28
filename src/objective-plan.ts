import { sha256Hex } from "./control-auth"
import { projectObjective } from "./blood/api-objective-plan"
import type { BranchTarget } from "./branch-grant"
import { turnDigest } from "./turn-policy"

export const objectiveSlots = ["contract", "consumer"] as const
export type ObjectiveSlot = typeof objectiveSlots[number]
type Order = { goal: string; acceptanceCriteria: string; context?: string | undefined; constraints?: string | undefined }
export type ObjectiveOrder = Order & { slot: ObjectiveSlot }
export type ObjectivePlan = {
  runID: string
  tenantID: string
  agentID: string
  repository: string
  baseBranch: string
  expectedBaseCommit: string
  subjectID: string
  policyRevision: string
  goal: string
  checkerSHA256: string
  spendCeilingUSD: 0
  orders: { contract: Order; consumer: Order }
}

async function child(slot: ObjectiveSlot, target: BranchTarget, input: ObjectivePlan, fingerprint: string) {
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
  const projection = projectObjective(value)
  const { input } = projection
  const fingerprint = await sha256Hex(JSON.stringify(["objective-plan-v1", input]))
  const [contract, consumer] = await Promise.all([
    child("contract", projection.contract, input, fingerprint), child("consumer", projection.consumer, input, fingerprint),
  ])
  return { objectiveID: input.runID, fingerprint, tasks: { contract, consumer } }
}
