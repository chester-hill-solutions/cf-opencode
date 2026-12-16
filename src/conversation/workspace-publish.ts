import { DRAFT_REJECTION_RESOLVED, isDraftRejectionStatus, publicationBlockReason, type DraftRejectionStatus, type PublicationBlock } from "../workspace-publication-contract"
import type { ConversationState } from "../state"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRevisionSelection } from "../workspace-revision"
import type { WorkspacePublicationReview, WorkspaceReviewCheck } from "../workspace-review"
import type { ConversationRuntimeAccess } from "./runtime-access"
import type { ContainerPort } from "../opencode"
import {
  checkDraftRecovery, DraftCreateRejected, ensureDraftPullRequest, parsePublicationReceipt, parsePublicationRequest, readWorkspaceRemoteHead,
  upsertPullRequestComment, WorkspacePublicationError, type PublicationReceipt, type PublicationRequest,
} from "../workspace-publication"
import {
  composeReviewEvidence, formatReviewEvidenceComment, parseReviewEvidenceRecord, reviewEvidenceMarker,
  summarizeReviewEvidence, type ReviewEvidenceCheck, type ReviewEvidenceRecord, type ReviewEvidenceSummary,
} from "../workspace-review-evidence"

import {
  bindingDigest, isPublicationOutcome, OUTCOME_PREFIX, publicationOutcome, requestDigest, type StaleEffect, type TerminalResult,
} from "./publication-outcome"

export const PUBLICATION_KEY = "workspacePublication"
const JOURNAL = "workspacePublicationJournal"
export const EVIDENCE_KEY = "workspaceReviewEvidence"
const HISTORY_LIMIT = 8

interface ReviewedRequest extends PublicationRequest {
  revision: WorkspaceRevisionSelection
}
interface PublicationIntent {
  input: ReviewedRequest
  binding: WorkspaceRepositoryReceipt
}
type PendingIntent = PublicationIntent & (
  { stage: "prepared" | "attempting" } |
  { stage: "pushed"; draft?: "ready" | "attempted" | "matched"; draftRejection?: DraftRejectionStatus }
)
type TerminalEntry = PublicationIntent & (
  { stage: "stale"; effect?: StaleEffect } |
  { stage: "rejection-resolved" } |
  { stage: "completed"; receipt: PublicationReceipt }
)
type Entry = PendingIntent | TerminalEntry

export interface PublicationStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}
export interface WorkspacePublishDeps {
  state(): Promise<ConversationState>
  storage: PublicationStorage
  withLock<T>(task: () => Promise<T>): Promise<T>
  idle(): Promise<boolean>
  useReadyControl(init: RequestInit): Promise<Response>
  reviewHead?(binding: WorkspaceRepositoryReceipt): Promise<{ commit: string; tree: string } | null>
  reviewChecks?(binding: WorkspaceRepositoryReceipt): Promise<WorkspaceReviewCheck[]>
  evidenceFetcher?: typeof fetch
  token(repository: string): Promise<string | undefined>
  /** Install a push-scope git interceptor and return its scoped gpx_ grant. */
  preparePush?(): Promise<string | undefined>
  now(): number
}
export interface ReviewedConfirmationScope { actor: string; team: string; channel: string; thread: string }
interface ReviewedConfirmation { requestID: string; scope: ReviewedConfirmationScope; input: ReviewedRequest; expiresAt: number }

/** A discarded workspace can bind again while publication history stays scoped to its old binding. */
export function isRetainedPublicationMetadata(key: string, value: unknown): boolean {
  try {
    if (key.startsWith(OUTCOME_PREFIX)) return isPublicationOutcome(key, value)
    if (key === PUBLICATION_KEY) return Boolean(parsePublicationReceipt(value))
    if (key === EVIDENCE_KEY) {
      return Array.isArray(value) && value.length <= HISTORY_LIMIT &&
        value.every((entry) => Boolean(parseReviewEvidenceRecord(entry)))
    }
    return key === JOURNAL && Array.isArray(value) && value.length <= HISTORY_LIMIT && value.every(isPublicationEntry)
  } catch { return false }
}

function isPublicationEntry(entry: Entry): boolean {
  if (!["prepared", "attempting", "pushed", "stale", "completed", "rejection-resolved"].includes(entry.stage)) return false
  if (entry.stage === "pushed" && entry.draftRejection !== undefined &&
    (entry.draft !== "attempted" || !isDraftRejectionStatus(entry.draftRejection))) return false
  const input = parsePublicationRequest(entry.input)
  const binding = parseWorkspaceRepositoryReceipt(entry.binding)
  if (input.revision?.bindingID !== binding.bindingID || input.revision.base !== binding.baseCommit) return false
  return entry.stage !== "completed" || parsePublicationReceipt(entry.receipt).requestID === input.requestID
}

