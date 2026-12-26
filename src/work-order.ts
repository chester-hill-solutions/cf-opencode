/**
 * Work order parsing and prompt assembly. Every validation and formatting
 * decision runs in blood/backend/work_order.blood.
 */
import { backend } from "./blood/backend"

export const WORK_ORDER_DETAIL_LIMIT = backend.workOrderDetailLimit() as 1200
export const WORK_ORDER_GOAL_LIMIT = backend.workOrderGoalLimit() as 2000

export type WorkOrderDetails = Partial<Record<"context" | "constraints" | "acceptanceCriteria", string>>
/** Explicit opt-in for a transcript without extra prompt instructions. */
export type WorkOrderInput = WorkOrderDetails | { retainGoal: true }
export type WorkOrder = WorkOrderDetails & { goal: string }

export type WorkOrderError = "invalid_work_order" | "work_order_goal_too_long"

type WorkOrderParse = { order?: WorkOrder; error?: never } | { error: WorkOrderError; order?: never }

function fromBlood(result: ReturnType<typeof backend.parseWorkOrder>): WorkOrderParse {
  if (result.error === "work_order_goal_too_long") return { error: "work_order_goal_too_long" }
  if (result.error !== null) return { error: "invalid_work_order" }
  if (!result.has_order) return {}
  const details: WorkOrderDetails = {}
  if (result.context !== null) details.context = result.context
  if (result.constraints !== null) details.constraints = result.constraints
  if (result.acceptance_criteria !== null) details.acceptanceCriteria = result.acceptance_criteria
  return { order: { goal: result.goal ?? "", ...details } }
}

/** Only caller-selected text enters the handoff. No field carries a capability. */
export function parseWorkOrder(value: unknown, goal: string): WorkOrderParse {
  return fromBlood(backend.parseWorkOrder({
    present: value !== undefined,
    value: value === undefined ? null : value,
    goal,
  }))
}

export function parseMessageWorkOrder(input: {
  workOrder?: unknown; delivery?: unknown; revision?: unknown; nativeCheckGrant?: unknown
}, goal: string): WorkOrderParse {
  return fromBlood(backend.parseMessageWorkOrder({
    present: input.workOrder !== undefined,
    value: input.workOrder === undefined ? null : input.workOrder,
    goal,
    delivery: input.delivery ?? "queue",
    has_revision: input.revision !== undefined,
    has_grant: input.nativeCheckGrant !== undefined,
  }))
}

export function workOrderPrompt(goal: string, order: WorkOrder): string {
  return backend.workOrderPrompt(goal, order)
}
