import { workspacePublishBackend as backend } from "../blood/api-workspace-publish"
import { DRAFT_REJECTION_RESOLVED, isDraftRejectionStatus, type DraftRejectionStatus } from "../workspace-publication-contract"
import type { ConversationState } from "../state"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRevisionSelection } from "../workspace-revision"
import type { WorkspacePublicationReview, WorkspaceReviewCheck } from "../workspace-review"
import type { ConversationRuntimeAccess } from "./runtime-access"
import type { ContainerPort } from "../opencode"
import {
  checkDraftRecovery, DraftCreateRejected, ensureDraftPullRequest, parsePublicationReceipt, parsePublicationRequest, readWorkspaceRemoteHead,
  WorkspacePublicationError, type PublicationReceipt, type PublicationRequest,
} from "../workspace-publication"
import type { ReviewEvidenceCapability, ReviewEvidenceSummary } from "../workspace-review-evidence"
import {
  bindingDigest, isPublicationOutcome, OUTCOME_PREFIX, publicationOutcome, requestDigest, type StaleEffect, type TerminalResult,
} from "./publication-outcome"
import {
  EVIDENCE_KEY, evidenceCapabilityState, isRetainedEvidenceHistory, publicationEvidenceSummary,
  resumeEvidenceDelivery, startEvidenceDelivery, type EvidenceCapabilityState,
} from "./workspace-publish-evidence"

export { EVIDENCE_KEY }
export const PUBLICATION_KEY = "workspacePublication"
const JOURNAL = "workspacePublicationJournal"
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
  evidenceCapability?(repository: string): Promise<ReviewEvidenceCapability | undefined>
  evidenceFetcher?: typeof fetch
  token(repository: string): Promise<string | undefined>
  /** Install a push-scope git interceptor and return its scoped gpx_ grant. */
  preparePush?(): Promise<string | undefined>
  now(): number
}
export interface ReviewedConfirmationScope { actor: string; team: string; channel: string; thread: string }
interface ReviewedConfirmation { requestID: string; scope: ReviewedConfirmationScope; input: ReviewedRequest; expiresAt: number }

type ReplyPlan = { status: number; cacheControl: string; body: string }

