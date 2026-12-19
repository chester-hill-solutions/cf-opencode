import type { ConversationState } from "../conversation-state"
import { BROWSER_QUESTIONS_HEADER, PERMISSION_FEEDBACK_MAX, validAnswerIdempotencyKey, type BrowserQuestionAccess } from "../questions"
import { turnByID } from "../turns"
import { slackConnected } from "./turn-list"

/** Only the authenticated Worker route sets this internal header. */
export function browserAccess(request: Request): BrowserQuestionAccess | undefined {
  const marker = request.headers.get(BROWSER_QUESTIONS_HEADER)
  if (marker === null) return
  return marker === "manager" ? "manager" : "work"
}

export function browserAnswer(value: Record<string, unknown>): boolean {
  if (typeof value.turnID !== "string" || !value.turnID) return false
  if (("answer" in value) === ("decision" in value)) return false
  if ("message" in value && (value.decision !== "reject" || typeof value.message !== "string" ||
    value.message.length > PERMISSION_FEEDBACK_MAX)) return false
  if ("idempotencyKey" in value && !validAnswerIdempotencyKey(value.idempotencyKey)) return false
  return Object.keys(value).every(key => ["turnID", "answer", "decision", "message", "idempotencyKey"].includes(key))
}

export function browserQuestionTurn(state: ConversationState) {
  if (!state.sessionID || !state.turnID || slackConnected(state)) return
  if (!["running", "settling"].includes(String(state.phase))) return
  const turn = turnByID(state, state.turnID)
  if (turn?.sessionID !== state.sessionID || turn.cancellation?.requested) return
  return ["running", "dispatched"].includes(turn.state) ? turn : undefined
}

export function permissionScope(state: ConversationState, access: BrowserQuestionAccess) {
  return {
    canPersist: access === "manager",
    repositoryActions: state.phase === "running" && state.workspaceRepository?.status === "bound" &&
      browserQuestionTurn(state)?.state === "running",
  }
}