export async function publishFromReadyRuntime(access: Pick<ConversationRuntimeAccess, "useReady">, control: () => ContainerPort, init: RequestInit) {
  let dispatched = false
  try {
    return await access.useReady(() => {
      const port = control()
      dispatched = true
      return port.fetch("http://container/workspace/publish-reviewed", { ...init, signal: AbortSignal.timeout(120_000) })
    })
  } catch (error) {
    if (dispatched) throw error
    return reply({ code: "WORKSPACE_PUBLICATION_RESTORE_UNAVAILABLE" }, 503)
  }
}

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

export async function workspacePublishRoute(request: Request, deps: WorkspacePublishDeps): Promise<Response> {
  if (request.method === "GET") return readStatus(deps)
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } })
  }
  let input: PublicationRequest
  try { input = parsePublicationRequest(await request.json()) }
  catch (error) {
    const message = error instanceof WorkspacePublicationError ? error.message : "Publication metadata is invalid."
    return reply({ error: message, code: "INVALID_PUBLICATION" }, 400)
  }
  if (input.resolveDraftRejection && request.headers.get("x-aboiteau-agent-publish") === "1") {
    return reply({ error: "End the failed attempt in Work Review.", code: "WORKSPACE_REVIEW_REQUIRED" }, 403)
  }
  return deps.withLock(() => publish(deps, input))
}

const SLACK_CONFIRMATIONS = "workspaceReviewedConfirmations"
const CONFIRMATION_LIMIT = 8
const CONFIRMATION_LIFETIME_MS = 10 * 60_000
const SLACK_ACTOR = /^[A-Z][A-Z0-9]{1,63}$/

type ConfirmedRevision = Omit<WorkspaceRevisionSelection, "remoteHead">
type ConfirmationRequest = { requestID: string; scope: ReviewedConfirmationScope; expected: ConfirmedRevision }

function sameScope(left: ReviewedConfirmationScope, right: ReviewedConfirmationScope): boolean {
  return left.actor === right.actor && left.team === right.team && left.channel === right.channel && left.thread === right.thread
}

function validScope({ actor, team, channel, thread }: ReviewedConfirmationScope): boolean {
  return [actor, team, channel].every(id => SLACK_ACTOR.test(id)) && thread.length > 0 && thread.length <= 256
}

function sameReviewedRevision(selection: WorkspaceRevisionSelection, expected: ConfirmedRevision): boolean {
  return selection.bindingID === expected.bindingID && selection.base === expected.base &&
    selection.commit === expected.commit && selection.tree === expected.tree
}

function confirmationResult({ requestID, input, expiresAt }: ReviewedConfirmation): Response {
  return reply({ confirmationID: requestID, revision: input.revision, expiresAt })
}

function invalidConfirmation(): Response {
  return reply({ error: "Confirmation is missing or expired. Run Slack publication preview again.", code: "WORKSPACE_CONFIRMATION_EXPIRED" }, 409)
}

export function prepareWorkspacePublishConfirmation(
  deps: WorkspacePublishDeps, requestID: string, scope: ReviewedConfirmationScope, expected: ConfirmedRevision,
): Promise<Response> {
  if (!validScope(scope)) return Promise.resolve(invalidConfirmation())
  return deps.withLock(() => prepareConfirmation(deps, { requestID, scope, expected }))
}

async function prepareConfirmation(deps: WorkspacePublishDeps, { requestID, scope, expected }: ConfirmationRequest): Promise<Response> {
  const binding = await currentBinding(deps)
  if (!binding) return reviewRequired()
  const token = await readyToken(deps, binding)
  if (token instanceof Response) return token
  const history = await deps.storage.get<ReviewedConfirmation[]>(SLACK_CONFIRMATIONS) ?? []
  const now = deps.now()
  const existing = history.find(item => item.requestID === requestID)
  if (existing) return replayConfirmation(existing, scope, expected, now)
  const live = history.filter(item => item.expiresAt > now)
  if (live.length >= CONFIRMATION_LIMIT) return reply({
    code: "WORKSPACE_CONFIRMATION_LIMIT",
    error: "This conversation already has eight active previews. Use a confirmation you requested or wait for one to expire.",
  }, 409)
  const selection = await readSelection(deps, binding, token)
  if (!selection) return reviewRequired()
  if (!sameReviewedRevision(selection, expected) || JSON.stringify(await currentBinding(deps)) !== JSON.stringify(binding)) {
    return stale(requestID)
  }
  const record: ReviewedConfirmation = {
    requestID, scope, input: { requestID, revision: selection }, expiresAt: deps.now() + CONFIRMATION_LIFETIME_MS,
  }
  await deps.storage.put(SLACK_CONFIRMATIONS, [...live, record])
  return confirmationResult(record)
}

