import type { ConversationTurnList } from "../../src/conversation/turn-list"
import type { PendingQuestion, WorkExtension } from "../../src/questions"
import type { FormAnswer } from "../../src/slack-forms"
import { WORKSPACE_REVIEW_SUMMARY_PATH, type WorkspaceReview } from "../../src/workspace-review"
import type { WorkOrder, WorkOrderInput } from "../../src/work-order"
import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import { parseWorkspaceReviewChanges, WORKSPACE_REVIEW_CHANGES_PATH } from "../shared/contracts/workspace-review-changes"
import type { WorkspaceGitHubCIReview } from "../../src/workspace-github-ci"
import { WORKSPACE_GITHUB_CI_PATH } from "../shared/contracts/workspace-github-ci"
import type { WorkspaceRepositorySelection } from "../../src/workspace-repository"
import { parseWorkspaceRepositoryBinding, sameWorkspaceRepositorySelection } from "../shared/contracts/workspace-repository"
import type { SourceCheckpointReceipt } from "../../src/workspace-source-checkpoint"
import { SOURCE_PATCH_LIMIT, WORKSPACE_SOURCE_CHECKPOINT, sourceCheckpointSHA256 } from "../shared/contracts/workspace-source-checkpoint"
import type { WorkspaceSyncMode, WorkspaceSyncStatus } from "../../src/workspace-sync"
import type { DailyOccurrence } from "../../src/automation-schedule"
import { timing } from "./schedule-pattern"
import type { AutomationDraft, AutomationRun, AutomationStatus, AutomationUpdate } from "../../src/workspace-automation"
import { SLACK_DESTINATION_VERIFY_PATH, type SlackAutomationDestination, type SlackDestinationExpectation } from "../../src/slack-automation-destination-contract"
import type { GitHubReviewPreviewInput, GitHubReviewPreviewResult } from "../../src/github-review-preview-contract"
import type { WorkspacePreflight } from "../../src/workspace-preflight"
import { parseWorkspacePreflight } from "../shared/contracts/workspace-preflight"
import { api, apiAck, apiBlob, apiResponse, ApiError } from "../shared/api"
import type { TurnDeadlinePreview } from "../../src/turn-deadline"

const QUESTION_RETRY_DELAYS_MS = [1500, 3000, 5000] as const

/** Retry three times; reset after a successful read or a user-triggered refresh. */
export function createQuestionRetrySchedule() {
  let failures = 0
  return {
    failed() {
      failures += 1
      return QUESTION_RETRY_DELAYS_MS[failures - 1] ?? null
    },
    reset() {
      failures = 0
    },
  }
}

export type ListedTurn = ConversationTurnList["turns"][number]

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
  return read<{ turn: Omit<ListedTurn, "queuePosition"> & { workOrder?: WorkOrder }; deadline?: TurnDeadlinePreview }>(token, `${conversationPath(key)}/turns/${encodeURIComponent(turnID)}`, signal)
}

export function automationPath(key: string) {
  return `${conversationPath(key)}/workspace/automation`
}

export function readAutomation(token: string, key: string, signal: AbortSignal) {
  return read<AutomationStatus>(token, automationPath(key), signal)
}

export function saveAutomation(token: string, key: string, body: AutomationUpdate) {
  return api<AutomationStatus>(token, automationPath(key), { method: "PUT", body })
}

export function previewAutomation(token: string, key: string, body: AutomationDraft) {
  return api<{ nextRun: DailyOccurrence | null; nextRuns?: DailyOccurrence[]; description?: string }>(token, `${automationPath(key)}/preview`, { body: { ...timing(body), count: 3 } })
}

export function verifySlackDestination(token: string, key: string, body: SlackDestinationExpectation, signal: AbortSignal) {
  return api<{ destination: SlackAutomationDestination }>(token, `${conversationPath(key)}${SLACK_DESTINATION_VERIFY_PATH}`, { body, signal })
}

type RuleIdentity = Pick<NonNullable<AutomationStatus["rule"]>, "ruleID" | "revision">
export type AutomationAttempt = Readonly<RuleIdentity & { conversation: string; requestID: string }>

