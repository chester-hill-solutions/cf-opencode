import { backend } from "../blood/backend"
import { WorkspacePublicationError } from "../workspace-publication-contract"
import type { ConversationState } from "../state"
import type { WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRevisionSelection } from "../workspace-revision"
import type { WorkspacePublicationReview, WorkspaceReviewCheck } from "../workspace-review"
import type { ConversationRuntimeAccess } from "./runtime-access"
import type { ContainerPort } from "../opencode"
import {
  ensureDraftPullRequest, parsePublicationReceipt, parsePublicationRequest, readWorkspaceRemoteHead,
  upsertPullRequestComment, type PublicationReceipt, type PublicationRequest,
} from "../workspace-publication"
import {
  formatReviewEvidenceComment, reviewEvidenceMarker, summarizeReviewEvidence,
  type ReviewEvidenceRecord, type ReviewEvidenceSummary,
} from "../workspace-review-evidence"

export const PUBLICATION_KEY = "workspacePublication"
const JOURNAL = "workspacePublicationJournal"
export const EVIDENCE_KEY = "workspaceReviewEvidence"

interface ReviewedRequest extends PublicationRequest {
  revision: WorkspaceRevisionSelection
}
interface PublicationIntent {
  input: ReviewedRequest
  binding: WorkspaceRepositoryReceipt
}
type PendingIntent = PublicationIntent & { stage: "prepared" | "attempting" | "pushed" }
type StaleEffect = "possible" | "branch_verified" | "pull_request_verified"
type Entry = PendingIntent | PublicationIntent & (
  { stage: "stale"; effect?: StaleEffect } |
  { stage: "completed"; receipt: PublicationReceipt }
)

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
  token(): Promise<string | undefined>
  now(): number
}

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
    return backend.workspacePublishRetainedMetadata({ key, value: value === undefined ? null : value })
  } catch { return false }
}

