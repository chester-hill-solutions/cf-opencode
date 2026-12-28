import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT, type WorkOrderDetails, type WorkOrderParse } from "../../../src/work-order-contract"

const detailFields = ["context", "constraints", "acceptanceCriteria"] as const

function goalOnly(value: object) {
  return "retainGoal" in value && value.retainGoal === true && Object.keys(value).length === 1
}

/** Only caller-selected text enters the handoff. No field carries a capability. */
export function parseWorkOrder(value: unknown, goal: string): WorkOrderParse {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_work_order" }
  const retain = goalOnly(value)
  const details = retain ? {} : readWorkOrderDetails(value)
  if (!details) return { error: "invalid_work_order" }
  if (!retain && Object.keys(details).length === 0) return {}
  const normalizedGoal = goal.trim()
  if (normalizedGoal.length > WORK_ORDER_GOAL_LIMIT) return { error: "work_order_goal_too_long" }
  return { order: { goal: normalizedGoal, ...details } }
}

function readWorkOrderDetails(value: object): WorkOrderDetails | undefined {
  const details: WorkOrderDetails = {}
  for (const [field, input] of Object.entries(value)) {
    const key = detailFields.find(candidate => candidate === field)
    if (!key || typeof input !== "string") return undefined
    const detail = input.trim()
    if (detail.length > WORK_ORDER_DETAIL_LIMIT) return undefined
    if (detail) details[key] = detail
  }
  return details
}
