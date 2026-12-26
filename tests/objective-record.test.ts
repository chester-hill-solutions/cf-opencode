import { expect, test } from "bun:test"
import { objectiveID, objectiveWrite } from "../src/objective-record"
import { WORK_ORDER_DETAIL_LIMIT, WORK_ORDER_GOAL_LIMIT } from "../src/work-order"

const workOrder = { goal: "Review", constraints: "Offline only", acceptanceCriteria: "All checks passed" }
const write = { schemaVersion: 1, expectedRevision: 0, workOrder, spendCeilingUSD: 0, unresolvedDecisions: [] }

test("objective identifiers are canonical and independent of handles or personal identifiers", () => {
  const id = "673acb0b-5a6e-4204-96a6-09f81405c0d8"
  expect(objectiveID.parse(id)).toBe(id)
  for (const invalid of [id.toUpperCase(), id + "/", "turn_123", "owner@example.org", "tenant:one:agent:two:work"]) {
    expect(objectiveID.safeParse(invalid).success).toBe(false)
  }
})

test("versioned objective writes require the existing Work goal and criterion, without implicit grants", () => {
  const edited = { ...workOrder, context: "  local fixtures  " }
  expect(objectiveWrite.parse({ ...write, workOrder: edited }).workOrder.context).toBe("local fixtures")
  for (const extra of [
    { goal: " " }, { goal: "x".repeat(WORK_ORDER_GOAL_LIMIT + 1) }, { constraints: "x".repeat(WORK_ORDER_DETAIL_LIMIT + 1) },
    { acceptanceCriteria: undefined }, { acceptanceCriteria: " " }, { accepted: true }, { permission: "always" },
  ]) expect(objectiveWrite.safeParse({ ...write, workOrder: { ...workOrder, ...extra } }).success).toBe(false)
  for (const extra of [
    { schemaVersion: 0 }, { expectedRevision: 1.1 }, { spendCeilingUSD: Infinity }, { spendCeilingUSD: "1" },
    { execution: "start" }, { unresolvedDecisions: ["A", " A "] }, { unresolvedDecisions: [" "] }, { unresolvedDecisions: ["x".repeat(513)] },
  ]) expect(objectiveWrite.safeParse({ ...write, ...extra }).success).toBe(false)
})