function entryStage(entry: unknown, stage: string, extra: {
  effect?: string | null
  receipt?: unknown
  hasReceipt?: boolean
} = {}): unknown {
  return backend.workspacePublishEntryStage({
    entry,
    stage,
    effect: extra.effect ?? null,
    receipt: extra.receipt ?? null,
    hasReceipt: extra.hasReceipt ?? false,
  }).entry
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

export async function workspacePublishRoute(request: Request, deps: WorkspacePublishDeps): Promise<Response> {
  const route = backend.workspacePublishRequestPlan({ method: request.method })
  if (route.action === "status") return readStatus(deps)
  if (route.action === "method_not_allowed") {
    return new Response(route.message, { status: route.status, headers: { allow: route.allow } })
  }
  let input: PublicationRequest
  try { input = parsePublicationRequest(await request.json()) }
  catch { return errorReply("invalid_publication") }
  return deps.withLock(() => publish(deps, input))
}

/**
 * Publish the currently reviewed selection resolved server-side (R2-9.8a):
 * the bound head and remote head are read at action time and publish()
 * re-fences binding, remote head and request identity, so a moved head or
 * remote surfaces as stale instead of publishing the wrong revision.
 */
export async function workspacePublishReviewedSelection(deps: WorkspacePublishDeps, requestID: string): Promise<Response> {
  return deps.withLock(async () => {
    const binding = await currentBinding(deps)
    if (!binding) return errorReply("not_bound")
    const token = await readyToken(deps)
    if (token instanceof Response) return token
    const selection = await readSelection(deps, binding, token)
    if (!selection) return errorReply("review_required")
    return publish(deps, { requestID, revision: selection })
  })
}

async function currentBinding(deps: WorkspacePublishDeps): Promise<WorkspaceRepositoryReceipt | null> {
  const stored = (await deps.state()).workspaceRepository
  const plan = backend.workspacePublishBinding({
    present: stored !== undefined, value: stored === undefined ? null : stored,
  })
  return plan.kind === "binding" ? plan.binding as WorkspaceRepositoryReceipt : null
}

async function legacyReceipt(storage: Pick<PublicationStorage, "get">): Promise<PublicationReceipt | null> {
  const raw = await storage.get<unknown>(PUBLICATION_KEY)
  try { return parsePublicationReceipt(raw) } catch { return null }
}

async function readStatus(deps: WorkspacePublishDeps): Promise<Response> {
  const binding = await currentBinding(deps)
  if (!binding) {
    return replyPlan(backend.workspacePublishStatusReply({
      selection: null, pending: null, publication: null, blocked: null, evidence: null,
    }))
  }
  const [{ pending, publication, evidence }, token] = await Promise.all([
    readWorkspacePublicationReview(deps.storage, binding), deps.token(),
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

/** Read binding-scoped receipts without sampling the runtime or remote branch. */
export async function readWorkspacePublicationReview(
  storage: Pick<PublicationStorage, "get">, binding: WorkspaceRepositoryReceipt,
): Promise<WorkspacePublicationReview> {
  const [saved, legacy] = await Promise.all([storage.get<Entry[]>(JOURNAL), legacyReceipt(storage)])
  const plan = backend.workspacePublishReviewProjection({
    saved: saved ?? null, legacy: legacy ?? null, binding,
  })
  const publication = plan.publicationPresent ? plan.publication as PublicationReceipt : null
  const evidence = publication ? await evidenceSummary(storage, binding, publication) : null
  return {
    pending: plan.pending as WorkspacePublicationReview["pending"],
    publication,
    evidence,
    stale: plan.stale as WorkspacePublicationReview["stale"],
  }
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

async function publish(deps: WorkspacePublishDeps, input: PublicationRequest): Promise<Response> {
  const binding = await currentBinding(deps)
  if (!binding) return errorReply("not_bound")
  const history = await deps.storage.get<Entry[]>(JOURNAL) ?? []
  const early = backend.workspacePublishPublishPlan({ history, binding, input, legacy: null })
  if (early.action !== "start") {
    if (early.action === "conflict") return errorReply("conflict", { requestID: early.requestID })
    return resume(deps, history, early.prior as Entry, input)
  }
  const legacy = await legacyReceipt(deps.storage)
  const plan = backend.workspacePublishPublishPlan({ history, binding, input, legacy: legacy ?? null })
  if (plan.action === "conflict") return errorReply("conflict", { requestID: plan.requestID })
  if (plan.action === "resume") return resume(deps, history, plan.prior as Entry, input)
  if (plan.action === "legacy_replay") return replyPublication(plan.publication as PublicationReceipt)
  return start(deps, history, binding, input)
}

async function readyToken(deps: WorkspacePublishDeps): Promise<string | Response> {
  const idle = await deps.idle()
  const token = idle ? await deps.token() : undefined
  const access = backend.workspacePublishPublicationAccess({ idle, token: token ?? null })
  if (access.blocked !== null) return errorReply("blocked", { blocked: access.blocked })
  return access.token ?? token ?? ""
}

async function observeRemote(binding: WorkspaceRepositoryReceipt, token?: string): Promise<string | null | undefined> {
  return readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token }).catch(() => undefined)
}

async function record(storage: PublicationStorage, history: Entry[], next: unknown) {
  const plan = backend.workspacePublishJournalRecord({ history, entry: next })
  await storage.put(JOURNAL, plan.history)
}

async function start(
  deps: WorkspacePublishDeps, history: Entry[], binding: WorkspaceRepositoryReceipt, input: PublicationRequest,
): Promise<Response> {
  const plan = backend.workspacePublishStartPlan({ history, binding, input })
  if (plan.action === "pending") return errorReply("pending", { requestID: plan.requestID })
  if (plan.action === "review_required") return errorReply("review_required")
  if (plan.action === "stale") return errorReply("stale", { requestID: plan.requestID })
  if (plan.action === "nothing_to_publish") return errorReply("nothing_to_publish")
  const token = await readyToken(deps)
  if (token instanceof Response) return token
  const remote = await observeRemote(binding, token)
  const remotePlan = backend.workspacePublishStartRemotePlan({
    intent: plan.intent, remoteKnown: remote !== undefined, remote: remote ?? null,
  })
  if (remotePlan.action === "github_unavailable") return errorReply("github_unavailable")
  if (remotePlan.action === "stale") return errorReply("stale", { requestID: remotePlan.requestID })
  return pushAndFinish(deps, history, plan.intent as PendingIntent, token)
}

async function resume(
  deps: WorkspacePublishDeps, history: Entry[], prior: Entry, input: PublicationRequest,
): Promise<Response> {
  const plan = backend.workspacePublishResumePlan({ prior, input })
  if (plan.action === "conflict") return errorReply("conflict", { requestID: plan.requestID })
  if (plan.action === "completed") {
    return completedPublication(
      deps, plan.binding as WorkspaceRepositoryReceipt,
      plan.revision as WorkspaceRevisionSelection, plan.receipt as PublicationReceipt,
    )
  }
  if (plan.action === "stale") return errorReply("stale", { requestID: plan.requestID, effect: plan.effect })
  const token = await readyToken(deps)
  if (token instanceof Response) return token
  return reconcile(deps, history, plan.intent as PendingIntent, token)
}

async function reconcile(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  const remote = await observeRemote(intent.binding, token)
  const plan = backend.workspacePublishReconcilePlan({
    intent, remoteKnown: remote !== undefined, remote: remote ?? null,
  })
  if (plan.action === "pending") return errorReply("pending", { requestID: plan.requestID })
  if (plan.action === "confirm") return confirmAndFinish(deps, history, intent, token)
  if (plan.action === "push") return pushAndFinish(deps, history, intent, token)
  return finishStale(deps.storage, history, intent, plan.effect ?? undefined)
}

async function finishStale(storage: PublicationStorage, history: Entry[], intent: PublicationIntent, effect?: string) {
  await record(storage, history, entryStage(intent, "stale", { effect: effect ?? null }))
  return errorReply("stale", { requestID: intent.input.requestID, effect: effect ?? null })
}

async function pushAndFinish(deps: WorkspacePublishDeps, history: Entry[], intent: PendingIntent, token: string) {
  await record(deps.storage, history, entryStage(intent, "attempting"))
  const result = await controlPush(deps, intent.input.revision, token)
  const plan = backend.workspacePublishPushResultPlan({ intent, result })
  if (plan.hasRecord) await record(deps.storage, history, plan.recordEntry)
  if (plan.action === "stale") return errorReply("stale", { requestID: plan.requestID, effect: plan.effect })
  if (plan.action === "unsupported") return errorReply("unsupported", { requestID: plan.requestID })
  if (plan.action === "pending") {
    return errorReply("pending", { requestID: plan.requestID, restoreUnavailable: plan.restoreUnavailable })
  }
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
  if (gate.action === "stale") return finishStale(deps.storage, history, intent, gate.effect ?? undefined)
  return "proceed"
}

async function confirmAndFinish(deps: WorkspacePublishDeps, history: Entry[], intent: PublicationIntent, token: string) {
  const { input, binding } = intent
  const { revision, requestID } = input
  await record(deps.storage, history, entryStage(intent, "pushed"))
  const firstGate = await confirmRemoteGate({ deps, history, intent, token, effect: "branch_verified" })
  if (firstGate !== "proceed") return firstGate
  const request = backend.workspacePublishPullRequest({ binding, input, revision })
  const pullRequest = await ensureDraftPullRequest({
    repository: request.repository, branch: request.branch, baseBranch: request.baseBranch,
    commit: request.commit, token, title: request.title, body: request.body,
  }).catch(() => undefined)
  if (!pullRequest) return errorReply("pending", { requestID })
  const secondGate = await confirmRemoteGate({ deps, history, intent, token, effect: "pull_request_verified" })
  if (secondGate !== "proceed") return secondGate
  const receipt = backend.workspacePublishReceipt({
    binding, input, revision, pullRequest, now: deps.now(),
  }) as PublicationReceipt
  await record(deps.storage, history, entryStage(intent, "completed", { receipt, hasReceipt: true }))
  if (!deps.reviewChecks) return replyPublication(receipt)
  const evidence = await deliverEvidence({ deps, binding, revision, receipt, token })
  return replyPublication(receipt, evidence)
}

async function readEvidenceRecords(storage: Pick<PublicationStorage, "get">): Promise<ReviewEvidenceRecord[]> {
  const saved = await storage.get<unknown>(EVIDENCE_KEY)
  return backend.workspacePublishEvidenceRecords({ saved: saved === undefined ? null : saved }).records
}

async function saveEvidenceRecord(
  storage: PublicationStorage, records: ReviewEvidenceRecord[], next: ReviewEvidenceRecord,
): Promise<void> {
  const plan = backend.workspacePublishEvidenceSave({ records, record: next })
  await storage.put(EVIDENCE_KEY, plan.records)
}

async function composeEvidence(
  deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt,
  revision: WorkspaceRevisionSelection, receipt: PublicationReceipt,
): Promise<ReviewEvidenceRecord> {
  const now = deps.now()
  let retained: WorkspaceReviewCheck[] | undefined
  try { retained = await deps.reviewChecks?.(binding) } catch { retained = undefined }
  const plan = backend.workspacePublishComposeEvidence({
    receipt, revision, retainedPresent: retained !== undefined, retained: retained ?? [], now,
  })
  if (!plan.ok || plan.record === null) {
    throw new WorkspacePublicationError("INVALID_PUBLICATION", "Publication metadata is invalid.")
  }
  return plan.record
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
  const selection = backend.workspacePublishEvidenceSelection({ records, receipt, revision })
  let record = selection.reusable && selection.existing !== null
    ? selection.existing
    : await composeEvidence(deps, binding, revision, receipt)
  record = backend.workspacePublishEvidenceAttempt({ record, now: deps.now() })
  await saveEvidenceRecord(deps.storage, records, record).catch(() => {})
  try {
    const comment = await upsertPullRequestComment({
      repository: receipt.repository, pullNumber: receipt.pullRequest.number, token,
      marker: reviewEvidenceMarker(record.requestID, record.commit),
      body: formatReviewEvidenceComment(record), fetcher: deps.evidenceFetcher,
    })
    record = backend.workspacePublishEvidenceDelivery({
      record, delivered: true, commentID: comment.id, commentURL: comment.url, now: deps.now(),
    })
  } catch {
    record = backend.workspacePublishEvidenceDelivery({ record, delivered: false, now: deps.now() })
  }
  await saveEvidenceRecord(deps.storage, records, record).catch(() => {})
  return summarizeReviewEvidence(record)
}

async function evidenceSummary(
  storage: Pick<PublicationStorage, "get">, binding: WorkspaceRepositoryReceipt, receipt: PublicationReceipt,
): Promise<ReviewEvidenceSummary | null> {
  if (!backend.workspacePublishEvidenceBindingMatches({ binding, receipt })) return null
  const records = await readEvidenceRecords(storage).catch(() => [])
  const plan = backend.workspacePublishEvidenceSummary({ receipt, records })
  return plan.found ? plan.summary : null
}

async function completedPublication(
  deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt,
  revision: WorkspaceRevisionSelection, receipt: PublicationReceipt,
): Promise<Response> {
  if (!deps.reviewChecks) return replyPublication(receipt)
  const records = await readEvidenceRecords(deps.storage).catch(() => [])
  const selection = backend.workspacePublishEvidenceSelection({ records, receipt, revision })
  if (selection.delivered && selection.deliveredSummary !== null) {
    return replyPublication(receipt, selection.deliveredSummary)
  }
  const token = await deps.token().catch(() => undefined)
  if (!token) {
    const pending = selection.existing ?? await composeEvidence(deps, binding, revision, receipt)
    if (!selection.existingFound) await saveEvidenceRecord(deps.storage, records, pending).catch(() => {})
    return replyPublication(receipt, summarizeReviewEvidence(pending))
  }
  const evidence = await deliverEvidence({ deps, binding, revision, receipt, token })
  return replyPublication(receipt, evidence)
}

/** Reads the latest receipt, including the retained receipt from older deployments. */
export async function readPublication(storage: PublicationStorage): Promise<PublicationReceipt | null> {
  const history = await storage.get<Entry[]>(JOURNAL) ?? []
  const plan = backend.workspacePublishJournalReceipt({ saved: history })
  if (plan.found) return plan.receipt as PublicationReceipt
  return legacyReceipt(storage)
}