function replayConfirmation(record: ReviewedConfirmation, scope: ReviewedConfirmationScope, expected: ConfirmedRevision, now: number): Response {
  if (!sameScope(record.scope, scope) || !sameReviewedRevision(record.input.revision, expected)) return conflict(record.requestID)
  return record.expiresAt <= now ? invalidConfirmation() : confirmationResult(record)
}

export function confirmWorkspacePublish(deps: WorkspacePublishDeps, requestID: string, scope: ReviewedConfirmationScope): Promise<Response> {
  if (!validScope(scope)) return Promise.resolve(invalidConfirmation())
  return deps.withLock(async () => {
    const history = await deps.storage.get<ReviewedConfirmation[]>(SLACK_CONFIRMATIONS) ?? []
    const record = history.find(item => item.requestID === requestID)
    if (!record || record.expiresAt <= deps.now() || !sameScope(record.scope, scope)) return invalidConfirmation()
    return publish(deps, record.input)
  })
}

async function currentBinding(deps: WorkspacePublishDeps): Promise<WorkspaceRepositoryReceipt | null> {
  const stored = (await deps.state()).workspaceRepository
  if (stored?.status !== "bound") return null
  try { return parseWorkspaceRepositoryReceipt(stored) } catch { return null }
}

function sameBinding(entry: PublicationIntent, binding: WorkspaceRepositoryReceipt): boolean {
  return JSON.stringify(entry.binding) === JSON.stringify(binding)
}

function running(entry: Entry): entry is PendingIntent {
  return entry.stage === "prepared" || entry.stage === "attempting" || entry.stage === "pushed"
}

function lookupActive(history: Entry[], binding: WorkspaceRepositoryReceipt) {
  return history.find(entry => running(entry) && sameBinding(entry, binding))
}

async function legacyReceipt(storage: Pick<PublicationStorage, "get">): Promise<PublicationReceipt | null> {
  const raw = await storage.get<unknown>(PUBLICATION_KEY)
  try { return parsePublicationReceipt(raw) } catch { return null }
}

function legacyMatches(legacy: PublicationReceipt, binding: WorkspaceRepositoryReceipt): boolean {
  return legacy.repository === binding.repository && legacy.branch === binding.workingBranch && legacy.baseBranch === binding.baseBranch
}

async function readStatus(deps: WorkspacePublishDeps): Promise<Response> {
  const binding = await currentBinding(deps)
  if (!binding) return reply({ selection: null, pending: null, publication: null })
  const [{ pending, publication, evidence }, token] = await Promise.all([
    readWorkspacePublicationReview(deps.storage, binding), deps.token(binding.repository),
  ])
  // Public Git refs can be observed even when this agent cannot push.
  const [selection, idle] = await Promise.all([pending ? null : readSelection(deps, binding, token), deps.idle()])
  const { blocked } = publicationAccess(idle, token)
  if (JSON.stringify(await currentBinding(deps)) !== JSON.stringify(binding)) {
    return reply({ code: "WORKSPACE_REVIEW_BINDING_CHANGED", error: "The repository binding changed. Refresh Review before publishing." }, 409)
  }
  return reply({ selection, pending, publication, blocked, ...(evidence ? { evidence } : {}) })
}

/** Read binding-scoped receipts without sampling the runtime or remote branch. */
export async function readWorkspacePublicationReview(
  storage: Pick<PublicationStorage, "get">, binding: WorkspaceRepositoryReceipt,
): Promise<WorkspacePublicationReview> {
  const [saved, legacy] = await Promise.all([storage.get<Entry[]>(JOURNAL), legacyReceipt(storage)])
  const history = (saved ?? []).filter(entry => sameBinding(entry, binding))
  const active = history.find(running)
  const completed = history.find(entry => entry.stage === "completed")
  const latest = history[0]
  const publication = completed?.stage === "completed" ? completed.receipt : legacy && legacyMatches(legacy, binding) ? legacy : null
  const evidence = publication ? await evidenceSummary(storage, binding, publication).catch(() => null) : null
  return {
    pending: active ? pendingReview(active) : null,
    publication,
    evidence,
    stale: latest?.stage === "stale" ? { requestID: latest.input.requestID, revision: latest.input.revision } : null,
  }
}

function pendingReview(entry: Entry) {
  const { requestID, revision } = entry.input
  const draftRejection = entry.stage === "pushed" ? entry.draftRejection : undefined
  return { requestID, revision, ...(draftRejection ? { draftRejection } : {}) }
}

async function readSelection(deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt, token?: string): Promise<WorkspaceRevisionSelection | null> {
  const head = await deps.reviewHead?.(binding)
  if (!head || head.commit === binding.baseCommit) return null
  const remoteHead = await observeRemote(binding, token)
  if (remoteHead === undefined) return null
  return { bindingID: binding.bindingID, base: binding.baseCommit, commit: head.commit, tree: head.tree, remoteHead }
}