export function newAutomationAttempt(conversation: string, { ruleID, revision }: RuleIdentity): AutomationAttempt {
  return { conversation, requestID: crypto.randomUUID(), ruleID, revision }
}

export function runAutomation(token: string, key: string, requestID: string, rule: RuleIdentity) {
  return api<{ run: AutomationRun }>(token, `${automationPath(key)}/run`, { body: { requestID, expectedRuleID: rule.ruleID, expectedRevision: rule.revision } })
}

function matchingManualRun(run: AutomationRun, attempt: AutomationAttempt): AutomationRun {
  if (!run?.runID || run.trigger !== "manual" || !["queued", "blocked"].includes(run.status) ||
    run.ruleID !== attempt.ruleID || run.ruleRevision !== attempt.revision) {
    throw new Error("The server returned no matching run receipt.")
  }
  return run
}

export async function lookupAutomationAttempt(token: string, key: string, attempt: AutomationAttempt): Promise<AutomationRun | null> {
  if (attempt.conversation !== key) throw new Error("Switch back to the original conversation to check this run.")
  try {
    const { run } = await api<{ run: AutomationRun }>(token, automationPath(key) + "/run?lookup=1", {
      body: { lookupRequestID: attempt.requestID, expectedRuleID: attempt.ruleID, expectedRevision: attempt.revision },
    })
    return matchingManualRun(run, attempt)
  } catch (cause) {
    if (automationError(cause, 404, "AUTOMATION_RUN_UNCONFIRMED")) return null
    throw cause
  }
}

function automationError(cause: unknown, status: number, code: string): boolean {
  if (!(cause instanceof ApiError) || cause.status !== status) return false
  const details = cause.details
  return !!details && typeof details === "object" && "code" in details && details.code === code
}

export async function submitAutomationAttempt(token: string, key: string, attempt: AutomationAttempt) {
  if (attempt.conversation !== key) throw new Error("Switch back to the original conversation to retry this run.")
  try {
    const { run } = await runAutomation(token, key, attempt.requestID, attempt)
    return { run: matchingManualRun(run, attempt), unresolved: null }
  } catch (cause) {
    return { run: null, unresolved: automationError(cause, 409, "AUTOMATION_RULE_STALE") ? null : attempt, cause }
  }
}

export function previewGitHubReview(token: string, key: string, body: GitHubReviewPreviewInput, signal: AbortSignal) {
  return api<GitHubReviewPreviewResult>(token, `${conversationPath(key)}/workspace/automation/github/preview`, { body, signal })
}

export function readReview(token: string, key: string, signal: AbortSignal) {
  return read<WorkspaceReview>(token, `${conversationPath(key)}/workspace/review`, signal)
}

export async function readWorkspaceRepository(token: string, key: string, signal: AbortSignal) {
  const { workspaceRepository } = await read<{ workspaceRepository: unknown }>(token, `${conversationPath(key)}/workspace/repository`, signal)
  return workspaceRepository === null ? null : parseWorkspaceRepositoryBinding(workspaceRepository)
}

export async function bindWorkspaceRepository(token: string, key: string, body: WorkspaceRepositorySelection) {
  const { workspaceRepository } = await api<{ workspaceRepository: unknown }>(token, `${conversationPath(key)}/workspace/repository`, { method: "PUT", body })
  const binding = parseWorkspaceRepositoryBinding(workspaceRepository)
  if (!sameWorkspaceRepositorySelection(binding, body)) {
    throw new Error("The saved repository binding does not match this selection.")
  }
  return binding
}