function replyPlan(plan: ReplyPlan): Response {
  const body: unknown = JSON.parse(plan.body)
  return Response.json(body, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

function errorReply(
  kind: string,
  fields: { requestID?: string; effect?: string | null; blocked?: string | null; restoreUnavailable?: boolean } = {},
): Response {
  return replyPlan(backend.workspacePublishErrorPlan({ kind, ...fields }))
}

function replyPublication(receipt: PublicationReceipt, evidence?: ReviewEvidenceSummary | null): Response {
  return replyPlan(backend.workspacePublishPublicationReply({ receipt, evidence: evidence ?? null }))
}

/** A discarded workspace can bind again while publication history stays scoped to its old binding. */
export function isRetainedPublicationMetadata(key: string, value: unknown): boolean {
  try {
    if (key.startsWith(OUTCOME_PREFIX)) return isPublicationOutcome(key, value)
    if (key === PUBLICATION_KEY) return Boolean(parsePublicationReceipt(value))
    if (key === EVIDENCE_KEY) return isRetainedEvidenceHistory(value)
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
    return errorReply("restore_unavailable")
  }
}

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

export async function workspacePublishRoute(request: Request, deps: WorkspacePublishDeps): Promise<Response> {
  const route = backend.workspacePublishRequestPlan({ method: request.method })
  if (route.action === "status") return readStatus(deps)
  if (route.action === "method_not_allowed") {
    return new Response(route.message, { status: route.status, headers: { allow: route.allow } })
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

/** @deprecated A request ID alone cannot prove which preview the actor approved. */
export async function workspacePublishReviewedSelection(_deps: WorkspacePublishDeps, _requestID: string): Promise<Response> {
  return invalidConfirmation()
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
  const plan = backend.workspacePublishBinding({
    present: stored !== undefined, value: stored === undefined ? null : stored,
  })
  return plan.kind === "binding" ? plan.binding as WorkspaceRepositoryReceipt : null
}

function sameBinding(entry: PublicationIntent, binding: WorkspaceRepositoryReceipt): boolean {
  return backend.workspacePublishBindingEqual({ left: entry.binding, right: binding })
}

function running(entry: Entry): entry is PendingIntent {
  return entry.stage === "prepared" || entry.stage === "attempting" || entry.stage === "pushed"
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
  if (!binding) {
    return replyPlan(backend.workspacePublishStatusReply({
      selection: null, pending: null, publication: null, blocked: null, evidence: null,
    }))
  }
  const [{ pending, publication, evidence }, token] = await Promise.all([
    readWorkspacePublicationReview(deps.storage, binding, await evidenceCapabilityState(deps, binding.repository)),
    deps.token(binding.repository),
  ])
  // Public Git refs can be observed even when this agent cannot push.
  const [selection, idle] = await Promise.all([pending ? null : readSelection(deps, binding, token), deps.idle()])
  const access = backend.workspacePublishPublicationAccess({ idle, token: token ?? null })
  if (!backend.workspacePublishBindingEqual({ left: await currentBinding(deps), right: binding })) {
    return errorReply("binding_changed")
  }
  return replyPlan(backend.workspacePublishStatusReply({
    selection: selection ?? null,
    pending: pending ?? null,
    publication: publication ?? null,
    blocked: access.blocked,
    evidence: evidence ?? null,
  }))
}

type CompletedEntry = Extract<Entry, { stage: "completed" }>

function boundPublication(
  completed: CompletedEntry | undefined, legacy: PublicationReceipt | null, binding: WorkspaceRepositoryReceipt,
): { receipt: PublicationReceipt; revision?: WorkspaceRevisionSelection } | null {
  if (completed) return { receipt: completed.receipt, revision: completed.input.revision }
  return legacy && legacyMatches(legacy, binding) ? { receipt: legacy } : null
}

function staleReview(latest: Entry | undefined): WorkspacePublicationReview["stale"] {
  return latest?.stage === "stale" ? { requestID: latest.input.requestID, revision: latest.input.revision } : null
}

/** Read binding-scoped receipts without sampling the runtime or remote branch. */
export async function readWorkspacePublicationReview(
  storage: Pick<PublicationStorage, "get">, binding: WorkspaceRepositoryReceipt,
  capability: EvidenceCapabilityState = { known: false },
): Promise<WorkspacePublicationReview> {
  const [saved, legacy] = await Promise.all([storage.get<Entry[]>(JOURNAL), legacyReceipt(storage)])
  const history = (saved ?? []).filter(entry => sameBinding(entry, binding))
  const active = history.find(running)
  const completed = history.find((entry): entry is CompletedEntry => entry.stage === "completed")
  const found = boundPublication(completed, legacy, binding)
  const evidence = found
    ? await publicationEvidenceSummary({
      storage, binding, receipt: found.receipt, revision: found.revision, capability,
    }).catch(() => null)
    : null
  return {
    pending: active ? pendingReview(active) : null,
    publication: found?.receipt ?? null,
    evidence,
    stale: staleReview(history[0]),
  }
}

function pendingReview(entry: Entry): NonNullable<WorkspacePublicationReview["pending"]> {
  const { requestID, revision } = entry.input
  const draftRejection = entry.stage === "pushed" ? entry.draftRejection : undefined
  const draftStatus = entry.stage !== "pushed" || entry.draft === "ready" ? "not_attempted" :
    entry.draft === "matched" ? "matched" : draftRejection ? "rejected" : "unknown"
  const pushStatus = entry.stage === "pushed" ? "verified" : entry.stage === "attempting" ? "unknown" : "not_attempted"
  return { requestID, revision, pushStatus, draftStatus, ...(draftRejection ? { draftRejection } : {}) }
}

async function readSelection(
  deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt, token?: string,
): Promise<WorkspaceRevisionSelection | null> {
  const head = await deps.reviewHead?.(binding)
  const gate = backend.workspacePublishSelectionPlan({
    binding, head: head ?? null, remoteKnown: false, remote: null,
  })
  if (gate.kind === "none") return null
  const remoteHead = await observeRemote(binding, token)
  if (remoteHead === undefined) return null
  const plan = backend.workspacePublishSelectionPlan({
    binding, head: head ?? null, remoteKnown: true, remote: remoteHead,
  })
  return plan.kind === "selection" && plan.selection ? plan.selection : null
}

function pending(requestID: string, restoreUnavailable = false): Response {
  return errorReply("pending", { requestID, restoreUnavailable })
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
  return errorReply("stale", { requestID, effect })
}

function conflict(requestID: string): Response {
  return errorReply("conflict", { requestID })
}

function reviewRequired(): Response {
  return errorReply("review_required")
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
  return !input.revision && legacyMatches(legacy, binding) ? replyPublication(legacy) : conflict(input.requestID)
}

async function readyToken(deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt): Promise<string | Response> {
  const idle = await deps.idle()
  const token = idle ? await deps.token(binding.repository) : undefined
  const access = backend.workspacePublishPublicationAccess({ idle, token: token ?? null })
  if (access.blocked !== null) return errorReply("blocked", { blocked: access.blocked })
  return access.token ?? token ?? ""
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
    const evidence = await publicationEvidenceSummary({
      storage, binding: entry.binding, receipt: entry.receipt, revision: entry.input.revision, capability: { known: false },
    })
    return { stage: entry.stage, receipt: entry.receipt, evidence: evidence ?? undefined }
  }
  return entry.stage === "stale" ? { stage: entry.stage, effect: entry.effect } : { stage: entry.stage }
}

async function start(
  deps: WorkspacePublishDeps, history: Entry[], binding: WorkspaceRepositoryReceipt, input: PublicationRequest,
): Promise<Response> {
  const plan = backend.workspacePublishStartPlan({ history, binding, input })
  if (plan.action === "pending") return errorReply("pending", { requestID: plan.requestID })
  if (plan.action === "review_required") return errorReply("review_required")
  if (plan.action === "stale") return errorReply("stale", { requestID: plan.requestID })
  if (plan.action === "nothing_to_publish") return errorReply("nothing_to_publish")
  const token = await readyToken(deps, binding)
  if (token instanceof Response) return token
  const remote = await observeRemote(binding, token)
  const remotePlan = backend.workspacePublishStartRemotePlan({
    intent: plan.intent, remoteKnown: remote !== undefined, remote: remote ?? null,
  })
  if (remotePlan.action === "github_unavailable") return errorReply("github_unavailable")
  if (remotePlan.action === "stale") return errorReply("stale", { requestID: remotePlan.requestID })
  const reserved = await reserveSlot(deps.storage, history)
  if (reserved instanceof Response) return reserved
  return pushAndFinish(deps, reserved, plan.intent as PendingIntent, token)
}

async function resume(
  deps: WorkspacePublishDeps, history: Entry[], prior: Entry, input: PublicationRequest,
): Promise<Response> {
  if (!backend.workspacePublishMatchesRequest({ saved: prior.input, input })) return conflict(input.requestID)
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
  if (remote === revision.commit && intent.stage !== "prepared" && (intent.stage === "pushed" || remote !== revision.remoteHead)) {
    return confirmAndFinish(deps, history, intent, token)
  }
  // A stale ref cannot prove a dispatched push failed. Only a known pre-dispatch
  // refusal restores the prepared state and permits the first actual push.
  if (remote === revision.remoteHead) {
    if (intent.stage === "attempting") return pending(requestID)
    if (intent.stage === "prepared") return pushAndFinish(deps, history, intent, token)
  }
  return finishStale(deps.storage, history, intent, staleEffect(intent.stage))
}

function staleEffect(stage: PendingIntent["stage"]) {
  return stage === "pushed" ? "branch_verified" : stage === "attempting" ? "possible" : undefined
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
  const body: unknown = response.status === 404 || response.status === 405
    ? null
    : await response.json().catch(() => null) ?? {}
  return backend.workspacePublishControlPush({
    status: response.status, ok: response.ok, commit, body,
  }).kind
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
  const request = backend.workspacePublishPullRequest({ binding, input, revision })
  let mayCreate = draft === "ready"
  const pullRequest = await ensureDraftPullRequest({
    permitCreate: async () => {
      if (!mayCreate) throw new MissingDraft()
      await record(deps.storage, history, { input, binding, stage: "pushed", draft: "attempted" })
      mayCreate = false
      return true
    },
    repository: request.repository, branch: request.branch, baseBranch: request.baseBranch,
    commit: request.commit, token, title: request.title, body: request.body,
  })
  // An existing matching pull also consumes this operation's create permission.
  // Losing the final branch read must not turn a later closure into a new draft.
  if (mayCreate) await record(deps.storage, history, { ...intent, draft: "matched" })
  return pullRequest
}

async function confirmRemoteGate(input: {
  deps: WorkspacePublishDeps
  history: Entry[]
  intent: PublicationIntent
  token: string
  effect: "branch_verified" | "pull_request_verified"
}): Promise<Response | "proceed"> {
  const { deps, history, intent, token, effect } = input
  const { revision, requestID } = intent.input
  const remote = await observeRemote(intent.binding, token)
  const gate = backend.workspacePublishConfirmGate({
    commit: revision.commit, remoteKnown: remote !== undefined, remote: remote ?? null, effect,
  })
  if (gate.action === "pending") return errorReply("pending", { requestID })
  if (gate.action === "stale") return finishStale(deps.storage, history, intent, effect)
  return "proceed"
}

async function confirmAndFinish(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  const { input, binding } = intent
  const { revision } = input
  // Older pushed rows do not prove whether a create reached GitHub. They can
  // still reconcile an exact open pull, but absence cannot authorize a POST.
  const pushed = intent.stage === "pushed" ? intent : { input, binding, stage: "pushed", draft: "ready" } as const
  await record(deps.storage, history, pushed)
  const firstGate = await confirmRemoteGate({ deps, history, intent, token, effect: "branch_verified" })
  if (firstGate !== "proceed") return firstGate
  const pullRequest = await resolveDraft(deps, history, pushed, token).catch((error: unknown) => draftFailure(deps, history, pushed, error))
  if (pullRequest instanceof Response) return pullRequest
  const secondGate = await confirmRemoteGate({ deps, history, intent, token, effect: "pull_request_verified" })
  if (secondGate !== "proceed") return secondGate
  const receipt = backend.workspacePublishReceipt({
    binding, input, revision, pullRequest, now: deps.now(),
  }) as PublicationReceipt
  await record(deps.storage, history, { input, binding, stage: "completed", receipt })
  if (!deps.reviewChecks) return replyPublication(receipt)
  const evidence = await startEvidenceDelivery({ deps, binding, revision, receipt, token })
  return replyPublication(receipt, evidence)
}

async function completedPublication(
  deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt,
  revision: WorkspaceRevisionSelection, receipt: PublicationReceipt,
): Promise<Response> {
  if (!deps.reviewChecks) return replyPublication(receipt)
  const evidence: ReviewEvidenceSummary = await resumeEvidenceDelivery({ deps, binding, revision, receipt })
  return replyPublication(receipt, evidence)
}
/** Reads the latest receipt, including the retained receipt from older deployments. */
export async function readPublication(storage: PublicationStorage): Promise<PublicationReceipt | null> {
  const history = await storage.get<Entry[]>(JOURNAL) ?? []
  const plan = backend.workspacePublishJournalReceipt({ saved: history })
  if (plan.found) return plan.receipt as PublicationReceipt
  return legacyReceipt(storage)
}