function pending(requestID: string, restoreUnavailable = false): Response {
  return reply({
    error: restoreUnavailable ? "The workspace could not be restored for publication. Retry this request after recovery." :
      "Publication is pending. Retry this request to verify the working branch and pull request.",
    code: "WORKSPACE_PUBLICATION_PENDING", requestID,
  }, 503)
}
function rejectionResolved(requestID: string): Response {
  return reply({ requestID, draftRejectionResolved: true, message: DRAFT_REJECTION_RESOLVED })
}

function unresolvedDraftRejection(requestID: string, status: DraftRejectionStatus): Response {
  return reply({
    requestID, code: "WORKSPACE_DRAFT_CREATION_REJECTED", draftRejection: status,
    error: "The branch was pushed, but GitHub refused the draft pull request (HTTP " + status + "). End the failed attempt in Work Review to start a fresh review. The pushed branch will stay on GitHub.",
  }, 409)
}

function stale(requestID: string, effect?: StaleEffect): Response {
  const error = effect === "pull_request_verified" ? "The pull request was verified, then the branch changed. Inspect the pull request on GitHub before publishing again." :
    effect === "branch_verified" ? "The reviewed remote head was verified but the branch has since changed. Inspect GitHub before starting a new publication." :
    effect === "possible" ? "The remote branch changed while publication was unresolved. Inspect GitHub for partial effects before starting a new publication." :
      "The bound checkout or remote head no longer matches the reviewed revision. Refresh Review before publishing."
  return reply({
    error, code: "WORKSPACE_PUBLICATION_STALE", requestID, ...(effect ? { effect } : {}),
  }, 409)
}
function conflict(requestID: string): Response {
  return reply({ error: "This request ID belongs to another publication.", code: "WORKSPACE_PUBLICATION_CONFLICT", requestID }, 409)
}
function reviewRequired(): Response {
  return reply({ error: "New publication requires the reviewed binding, base, commit, tree and expected remote head.", code: "WORKSPACE_PUBLICATION_REVIEW_REQUIRED" }, 409)
}

function matchesRequest(saved: ReviewedRequest, input: PublicationRequest): boolean {
  return resumeOnly(input) || JSON.stringify(saved) === JSON.stringify(input)
}
function resumeOnly(input: PublicationRequest) {
  return input.revision === undefined && input.title === undefined && input.body === undefined
}

function historyUnavailable(error = "Publication history could not be verified. Retry the same request.") {
  return reply({ code: "WORKSPACE_PUBLICATION_HISTORY_UNAVAILABLE", error }, 503)
}

async function replayOutcome(storage: PublicationStorage, binding: WorkspaceRepositoryReceipt, input: PublicationRequest) {
  const key = OUTCOME_PREFIX + input.requestID
  try {
    const outcome = await storage.get<unknown>(key)
    if (outcome === undefined) return undefined
    if (!isPublicationOutcome(key, outcome)) return historyUnavailable()
    if (outcome.bindingDigest !== await bindingDigest(binding)) return conflict(input.requestID)
    if (!resumeOnly(input) && outcome.requestDigest !== await requestDigest(input)) return conflict(input.requestID)
    if (outcome.stage === "stale") return stale(input.requestID, outcome.effect)
    if (outcome.stage === "rejection-resolved") return rejectionResolved(input.requestID)
    if (!legacyMatches(outcome.receipt, binding)) return historyUnavailable()
    return reply({ publication: outcome.receipt, evidence: outcome.evidence })
  } catch { return historyUnavailable() }
}

async function publish(deps: WorkspacePublishDeps, input: PublicationRequest): Promise<Response> {
  const binding = await currentBinding(deps)
  if (!binding) return reply({ error: "Publish a reviewed revision from a materialized repository binding.", code: "WORKSPACE_NOT_BOUND" }, 409)
  const history = await deps.storage.get<Entry[]>(JOURNAL) ?? []
  const prior = history.find(entry => entry.input.requestID === input.requestID)
  if (prior) return sameBinding(prior, binding) ? resume(deps, history, prior, input) : conflict(input.requestID)
  const archived = await replayOutcome(deps.storage, binding, input)
  if (archived) return archived
  return publishUnrecorded(deps, history, binding, input)
}

async function publishUnrecorded(deps: WorkspacePublishDeps, history: Entry[], binding: WorkspaceRepositoryReceipt, input: PublicationRequest) {
  const legacy = await legacyReceipt(deps.storage)
  if (legacy?.requestID === input.requestID) return replayLegacy(legacy, binding, input)
  if (input.resolveDraftRejection) return reviewRequired()
  return start(deps, history, binding, input)
}