export async function readWorkspacePreflight(token: string, key: string, signal: AbortSignal): Promise<WorkspacePreflight> {
  const report = await read<unknown>(token, `${conversationPath(key)}/workspace/preflight`, signal)
  return parseWorkspacePreflight(report)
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

export async function readReviewSummary(token: string, key: string, revision: WorkspacePatchRevision & {
  bindingID: string; turnID?: string
}, controllerSignal: AbortSignal): Promise<Blob> {
  const query = new URLSearchParams({ ...revision })
  const signal = AbortSignal.any([controllerSignal, AbortSignal.timeout(35_000)])
  const response = await apiResponse(token, `${conversationPath(key)}${WORKSPACE_REVIEW_SUMMARY_PATH}?${query}`, { signal })
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (contentType !== "text/plain") throw new Error("The server did not return a review summary.")
  return response.blob()
}

export async function readReviewChanges(token: string, key: string, revision: WorkspacePatchRevision & { bindingID: string }, controllerSignal: AbortSignal) {
  const query = new URLSearchParams({ ...revision })
  const signal = AbortSignal.any([controllerSignal, AbortSignal.timeout(35_000)])
  const changes = await api<unknown>(token, `${conversationPath(key)}${WORKSPACE_REVIEW_CHANGES_PATH}?${query}`, { signal })
  return parseWorkspaceReviewChanges(changes, revision)
}

export async function refreshReviewGitHubCI(token: string, key: string, revision: WorkspacePatchRevision & { bindingID: string }, controllerSignal: AbortSignal) {
  const query = new URLSearchParams({ ...revision })
  const signal = AbortSignal.any([controllerSignal, AbortSignal.timeout(65_000)])
  const { githubCI } = await api<{ githubCI: WorkspaceGitHubCIReview }>(token,
    `${conversationPath(key)}${WORKSPACE_GITHUB_CI_PATH}?${query}`, { method: "POST", signal })
  if (!githubCI || githubCI.current === "unknown" || !Array.isArray(githubCI.observations) ||
    !githubCI.observations.some(observation => observation.commit === revision.commit && observation.tree === revision.tree)) {
    throw new Error("The returned GitHub Actions evidence did not match this revision. Refresh review and try again.")
  }
  return githubCI
}

export async function readCheckpointPatch(token: string, key: string, source: SourceCheckpointReceipt): Promise<Blob> {
  const query = new URLSearchParams({ sha256: source.sha256 })
  const patch = await apiBlob(token, `${conversationPath(key)}${WORKSPACE_SOURCE_CHECKPOINT}/patch?${query}`, AbortSignal.timeout(15_000))
  if (patch.size !== source.bytes || patch.size > SOURCE_PATCH_LIMIT || await sourceCheckpointSHA256(new Uint8Array(await patch.arrayBuffer())) !== source.sha256) {
    throw new Error("Source checkpoint digest mismatch.")
  }
  return patch
}

function isSubmissionTurn(value: unknown): value is { id: string; state?: unknown } {
  return Boolean(value && typeof value === "object" && "id" in value &&
    typeof value.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value.id))
}

function submissionReceipt(value: unknown, unconfirmed = false) {
  if (value && typeof value === "object" && "turn" in value && isSubmissionTurn(value.turn)) {
    const { turn } = value
    return { turnID: turn.id, unconfirmed: unconfirmed || turn.state === "unknown" }
  }
  return undefined
}

export async function submitWork(token: string, key: string, submission: {
  text: string; idempotencyKey: string; replayOnly?: boolean; workOrder?: WorkOrderInput
}) {
  try {
    const response = await api<unknown>(token, `${conversationPath(key)}/messages${submission.replayOnly ? "/replay" : ""}`, {
      body: { text: submission.text, idempotencyKey: submission.idempotencyKey, delivery: "queue", workOrder: submission.workOrder },
    })
    const receipt = submissionReceipt(response)
    if (!receipt) throw new Error("Aboiteau returned no turn receipt.")
    return receipt
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 502) {
      const receipt = submissionReceipt(cause.details, true)
      if (receipt) return receipt
    }
    throw cause
  }
}

export function cancelWork(token: string, key: string, turnID: string) {
  const path = `${conversationPath(key)}/turns/${encodeURIComponent(turnID)}/cancel`
  return api<{ cancellation: ListedTurn["cancellation"] & { queuedCleared: boolean } }>(token, path, { body: {} })
}

export type PermissionDecision = "once" | "always" | "reject" | "allow_repository_inspection" | "use_repository_tools"
export type QuestionAnswer =
  | { decision: Exclude<PermissionDecision, "reject"> }
  | { decision: "reject"; message?: string }
  | { answer: FormAnswer }

export function readQuestions(token: string, key: string, signal: AbortSignal) {
  return read<{ questions: PendingQuestion[]; extension?: WorkExtension }>(token, `${conversationPath(key)}/questions`, signal)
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
