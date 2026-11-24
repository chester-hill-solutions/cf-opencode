import type { ConversationTurnList } from "../../src/conversation/turn-list"
import type { PendingQuestion } from "../../src/questions"
import type { FormAnswer } from "../../src/slack-forms"
import type { WorkspaceReview } from "../../src/workspace-review"
import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import type { WorkspaceSyncMode, WorkspaceSyncStatus } from "../../src/workspace-sync"
import type { DailyOccurrence } from "../../src/automation-schedule"
import type { AutomationDraft, AutomationRun, AutomationStatus, AutomationUpdate } from "../../src/workspace-automation"
import type { GitHubReviewPreviewInput, GitHubReviewPreviewResult } from "../../src/github-review-preview-contract"
import { api, apiAck, apiBlob } from "../shared/api"

export type ListedTurn = ConversationTurnList["turns"][number]

export interface TurnReply {
  available: boolean
  reply: string
  replay: "retained" | "expired" | "none"
}

export function conversationPath(key: string) {
  return `/api/conversations/${encodeURIComponent(key)}`
}

function read<T>(token: string, path: string, controllerSignal: AbortSignal) {
  const signal = AbortSignal.any([controllerSignal, AbortSignal.timeout(15000)])
  return api<T>(token, path, { signal })
}

export function readWork(token: string, key: string, signal: AbortSignal) {
  return read<ConversationTurnList>(token, `${conversationPath(key)}/turns`, signal)
}

export function readTurn(token: string, key: string, turnID: string, signal: AbortSignal) {
  return read<{ turn: Omit<ListedTurn, "queuePosition"> }>(token, `${conversationPath(key)}/turns/${encodeURIComponent(turnID)}`, signal)
}

function automationPath(key: string) {
  return `${conversationPath(key)}/workspace/automation`
}

export function readAutomation(token: string, key: string, signal: AbortSignal) {
  return read<AutomationStatus>(token, automationPath(key), signal)
}

export function saveAutomation(token: string, key: string, body: AutomationUpdate) {
  return api<AutomationStatus>(token, automationPath(key), { method: "PUT", body })
}

export function previewAutomation(token: string, key: string, body: Pick<AutomationDraft, "localTime" | "timeZone">) {
  return api<{ nextRun: DailyOccurrence | null }>(token, `${automationPath(key)}/preview`, { body })
}

export function runAutomation(token: string, key: string, requestID: string) {
  return api<{ run: AutomationRun }>(token, `${automationPath(key)}/run`, { body: { requestID } })
}

export function previewGitHubReview(token: string, key: string, body: GitHubReviewPreviewInput, signal: AbortSignal) {
  return api<GitHubReviewPreviewResult>(token, `${conversationPath(key)}/workspace/automation/github/preview`, { body, signal })
}

export function readReview(token: string, key: string, signal: AbortSignal) {
  return read<WorkspaceReview>(token, `${conversationPath(key)}/workspace/review`, signal)
}

export function readSyncStatus(token: string, key: string, signal: AbortSignal) {
  return read<WorkspaceSyncStatus>(token, `${conversationPath(key)}/workspace/sync`, signal)
}

export function updateSyncMode(token: string, key: string, mode: WorkspaceSyncMode) {
  return api<WorkspaceSyncStatus>(token, `${conversationPath(key)}/workspace/sync`, { method: "PUT", body: { mode } })
}

export function syncBranch(token: string, key: string) {
  return api<WorkspaceSyncStatus>(token, `${conversationPath(key)}/workspace/sync`, { method: "POST", signal: AbortSignal.timeout(175_000) })
}

export function readPatch(token: string, key: string, revision: WorkspacePatchRevision & { bindingID: string }, controllerSignal: AbortSignal) {
  const query = new URLSearchParams({ ...revision })
  const signal = AbortSignal.any([controllerSignal, AbortSignal.timeout(35_000)])
  return apiBlob(token, `${conversationPath(key)}/workspace/review/patch?${query}`, signal)
}

export function submitWork(token: string, key: string, text: string, idempotencyKey: string) {
  return api<{ turn?: { id: string } }>(token, `${conversationPath(key)}/messages`, {
    body: { text, idempotencyKey, delivery: "queue" },
  })
}

export function readReply(token: string, key: string, turnID: string, signal: AbortSignal) {
  const path = `${conversationPath(key)}/turns/${encodeURIComponent(turnID)}/reply`
  return read<TurnReply>(token, path, signal)
}

export function cancelWork(token: string, key: string, turnID: string) {
  const path = `${conversationPath(key)}/turns/${encodeURIComponent(turnID)}/cancel`
  return api<{ cancellation: ListedTurn["cancellation"] & { queuedCleared: boolean } }>(token, path, { body: {} })
}

export type PermissionDecision = "once" | "always" | "reject"
export type QuestionAnswer = { decision: PermissionDecision } | { answer: FormAnswer }

export function readQuestions(token: string, key: string, signal: AbortSignal) {
  return read<{ questions: PendingQuestion[] }>(token, `${conversationPath(key)}/questions`, signal)
}

export function sendAnswer(token: string, key: string, question: PendingQuestion, answer: QuestionAnswer) {
  const path = `${conversationPath(key)}/questions/${encodeURIComponent(question.id)}`
  return apiAck(token, path, { ...answer, turnID: question.turnID })
}

export function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : "Request failed. Try again."
}

export function dateTime(timestamp: number | string) {
  return new Date(timestamp).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" })
}