function replayLegacy(legacy: PublicationReceipt, binding: WorkspaceRepositoryReceipt, input: PublicationRequest) {
  return !input.revision && legacyMatches(legacy, binding) ? reply({ publication: legacy }) : conflict(input.requestID)
}

function publicationAccess(idle: boolean, token?: string): { blocked: PublicationBlock } | { blocked?: never; token: string } {
  if (!idle) return { blocked: "WORKSPACE_BUSY" }
  if (!token?.trim()) return { blocked: "GITHUB_CREDENTIAL_UNAVAILABLE" }
  return { token }
}

async function readyToken(deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt): Promise<string | Response> {
  const idle = await deps.idle()
  const access = publicationAccess(idle, idle ? await deps.token(binding.repository) : undefined)
  if (access.blocked) return reply({ code: access.blocked, error: publicationBlockReason(access.blocked) }, 409)
  return access.token
}

async function observeRemote(binding: WorkspaceRepositoryReceipt, token?: string): Promise<string | null | undefined> {
  return readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token }).catch(() => undefined)
}

async function record(storage: PublicationStorage, history: Entry[], next: Entry) {
  const others = history.filter(entry => entry.input.requestID !== next.input.requestID)
  if (others.length >= HISTORY_LIMIT) throw new Error("Publication journal has no reserved slot")
  await storage.put(JOURNAL, [next, ...others])
}

// The admission lock spans archival and publication. Persist the outgoing
// result first so an interrupted write leaves the original journal authoritative.
async function reserveSlot(storage: PublicationStorage, history: Entry[]) {
  if (history.length < HISTORY_LIMIT) return history
  const entry = [...history].reverse().find((item): item is TerminalEntry => !running(item))
  if (!entry) return historyUnavailable("All eight publication slots are pending. Check GitHub and resolve a pending publication with its original request ID before starting another.")
  try {
    const result = await archivedResult(storage, entry)
    const outcome = await publicationOutcome(entry.binding, entry.input, result)
    const key = OUTCOME_PREFIX + entry.input.requestID
    if (!isPublicationOutcome(key, outcome)) return historyUnavailable()
    await storage.put(key, outcome)
    return history.filter(item => item !== entry)
  } catch { return historyUnavailable() }
}

async function archivedResult(storage: PublicationStorage, entry: TerminalEntry): Promise<TerminalResult> {
  if (entry.stage === "completed") {
    return { stage: entry.stage, receipt: entry.receipt, evidence: await evidenceSummary(storage, entry.binding, entry.receipt) ?? undefined }
  }
  return entry.stage === "stale" ? { stage: entry.stage, effect: entry.effect } : { stage: entry.stage }
}

async function start(
  deps: WorkspacePublishDeps, history: Entry[], binding: WorkspaceRepositoryReceipt, input: PublicationRequest,
): Promise<Response> {
  const active = lookupActive(history, binding)
  if (active) return pending(active.input.requestID)
  const revision = input.revision
  if (!revision) return reviewRequired()
  if (revision.bindingID !== binding.bindingID || revision.base !== binding.baseCommit) return stale(input.requestID)
  if (revision.commit === revision.base) {
    return reply({ error: "The reviewed commit equals the repository base.", code: "WORKSPACE_NOTHING_TO_PUBLISH" }, 409)
  }
  const token = await readyToken(deps, binding)
  if (token instanceof Response) return token
  const remote = await observeRemote(binding, token)
  if (remote === undefined) return reply({ error: "The remote working branch could not be verified. Retry the same request.", code: "GITHUB_UNAVAILABLE" }, 502)
  if (remote !== revision.remoteHead) return stale(input.requestID)

  const reserved = await reserveSlot(deps.storage, history)
  if (reserved instanceof Response) return reserved
  return pushAndFinish(deps, reserved, { input: { ...input, revision }, binding, stage: "prepared" }, token)
}

async function resume(
  deps: WorkspacePublishDeps, history: Entry[], prior: Entry, input: PublicationRequest,
): Promise<Response> {
  if (!matchesRequest(prior.input, input)) return conflict(input.requestID)
  if (prior.stage === "completed") return completedPublication(deps, prior.binding, prior.input.revision, prior.receipt)
  if (prior.stage === "stale") return stale(input.requestID, prior.effect)
  if (prior.stage === "rejection-resolved") return rejectionResolved(input.requestID)
  const token = await readyToken(deps, prior.binding)
  if (token instanceof Response) return token
  return input.resolveDraftRejection ? resolveDraftRejection(deps, history, prior, token) : reconcile(deps, history, prior, token)
}

