import { sha256Hex } from "../../src/control-auth"
import {
  objectiveResult, objectiveReview, type ObjectiveDispatch, type ObjectiveExecution, type ObjectiveReview,
} from "../../src/objective-execution"
import { api } from "../shared/api"
import { readGoal, type Goal } from "./goal-data"

export const reservation = 0.266
export type ReviewDraft = { verdict?: ObjectiveReview["verdict"]; rationale: string }
export type GoalAction = { type: "dispatch" | "result" | "settle" } | { type: "review"; draft: ReviewDraft }

export function canRequest(goal: Goal) {
  const { current, decision } = goal
  return goal.availability === "ready" && goal.execution === null &&
    current.spendCeilingUSD >= reservation && !current.unresolvedDecisions.length &&
    (!decision || decision.objectiveRevision === current.revision)
}

export function closesReview(goal?: Goal) {
  return !!goal?.execution?.current && !goal.execution.review && goal.execution.state !== "failed"
}

export function canRead(execution: ObjectiveExecution) {
  return execution.state === "completed" && execution.replySHA256 !== null
}

export function canSettle(execution: ObjectiveExecution) {
  return execution.settlement === "held" && execution.costUSD !== null &&
    (execution.state === "completed" || execution.state === "failed")
}

export function canDecide(execution: ObjectiveExecution) {
  return canRead(execution) && execution.current && execution.settlement === "settled" &&
    execution.costUSD !== null && execution.review === null
}

export async function verifyResult(input: unknown, execution: ObjectiveExecution) {
  const value = objectiveResult.parse(input)
  if (!canRead(execution) || value.turnID !== execution.turnID || value.objectiveRevision !== execution.objectiveRevision ||
    value.replySHA256 !== execution.replySHA256 || await sha256Hex(value.reply) !== value.replySHA256) {
    throw new Error("Unverified response")
  }
  return value.reply
}

function actionBody(goal: Goal, action: GoalAction) {
  const expectedRevision = goal.current.revision
  if (action.type === "dispatch" && canRequest(goal)) {
    return { schemaVersion: 1, expectedRevision, profile: "one-response-v1" } satisfies ObjectiveDispatch
  }
  if (action.type === "review" && goal.execution && canDecide(goal.execution)) {
    const { turnID, replySHA256 } = goal.execution
    return objectiveReview.parse({ schemaVersion: 1, expectedRevision, turnID, replySHA256, ...action.draft })
  }
  throw new Error("Goal action unavailable")
}

function recorded(body: ObjectiveReview | ObjectiveDispatch, run: ObjectiveExecution) {
  if (run.objectiveRevision !== body.expectedRevision) return false
  if ("profile" in body) return run.profile === body.profile
  return run.turnID === body.turnID && run.replySHA256 === body.replySHA256 &&
    run.review?.verdict === body.verdict && run.review.rationale === body.rationale
}

async function reconcile(goal: Goal, path: string, signal: AbortSignal) {
  const run = goal.execution
  if (!run || !canSettle(run)) throw new Error("Cannot reconcile cost")
  const body = { schemaVersion: 1, turnID: run.turnID }
  const saved = readGoal(await api("", path, { signal, body }), goal.objectiveID, goal)
  if (saved.execution?.turnID !== run.turnID || saved.execution.settlement !== "settled" || saved.execution.costUSD !== run.costUSD) {
    throw new Error("Cost unconfirmed")
  }
  return { saved, notice: "Cost reconciled." }
}

async function freshReview(goal: Goal, reply: string, signal: AbortSignal) {
  // An edit or a decision on a second client can make this a historical result.
  // Re-read the scoped goal before offering a decision, never resubmit it.
  const saved = readGoal(await api("", "/api/objectives/" + goal.objectiveID, { signal }), goal.objectiveID, goal)
  if (saved.current.revision < goal.current.revision || !saved.execution || saved.execution.turnID !== goal.execution?.turnID ||
    saved.execution.replySHA256 !== goal.execution.replySHA256) throw new Error("Response changed")
  return { saved, reply }
}

export async function runAction(goal: Goal, action: GoalAction, abort: AbortSignal) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(action.type === "dispatch" ? 90000 : 20000)])
  const path = "/api/objectives/" + goal.objectiveID + "/" + action.type
  if (action.type === "result" && goal.execution) {
    const reply = await verifyResult(await api("", path, { signal }), goal.execution)
    return freshReview(goal, reply, signal)
  }
  if (action.type === "settle") return reconcile(goal, path, signal)
  const body = actionBody(goal, action)
  const saved = readGoal(await api("", path, { signal, body }), goal.objectiveID, goal)
  if (!saved.execution || !recorded(body, saved.execution)) throw new Error("Action unconfirmed")
  return { saved, notice: action.type === "review" ? "Decision recorded." : "Request recorded." }
}
