import { z } from "zod"
import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT } from "./work-order-contract"

/** Planning metadata only. Never a grant, a work admission or a completion receipt. */
export const objectiveID = z.uuidv4().lowercase()
export const objectiveGoal = z.string().trim().min(1).max(WORK_ORDER_GOAL_LIMIT)
const detail = z.string().trim().min(1).max(WORK_ORDER_DETAIL_LIMIT)
export const objectiveWorkOrder = z.strictObject({
  goal: objectiveGoal, acceptanceCriteria: detail, context: detail.optional(), constraints: detail.optional(),
})

export const objectiveRevisionLimit = 32
const intent = z.strictObject({
  workOrder: objectiveWorkOrder,
  spendCeilingUSD: z.number().finite().nonnegative(),
  unresolvedDecisions: z.array(z.string().trim().min(1).max(512)).max(16).refine(items => new Set(items).size === items.length),
})
export const objectiveWrite = intent.extend({
  schemaVersion: z.literal(1),
  expectedRevision: z.int().nonnegative().max(objectiveRevisionLimit),
})
export const objectiveRevision = intent.extend({
  revision: z.int().positive().max(objectiveRevisionLimit),
  recordedAt: z.int().nonnegative(),
})
export type ObjectiveWrite = z.infer<typeof objectiveWrite>
export type ObjectiveRevision = z.infer<typeof objectiveRevision>

export interface ObjectiveRecord {
  schemaVersion: 1
  objectiveID: string
  tenantID: string
  agentID: string
  current: ObjectiveRevision
  /** Prior revisions only, oldest first. */
  history: ObjectiveRevision[]
}