async function resolveDraftRejection(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  const { input, binding } = intent
  const { requestID, revision } = input
  if (intent.stage !== "pushed" || intent.draft !== "attempted" || !isDraftRejectionStatus(intent.draftRejection)) {
    return reply({
      requestID, code: "WORKSPACE_PUBLICATION_PENDING",
      error: "GitHub's earlier response could not establish a refusal. Check for the original pull request before starting another publication.",
    }, 409)
  }
  if (await observeRemote(binding, token) !== revision.commit) return draftResolutionHeadBlocked(requestID)
  const verified = await checkDraftRecovery({
    repository: binding.repository, branch: binding.workingBranch, baseBranch: binding.baseBranch, commit: revision.commit, token,
  }).catch(() => "competing" as const)
  if (verified === "competing") return reply({
    requestID, code: "WORKSPACE_DRAFT_RESOLUTION_BLOCKED",
    error: "The pull request history could not rule out a competing or prior pull request. Check GitHub and reconcile the original request.",
  }, 409)
  if (verified !== "clear") return confirmAndFinish(deps, history, intent, token)
  if (await observeRemote(binding, token) !== revision.commit) return draftResolutionHeadBlocked(requestID)
  await record(deps.storage, history, { input, binding, stage: "rejection-resolved" })
  return rejectionResolved(requestID)
}

function draftResolutionHeadBlocked(requestID: string): Response {
  return reply({
    requestID, code: "WORKSPACE_DRAFT_RESOLUTION_BLOCKED",
    error: "The pushed branch could not be verified at the original commit. Inspect GitHub for changes before resolving this attempt.",
  }, 409)
}

async function reconcile(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  const { revision, requestID } = intent.input
  const remote = await observeRemote(intent.binding, token)
  if (remote === undefined) return pending(requestID)
  if (remote === revision.commit && (intent.stage === "pushed" || (intent.stage === "attempting" && remote !== revision.remoteHead))) {
    return confirmAndFinish(deps, history, intent, token)
  }
  if (intent.stage !== "pushed" && remote === revision.remoteHead) return pushAndFinish(deps, history, intent, token)
  const effect = intent.stage === "pushed" ? "branch_verified" : intent.stage === "attempting" ? "possible" : undefined
  return finishStale(deps.storage, history, intent, effect)
}

async function finishStale(storage: PublicationStorage, history: Entry[], intent: PublicationIntent, effect?: StaleEffect) {
  await record(storage, history, { ...intent, stage: "stale", effect })
  return stale(intent.input.requestID, effect)
}

async function pushAndFinish(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  await record(deps.storage, history, { ...intent, stage: "attempting" })
  const pushToken = deps.preparePush ? await deps.preparePush().catch(() => undefined) : undefined
  const result = await controlPush(deps, intent.input.revision, pushToken ?? token)
  if (result === "stale") return finishStale(deps.storage, history, intent, intent.stage === "attempting" ? "possible" : undefined)
  if ((result === "unsupported" || result === "restore-unavailable") && intent.stage === "prepared") {
    await record(deps.storage, history, intent)
  }
  if (result === "unsupported") return reply({
    error: "The runtime image does not support reviewed publication. Upgrade the runtime, then retry this request.",
    code: "WORKSPACE_PUBLICATION_PENDING", requestID: intent.input.requestID,
  }, 503)
  if (result !== "verified") return pending(intent.input.requestID, result === "restore-unavailable")
  return confirmAndFinish(deps, history, intent, token)
}

async function controlPush(deps: WorkspacePublishDeps, revision: WorkspaceRevisionSelection, token: string) {
  try {
    const response = await deps.useReadyControl({
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision, token }),
      redirect: "manual",
    })
    return await classifyControlPush(response, revision.commit)
  } catch { /* An interrupted push may have reached GitHub. */ }
  return "unknown"
}

async function classifyControlPush(response: Response, commit: string) {
  if ([404, 405].includes(response.status)) return "unsupported"
  const { code, commit: reportedCommit, pushed } = (await response.json().catch(() => null) ?? {}) as { code?: unknown; commit?: unknown; pushed?: unknown }
  if (response.ok) return reportedCommit === commit && typeof pushed === "boolean" ? "verified" : "unknown"
  if (response.status === 409 && code === "WORKSPACE_PUBLICATION_STALE") return "stale"
  return code === "WORKSPACE_PUBLICATION_RESTORE_UNAVAILABLE" ? "restore-unavailable" : "unknown"
}

class MissingDraft extends Error {}

async function draftFailure(deps: WorkspacePublishDeps, history: Entry[], intent: Extract<PendingIntent, { stage: "pushed" }>, error: unknown) {
  const { requestID } = intent.input
  if (error instanceof DraftCreateRejected) {
    await record(deps.storage, history, { ...intent, draft: "attempted", draftRejection: error.status })
    return unresolvedDraftRejection(requestID, error.status)
  }
  if (!(error instanceof MissingDraft)) return pending(requestID)
  if (intent.draftRejection) return unresolvedDraftRejection(requestID, intent.draftRejection)
  return reply({
    error: "No matching open pull request was found. Check GitHub for a closed, merged or missing pull request. Retry the same request ID only when a matching pull request is open.",
    code: "WORKSPACE_PUBLICATION_PENDING", requestID,
  }, 503)
}

