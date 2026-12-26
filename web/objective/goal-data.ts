import { z } from "zod"
import { objectiveID, objectiveRevision, objectiveRevisionLimit, objectiveWrite, type ObjectiveRevision, type ObjectiveWrite } from "../../src/objective-record"
import { objectiveAvailability, objectiveExecution } from "../../src/objective-execution"
import { validObjectiveExecution } from "../../src/objective-execution-integrity"
import type { AgentRef } from "../../src/tenancy"

const decision = z.object({
  schemaVersion: z.literal(1), objectiveRevision: z.int().positive(), accepted: z.literal(false),
  status: z.enum(["unverified", "blocked", "stale", "verified"]), costUSD: z.null(),
  requires: z.array(z.string()), residualRisks: z.array(z.string()),
  result: z.object({ bindingID: z.string(), base: z.string(), commit: z.string(), tree: z.string() }).nullable(),
  check: z.object({ requestID: z.string(), outcome: z.string(), completionSHA256: z.string() }).nullable(),
})
const response = z.object({
  schemaVersion: z.literal(1), objectiveID, tenantID: z.string(), agentID: z.string(),
  current: objectiveRevision, history: z.array(objectiveRevision).max(objectiveRevisionLimit - 1),
  decision: decision.optional(),
  availability: objectiveAvailability.optional(), execution: objectiveExecution.nullable().optional(),
})

export type Goal = z.infer<typeof response>
export type Draft = {
  goal: string; context: string; constraints: string; acceptanceCriteria: string
  ceiling: string; questions: string[]
}

export function makeDraft(value?: ObjectiveRevision): Draft {
  if (!value) return { goal: "", context: "", constraints: "", acceptanceCriteria: "", ceiling: "0", questions: [] }
  const { workOrder, spendCeilingUSD, unresolvedDecisions } = value
  return { goal: workOrder.goal, context: workOrder.context ?? "", constraints: workOrder.constraints ?? "",
    acceptanceCriteria: workOrder.acceptanceCriteria, ceiling: String(spendCeilingUSD), questions: unresolvedDecisions }
}

export function writeGoal(draft: Draft, expectedRevision: number) {
  const { goal, context, constraints, acceptanceCriteria, ceiling, questions } = draft
  const parsed = objectiveWrite.safeParse({
    schemaVersion: 1, expectedRevision,
    workOrder: { goal, acceptanceCriteria,
      ...(context.trim() ? { context } : {}), ...(constraints.trim() ? { constraints } : {}) },
    spendCeilingUSD: ceiling.trim() ? Number(ceiling) : NaN,
    unresolvedDecisions: questions,
  })
  if (!parsed.success || new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > 32768) return
  return parsed.data
}

export function readGoal(input: unknown, id: string, agent: AgentRef): Goal {
  const record = response.parse(input)
  if (record.objectiveID !== id || record.tenantID !== agent.tenantID || record.agentID !== agent.agentID ||
    ![...record.history, record.current].every((item, index) => item.revision === index + 1)) throw new Error("Invalid goal record")
  if (record.execution && !validObjectiveExecution(record.execution, record)) throw new Error("Invalid response receipt")
  return record
}

export function sameIntent(current: ObjectiveRevision, write: ObjectiveWrite) {
  return JSON.stringify(writeGoal(makeDraft(current), write.expectedRevision)) === JSON.stringify(write)
}
