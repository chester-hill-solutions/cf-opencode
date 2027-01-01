import assert from "node:assert/strict"
import type { Route } from "playwright"

export const turnID = "turn_inspection_fixture"
export const questionID = "per_inspection_fixture"
export const nextID = "per_inspection_repeat"
export const inspection = {
  kind: "permission", id: questionID,
  prompt: "repository_inspection: README.md",
  options: ["once", "allow_repository_inspection", "reject"],
  turnID,
}

export const overview = { date: "2026-12-07", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }

export interface AnswerCall { questionID: string; body: Record<string, unknown> }

export function runningWork(pendingApprovals: number, activeTurnID = turnID) {
  return {
    phase: "running",
    activeTurnID,
    queueDepth: 0,
    settlementBlocked: false,
    checkpointAt: null,
    sourceRecovery: null,
    sessionID: "ses_inspection_fixture",
    slackConnected: false,
    progress: [],
    attention: pendingApprovals > 0 ? "approval" : null,
    pendingApprovals,
    turns: [{
      id: activeTurnID, sessionID: "ses_inspection_fixture", state: "running", acceptedAt: "2026-12-07",
      accounting: { state: "held" },
      cancellation: { requested: false, observedStop: false, settled: false },
      queuePosition: null,
    }],
  }
}

export const timeID = "turn-time-" + "a".repeat(64)
export const successorID = "turn_inspection_successor"
export const successorTimeID = "turn-time-" + "b".repeat(64)

function completed(turn: string) {
  return { ...runningWork(0, turn).turns[0], state: "completed", accounting: { state: "settled" } }
}

export function extensionFlow(late = false) {
  let stage: "first" | "next" | "idle" = "first"
  const answered = new Set<string>()
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const id = () => stage === "first" ? timeID : successorTimeID
  function work() {
    if (stage === "first") return runningWork(0)
    const next = runningWork(0, successorID)
    return stage === "next" ? { ...next, turns: [...next.turns, completed(turnID)] }
      : { ...next, phase: "idle", activeTurnID: null, turns: [completed(successorID), completed(turnID)] }
  }
  function extension() {
    if (stage === "idle") return
    const status = !answered.has(id()) ? "pending" : stage === "first" ? "granted" : "declined"
    return {
      id: id(), turnID: stage === "first" ? turnID : successorID, minutes: 15, status,
      activeLimitMs: (status === "granted" ? 55 : 40) * 60_000, wallLimitMs: 90 * 60_000,
    }
  }
  async function answer(route: Route, requestID: string) {
    answered.add(requestID)
    received.resolve()
    if (late && requestID === timeID) await release.promise
    await route.fulfill({ json: { status: requestID === timeID ? "granted" : "declined" } })
  }
  return { late, received: received.promise, release, id, work, extension, answer, advance(to: "next" | "idle") { stage = to } }
}

export type ExtensionFlow = ReturnType<typeof extensionFlow> & { questionsUnavailable?: boolean }

export type FreshCard = "successor" | "fresh"
export type ScopeChange = FreshCard | "idle"

// A fresh request is observable. Its cause and the grant lifetime belong to the Worker.
export function inspectionFlow() {
  const original = { ...inspection, action: "repository_inspection" }
  let question: typeof original | undefined = original
  let stage: ScopeChange | undefined
  function work() {
    if (stage === "idle") return { ...runningWork(0), phase: "idle", activeTurnID: null, turns: [completed(turnID)] }
    if (stage !== "successor") return runningWork(question ? 1 : 0)
    const next = runningWork(1, successorID)
    return { ...next, turns: [...next.turns, completed(turnID)] }
  }
  function advance(change: ScopeChange) {
    stage = change
    if (stage === "fresh") question = { ...original, id: nextID }
    if (stage === "successor") question = { ...original, id: "per_inspection_successor", turnID: successorID }
  }
  return {
    work, advance, pending: () => question,
    id() {
      assert(question)
      return question.id
    },
    answered() { question = undefined },
  }
}

export type InspectionFlow = ReturnType<typeof inspectionFlow>
