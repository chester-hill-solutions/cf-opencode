/**
 * Work order parsing and prompt assembly. Every validation and formatting
 * decision runs in blood/backend/work_order.blood.
 */
import { policyBackend as backend } from "./blood/api-policy"
import {
  WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT, type WorkOrder, type WorkOrderDetails, type WorkOrderParse,
} from "./work-order-contract"

export { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT }
export type { WorkOrder, WorkOrderDetails, WorkOrderError, WorkOrderInput } from "./work-order-contract"

if (backend.workOrderDetailLimit() !== WORK_ORDER_DETAIL_LIMIT || backend.workOrderGoalLimit() !== WORK_ORDER_GOAL_LIMIT) {
  throw new Error("Work order limits disagree with Blood")
}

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
