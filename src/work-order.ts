export const WORK_ORDER_DETAIL_LIMIT = 1200
export const WORK_ORDER_GOAL_LIMIT = 2000

const detailFields = ["context", "constraints", "acceptanceCriteria"] as const
export type WorkOrderDetails = Partial<Record<typeof detailFields[number], string>>
/** Explicit opt-in for a transcript without extra prompt instructions. */
export type WorkOrderInput = WorkOrderDetails | { retainGoal: true }
export type WorkOrder = WorkOrderDetails & { goal: string }

export type WorkOrderError = "invalid_work_order" | "work_order_goal_too_long"

type WorkOrderParse = { order?: WorkOrder; error?: never } | { error: WorkOrderError; order?: never }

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

export function parseMessageWorkOrder(input: {
  workOrder?: unknown; delivery?: unknown; revision?: unknown; nativeCheckGrant?: unknown
}, goal: string): WorkOrderParse {
  const result = parseWorkOrder(input.workOrder, goal)
  const delivery = input.delivery ?? "queue"
  if (result.order && (delivery !== "queue" || input.revision !== undefined || input.nativeCheckGrant !== undefined)) {
    return { error: "invalid_work_order" }
  }
  return result
}

export function workOrderPrompt(goal: string, order: WorkOrder): string {
  const sections = [goal, order.context && `Selected context and source:\n${order.context}`,
    order.constraints && `Constraints:\n${order.constraints}`,
    order.acceptanceCriteria && `Acceptance criteria:\n${order.acceptanceCriteria}`]
  return sections.filter(Boolean).join("\n\n")
}
