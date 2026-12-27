/** Wire limits for forms and objective schemas. Checked against Blood by the Worker. */
export const WORK_ORDER_DETAIL_LIMIT = 1200
export const WORK_ORDER_GOAL_LIMIT = 2000

export type WorkOrderDetails = Partial<Record<"context" | "constraints" | "acceptanceCriteria", string>>
/** Explicit opt-in for a transcript without extra prompt instructions. */
export type WorkOrderInput = WorkOrderDetails | { retainGoal: true }
export type WorkOrder = WorkOrderDetails & { goal: string }

export type WorkOrderError = "invalid_work_order" | "work_order_goal_too_long"

export type WorkOrderParse = { order?: WorkOrder; error?: never } | { error: WorkOrderError; order?: never }