async function resolveDraft(deps: WorkspacePublishDeps, history: Entry[], intent: Extract<PendingIntent, { stage: "pushed" }>, token: string) {
  const { input, binding, draft } = intent
  const { revision } = input
  let mayCreate = draft === "ready"
  const pullRequest = await ensureDraftPullRequest({
    permitCreate: async () => {
      if (!mayCreate) throw new MissingDraft()
      await record(deps.storage, history, { input, binding, stage: "pushed", draft: "attempted" })
      mayCreate = false
      return true
    },
    repository: binding.repository, branch: binding.workingBranch, baseBranch: binding.baseBranch, commit: revision.commit, token,
    title: input.title ?? `Aboiteau: ${binding.workingBranch}`,
    body: input.body ?? `Opened by Aboiteau from a reviewed workspace.\n\nBase: ${revision.base}\nHead: ${revision.commit}`,
  })
  // An existing matching pull also consumes this operation's create permission.
  // Losing the final branch read must not turn a later closure into a new draft.
  if (mayCreate) await record(deps.storage, history, { ...intent, draft: "matched" })
  return pullRequest
}

async function confirmAndFinish(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  const { input, binding } = intent
  const { revision, requestID } = input
  // Older pushed rows do not prove whether a create reached GitHub. They can
  // still reconcile an exact open pull, but absence cannot authorize a POST.
  const pushed = intent.stage === "pushed" ? intent : { input, binding, stage: "pushed", draft: "ready" } as const
  await record(deps.storage, history, pushed)
  const remote = await observeRemote(binding, token)
  if (remote === undefined) return pending(requestID)
  if (remote !== revision.commit) return finishStale(deps.storage, history, intent, "branch_verified")
  const pullRequest = await resolveDraft(deps, history, pushed, token).catch((error: unknown) => draftFailure(deps, history, pushed, error))
  if (pullRequest instanceof Response) return pullRequest
  const confirmed = await observeRemote(binding, token)
  if (confirmed === undefined) return pending(requestID)
  if (confirmed !== revision.commit) return finishStale(deps.storage, history, intent, "pull_request_verified")
  const receipt: PublicationReceipt = {
    schemaVersion: 1, requestID, repository: binding.repository, branch: binding.workingBranch,
    baseBranch: binding.baseBranch, commit: revision.commit, pullRequest, publishedAt: deps.now(),
  }
  await record(deps.storage, history, { input, binding, stage: "completed", receipt })
  if (!deps.reviewChecks) return reply({ publication: receipt })
  const evidence = await deliverEvidence({ deps, binding, revision, receipt, token })
  return reply({ publication: receipt, evidence })
}


async function readEvidenceRecords(storage: Pick<PublicationStorage, "get">): Promise<ReviewEvidenceRecord[]> {
  const saved = await storage.get<unknown>(EVIDENCE_KEY)
  if (!Array.isArray(saved)) return []
  const records: ReviewEvidenceRecord[] = []
  for (const entry of saved) {
    try { records.push(parseReviewEvidenceRecord(entry)) } catch { /* Malformed retained evidence is ignored, never trusted. */ }
  }
  return records
}

async function saveEvidenceRecord(
  storage: PublicationStorage, records: ReviewEvidenceRecord[], next: ReviewEvidenceRecord,
): Promise<void> {
  const others = records.filter((record) => record.requestID !== next.requestID)
  await storage.put(EVIDENCE_KEY, [next, ...others].slice(0, HISTORY_LIMIT))
}

function evidenceCheck(check: WorkspaceReviewCheck): ReviewEvidenceCheck {
  const base = { requestID: check.requestID, argv: [...check.argv], status: check.status }
  if (!check.result) {
    return { ...base, outcome: null, exitCode: null, finishedAt: null, provenance: null, cleanup: null }
  }
  const { outcome, exitCode, finishedAt, provenance, cleanup } = check.result
  return { ...base, outcome, exitCode, finishedAt, provenance, cleanup }
}

async function composeEvidence(
  deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt,
  revision: WorkspaceRevisionSelection, receipt: PublicationReceipt,
): Promise<ReviewEvidenceRecord> {
  const base = {
    requestID: receipt.requestID, repository: receipt.repository, branch: receipt.branch,
    baseBranch: receipt.baseBranch, base: revision.base, commit: revision.commit, tree: revision.tree,
    pullRequest: receipt.pullRequest, publishedAt: receipt.publishedAt, now: deps.now(),
  }
  let retained: WorkspaceReviewCheck[] | undefined
  try { retained = await deps.reviewChecks?.(binding) } catch { retained = undefined }
  const checks = (retained ?? [])
    .filter((check) => check.commit === revision.commit && check.tree === revision.tree)
    .map(evidenceCheck)
  const checksState = retained === undefined ? "unavailable" as const : "available" as const
  try {
    return composeReviewEvidence({ ...base, checksState, checks })
  } catch {
    // Retained rows that fail validation degrade to an honest unavailable record.
    return composeReviewEvidence({ ...base, checksState: "unavailable", checks: [] })
  }
}

/**
 * Deliver the frozen evidence body for one publication revision.
 *
 * The record is composed once, so every retry sends the same body and the
 * marker upsert updates one pull-request comment. A failed write never
 * alters the completed draft receipt; outcomes are reported independently.
 */
async function deliverEvidence(input: {
  deps: WorkspacePublishDeps
  binding: WorkspaceRepositoryReceipt
  revision: WorkspaceRevisionSelection
  receipt: PublicationReceipt
  token: string
}): Promise<ReviewEvidenceSummary> {
  const { deps, binding, revision, receipt, token } = input
  const records = await readEvidenceRecords(deps.storage).catch(() => [])
  const existing = records.find((record) => record.requestID === receipt.requestID)
  let record = existing && existing.commit === revision.commit && existing.tree === revision.tree
    ? existing
    : await composeEvidence(deps, binding, revision, receipt)
  record = { ...record, attempts: record.attempts + 1, updatedAt: deps.now() }
  await saveEvidenceRecord(deps.storage, records, record).catch(() => {})
  try {
    const comment = await upsertPullRequestComment({
      repository: receipt.repository, pullNumber: receipt.pullRequest.number, token,
      marker: reviewEvidenceMarker(record.requestID, record.commit),
      body: formatReviewEvidenceComment(record), fetcher: deps.evidenceFetcher,
    })
    record = { ...record, delivery: "delivered", commentID: comment.id, commentURL: comment.url, updatedAt: deps.now() }
  } catch {
    record = { ...record, delivery: "failed", updatedAt: deps.now() }
  }
  await saveEvidenceRecord(deps.storage, records, record).catch(() => {})
  return summarizeReviewEvidence(record)
}

function matchesEvidenceRecord(record: ReviewEvidenceRecord | undefined, receipt: PublicationReceipt): boolean {
  if (!record) return false
  return record.commit === receipt.commit && record.repository === receipt.repository &&
    record.branch === receipt.branch && record.baseBranch === receipt.baseBranch &&
    record.pullRequest.number === receipt.pullRequest.number && record.pullRequest.url === receipt.pullRequest.url
}

async function evidenceSummary(
  storage: Pick<PublicationStorage, "get">, binding: WorkspaceRepositoryReceipt, receipt: PublicationReceipt,
): Promise<ReviewEvidenceSummary | null> {
  if (receipt.repository !== binding.repository || receipt.branch !== binding.workingBranch ||
      receipt.baseBranch !== binding.baseBranch) return null
  const records = await readEvidenceRecords(storage)
  const record = records.find((entry) => entry.requestID === receipt.requestID)
  if (!matchesEvidenceRecord(record, receipt) || !record) return null
  return summarizeReviewEvidence(record)
}

async function completedPublication(
  deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt,
  revision: WorkspaceRevisionSelection, receipt: PublicationReceipt,
): Promise<Response> {
  if (!deps.reviewChecks) return reply({ publication: receipt })
  const records = await readEvidenceRecords(deps.storage).catch(() => [])
  const existing = records.find((record) => record.requestID === receipt.requestID)
  if (existing?.delivery === "delivered" && existing.commit === revision.commit && existing.tree === revision.tree) {
    return reply({ publication: receipt, evidence: summarizeReviewEvidence(existing) })
  }
  const token = await deps.token(binding.repository).catch(() => undefined)
  if (!token) {
    const pending = existing ?? await composeEvidence(deps, binding, revision, receipt)
    if (!existing) await saveEvidenceRecord(deps.storage, records, pending).catch(() => {})
    return reply({ publication: receipt, evidence: summarizeReviewEvidence(pending) })
  }
  const evidence = await deliverEvidence({ deps, binding, revision, receipt, token })
  return reply({ publication: receipt, evidence })
}
/** Reads the latest receipt, including the retained receipt from older deployments. */
export async function readPublication(storage: PublicationStorage): Promise<PublicationReceipt | null> {
  const history = await storage.get<Entry[]>(JOURNAL) ?? []
  const latest = history.find(entry => entry.stage === "completed")
  return latest?.stage === "completed" ? latest.receipt : legacyReceipt(storage)
}
