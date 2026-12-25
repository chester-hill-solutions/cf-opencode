import type { ConversationStore } from "../state"
import type { ConversationState } from "../conversation-state"
import { type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt, WorkspaceRepositoryValidationError } from "../workspace-repository"
import type { WorkspaceCheckIntent } from "../workspace-check"
import { workspaceOfflineSetupReview } from "../workspace-offline-setup-report"
import { workspaceProjectSetupReview } from "../workspace-project-setup-report"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { WORKSPACE_REVIEW_RESTORE_PATH, type SlackWorkspaceReview, type WorkspaceReview, type WorkspaceReviewCheck, type WorkspaceReviewHead } from "../workspace-review"
import { formatWorkspaceReviewSummary, type WorkspaceReviewSummaryOrder } from "../workspace-review-summary"
import { turnByID } from "../turns"
import { readWorkspaceCheckBytes, WorkspacePatchExportError, type ConversationWorkspaceChecks } from "./workspace-checks"
import type { ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import { workspacePatchHeader } from "../workspace-patch"
import { WORKSPACE_REVIEW_CHANGES_PATH } from "../workspace-review-changes"
import { readWorkspacePublicationReview, type PublicationStorage } from "./workspace-publish"
import { compareRetainedChecks, comparisonProfile, type RetainedReviewCheck } from "./workspace-review-comparison"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER } from "../workspace-github-ci"
import { backend } from "../blood/backend"

export { WORKSPACE_REVIEW_RESTORE_PATH }

const noStore = { "cache-control": "no-store" }

export function isWorkspaceCheckPath(path: string): boolean {
  return backend.workspaceReviewCheckPath(path)
}

function errorResponse(plan: { status: number; error: string; cacheControl: string }): Response {
  return Response.json({ error: plan.error }, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

function methodResponse(plan: { status: number; message: string; allow: string; cacheControl: string }): Response {
  return new Response(plan.message, { status: plan.status, headers: { "cache-control": plan.cacheControl, allow: plan.allow } })
}

function stateBindingInput(state: ConversationState): { present: boolean; value: unknown } {
  const value: unknown = state.workspaceRepository
  return { present: value !== undefined, value: value === undefined ? null : value }
}

function reviewBinding(state: ConversationState): WorkspaceRepositoryBinding | null {
  const plan = backend.workspaceReviewBinding(stateBindingInput(state))
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  if (plan.kind === "none") return null
  return plan.binding as WorkspaceRepositoryBinding
}

function bindingIdentity(binding: WorkspaceRepositoryBinding): string {
  const plan = backend.workspaceReviewBinding({ present: true, value: binding })
  if (plan.kind !== "binding" || plan.identity === null) throw new WorkspaceRepositoryValidationError()
  return plan.identity
}

function bindingsEqual(left: ConversationState, right: ConversationState): boolean {
  const plan = backend.workspaceReviewBindingEqual({ left: stateBindingInput(left), right: stateBindingInput(right) })
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  return plan.same
}

function bindingMatches(state: ConversationState, binding: WorkspaceRepositoryBinding | null): boolean {
  const plan = backend.workspaceReviewBindingMatches({ state: stateBindingInput(state), binding: binding === null ? null : binding })
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  return plan.same
}

function rawMatches(state: ConversationState, binding: WorkspaceRepositoryBinding): boolean {
  return backend.workspaceReviewRawMatches({ state: stateBindingInput(state), binding })
}

function parseRevisionParams(params: URLSearchParams) {
  const result = backend.workspaceReviewRevisionSelection({
    size: params.size,
    bindingID: params.get("bindingID"),
    base: params.get("base"),
    commit: params.get("commit"),
    tree: params.get("tree"),
  })
  const revision = result.revision
  if (!result.ok || revision === null) throw new Error(result.error)
  return { bindingID: result.bindingID, revision }
}

function selectedReviewBinding(value: ConversationState["workspaceRepository"],
  selection: { bindingID: string; revision: { base: string } }): WorkspaceRepositoryReceipt | null {
  const plan = backend.workspaceReviewSelectedBinding({
    present: value !== undefined,
    value: value === undefined ? null : value,
    bindingID: selection.bindingID,
    base: selection.revision.base,
  })
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  if (plan.kind !== "binding") return null
  return plan.binding as WorkspaceRepositoryReceipt
}

function matchesReviewHead(head: WorkspaceReviewHead | null, revision: { commit: string; tree: string }): head is WorkspaceReviewHead {
  return backend.workspaceReviewMatchesHead({ head: head ?? null, commit: revision.commit, tree: revision.tree })
}

function reviewRepository(binding: WorkspaceRepositoryBinding): NonNullable<WorkspaceReview["repository"]> {
  const projection = backend.workspaceReviewRepository(binding)
  if (projection === null) throw new WorkspaceRepositoryValidationError()
  return projection
}

function reviewCheck(intent: WorkspaceCheckIntent, head: WorkspaceReviewHead | null, execution?: WorkspaceCheckExecution): WorkspaceReviewCheck {
  const plan = backend.workspaceReviewCheck({ intent, head: head ?? null, execution: execution ?? null })
  if (!plan.ok || plan.check === null) throw new Error(plan.error)
  return plan.check
}

function revisionResponsePlan(changes: boolean, revision: { commit: string }) {
  return backend.workspaceReviewRevisionResponse({ changes, commit: revision.commit })
}

async function revisionResponse(checks: ConversationWorkspaceChecks, binding: WorkspaceRepositoryReceipt,
  revision: { base: string; commit: string; tree: string }, changes: boolean): Promise<Response> {
  const plan = revisionResponsePlan(changes, revision)
  if (changes) return Response.json(await checks.reviewChanges(binding, revision), { headers: { "cache-control": plan.cacheControl } })
  const diff = await checks.reviewPatch(binding, revision)
  const header = workspacePatchHeader(binding.repository, revision, diff.byteLength)
  return new Response(new Blob([header, new Uint8Array(diff)]), { headers: {
    "cache-control": plan.cacheControl, "content-type": plan.contentType, "x-content-type-options": plan.nosniff,
    "content-disposition": plan.contentDisposition,
  } })
}

async function reviewRevisionRequest(url: URL, store: ConversationStore, checks: ConversationWorkspaceChecks): Promise<Response> {
  const changes = url.pathname === WORKSPACE_REVIEW_CHANGES_PATH
  let selection: ReturnType<typeof parseRevisionParams>
  try {
    selection = parseRevisionParams(url.searchParams)
  } catch { return errorResponse(backend.workspaceReviewRevisionError({ changes, reason: "selection" })) }

  try {
    const binding = selectedReviewBinding((await store.get()).workspaceRepository, selection)
    if (!binding) return errorResponse(backend.workspaceReviewRevisionError({ changes, reason: "stale" }))
    const response = await revisionResponse(checks, binding, selection.revision, changes)
    if (!rawMatches(await store.get(), binding)) return errorResponse(backend.workspaceReviewRevisionError({ changes, reason: "stale" }))
    return response
  } catch (error) {
    if (error instanceof WorkspacePatchExportError) {
      return errorResponse(backend.workspaceReviewPatchExportError({ changes, status: error.status }))
    }
    return errorResponse(backend.workspaceReviewRevisionError({ changes, reason: "unavailable" }))
  }
}

function summarySelection(params: URLSearchParams) {
  const turnIDs = params.getAll("turnID")
  const revisionParams = new URLSearchParams(params)
  revisionParams.delete("turnID")
  const result = backend.workspaceReviewSummarySelection({
    turnIDs,
    revisionSize: revisionParams.size,
    bindingID: revisionParams.get("bindingID"),
    base: revisionParams.get("base"),
    commit: revisionParams.get("commit"),
    tree: revisionParams.get("tree"),
  })
  const revision = result.revision
  if (!result.ok || revision === null) throw new Error(result.error)
  return { bindingID: result.bindingID, revision, turnID: result.turnID ?? undefined }
}

async function selectedSummaryOrder(store: ConversationStore, turnID?: string): Promise<WorkspaceReviewSummaryOrder | null | undefined> {
  const requested = turnID !== undefined
  const turn = requested ? await store.getTurn(turnID) : undefined
  const order = turn ? await store.turnWorkOrder(turn) : undefined
  const plan = backend.workspaceReviewSummaryOrder({
    requested, turn: turn ?? null, order: order ?? null,
  })
  if (plan.kind === "none") return null
  if (plan.kind === "unavailable") return undefined
  return plan.order as WorkspaceReviewSummaryOrder
}

function summaryStale(): Response {
  return errorResponse(backend.workspaceReviewSummaryError({ reason: "stale" }))
}

function summaryTurnUnavailable(): Response {
  return errorResponse(backend.workspaceReviewSummaryError({ reason: "turn_unavailable" }))
}

function summaryResponsePlan(commit: string) {
  const plan = backend.workspaceReviewSummaryResponse({ commit })
  if (!plan.ok) throw new Error(plan.error)
  return plan
}

async function reviewSummaryRequest(request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher) {
  let selection: ReturnType<typeof summarySelection>
  try { selection = summarySelection(new URL(request.url).searchParams) }
  catch { return errorResponse(backend.workspaceReviewSummaryError({ reason: "selection" })) }

  try {
    const { revision, turnID } = selection
    const binding = selectedReviewBinding((await store.get()).workspaceRepository, selection)
    if (!binding) return summaryStale()
    const review = await readReview(binding, checks, dispatcher)
    if (!matchesReviewHead(review.head, revision)) return summaryStale()
    const [order, githubCI] = await Promise.all([selectedSummaryOrder(store, turnID), readGitHubCI(request, checks, binding, review.head)])
    if (order === undefined) return summaryTurnUnavailable()

    const head = await checks.reviewHead(binding)
    if (!matchesReviewHead(head, revision)) return summaryStale()
    const current = await store.get()
    if (!rawMatches(current, binding)) return summaryStale()
    if (order && !turnByID(current, order.turnID)) return summaryTurnUnavailable()
    const body = formatWorkspaceReviewSummary({ binding, revision, observedAt: head.observedAt, order, checks: review.checks, githubCI })
    const plan = summaryResponsePlan(revision.commit)
    return new Response(body, { headers: {
      "cache-control": plan.cacheControl, "content-type": plan.contentType, "x-content-type-options": plan.nosniff,
      "content-disposition": plan.contentDisposition,
    } })
  } catch { return errorResponse(backend.workspaceReviewSummaryError({ reason: "unavailable" })) }
}

async function reviewRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const url = new URL(request.url)
  const plan = backend.workspaceReviewRequestPlan({ pathname: url.pathname, method: request.method })
  if (plan.action === "error") return errorResponse({ status: plan.status, error: plan.message, cacheControl: plan.cacheControl })
  if (plan.action === "method_not_allowed") return methodResponse(plan)
  if (plan.action === "summary") return reviewSummaryRequest(request, store, checks, dispatcher)
  if (plan.action === "revision") return reviewRevisionRequest(url, store, checks)
  try {
    const state = await store.get()
    const review = await readPublicReview(state, checks, dispatcher, request)
    if (!bindingsEqual(await store.get(), state)) {
      return errorResponse(backend.workspaceReviewPublicError({ reason: "binding_changed" }))
    }
    return Response.json(review, { headers: noStore })
  }
  catch { return errorResponse(backend.workspaceReviewPublicError({ reason: "unavailable" })) }
}

function hasReviewCheckpoint(state: ConversationState): boolean {
  return backend.workspaceReviewHasCheckpoint({
    checkpointManifest: state.checkpointManifest ?? null,
    checkpointKey: state.checkpointKey ?? null,
  })
}

type PublicReviewChecks = Pick<ConversationWorkspaceChecks, "reviewHead" | "list" | "warm" | "listOfflineSetupReports" | "projectSetupReports" | "githubCI">
type PublicReviewDispatcher = Pick<ConversationWorkspaceCheckDispatcher, "get" | "offlineSetupPin" | "projectSetupApprovalSHA256">
type SetupReviewContext = { review: WorkspaceReview; identity: string; checks: PublicReviewChecks; dispatcher: PublicReviewDispatcher }

function orderedSetupReports<T extends { report: { receipt: { binding: WorkspaceRepositoryReceipt } }; ack: { reportedAt: number } }>(records: T[], identity: string) {
  const plan = backend.workspaceReviewSetupReports({ records, identity })
  const ordered: T[] = []
  for (const index of plan.indices) {
    const record = records[index]
    if (record === undefined) throw new Error("Invalid setup report selection.")
    ordered.push(record)
  }
  return ordered
}

async function attachSetupReports({ review, identity, checks, dispatcher }: SetupReviewContext) {
  try {
    const records = orderedSetupReports(await checks.listOfflineSetupReports(), identity)
    if (records.length) {
      const pin = dispatcher.offlineSetupPin()
      review.offlineSetup = records.map(record => workspaceOfflineSetupReview(record, review.head, pin))
    }
  } catch { review.offlineSetupUnavailable = true }
}

async function attachProjectSetupReports({ review, identity, checks, dispatcher }: SetupReviewContext) {
  try {
    const records = orderedSetupReports(await checks.projectSetupReports.list(), identity)
    const pin = dispatcher.projectSetupApprovalSHA256()
    if (records.length) review.projectSetup = records.map(record => workspaceProjectSetupReview(record.report, record.ack.reportedAt, review.head, pin))
  } catch { review.projectSetupUnavailable = true }
}

function readGitHubCI(request: Request, checks: PublicReviewChecks, binding: WorkspaceRepositoryReceipt, head: WorkspaceReviewHead | null) {
  if (backend.workspaceReviewGithubCiAuthority({ header: request.headers.get(WORKSPACE_GITHUB_CI_AUTHORITY_HEADER) })) {
    return checks.githubCI.read(binding, head)
  }
  return undefined
}

function publicRestoreAvailability(review: WorkspaceReview, state: ConversationState, checks: PublicReviewChecks) {
  if (review.head || review.repository?.status !== "bound" || checks.warm) return undefined
  const availability = backend.workspaceReviewRestoreAvailability({
    head: review.head ?? null,
    repositoryStatus: review.repository?.status ?? null,
    warm: checks.warm,
    checkpoint: hasReviewCheckpoint(state),
  })
  return availability.set ? availability.value as "available" | "no_checkpoint" : undefined
}

async function readPublicReview(state: ConversationState, checks: PublicReviewChecks, dispatcher: PublicReviewDispatcher, request: Request) {
  const binding = reviewBinding(state)
  const review = await readReview(binding, checks, dispatcher)
  if (binding?.status === "bound") {
    const context = { review, identity: bindingIdentity(binding), checks, dispatcher }
    const [githubCI] = await Promise.all([readGitHubCI(request, checks, binding as WorkspaceRepositoryReceipt, review.head),
      attachSetupReports(context), attachProjectSetupReports(context)])
    if (githubCI) review.githubCI = githubCI
  }
  const restore = publicRestoreAvailability(review, state, checks)
  if (restore !== undefined) review.restore = restore
  return review
}

type ReviewRestorePorts = {
  store: Pick<ConversationStore, "get">
  checks: PublicReviewChecks
  dispatcher: PublicReviewDispatcher
  admission<T>(restore: () => Promise<T>): Promise<T>
  busy(): Promise<boolean>
  prepare(): Promise<void>
}

function restoreResponse(reason: string): Response {
  const plan = backend.workspaceReviewRestorePlan({ reason })
  if (plan.kind === "method") {
    return new Response(plan.error, { status: plan.status, headers: { "cache-control": plan.cacheControl, allow: plan.allow } })
  }
  return Response.json({ code: plan.code, error: plan.error }, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

async function restoreBindingID(request: Request): Promise<string | undefined> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, 1024)
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    const plan = backend.workspaceReviewRestoreBindingId({ value: value === undefined ? null : value })
    if (plan.ok) return plan.bindingID
  } catch { /* Invalid or oversized request. */ }
  return undefined
}

function bindingChanged(): Response {
  return restoreResponse("binding_changed")
}

function restoreBlocked(state: ConversationState): boolean {
  return backend.workspaceReviewRestoreBlocked({
    pending: state.pending ?? null,
    checkpointPending: state.checkpointPending ?? null,
    lifecycleJobsSealed: state.lifecycleJobsSealed ?? null,
  })
}

async function restoreReview(bindingID: string, ports: ReviewRestorePorts, request: Request): Promise<Response> {
  const state = await ports.store.get()
  const binding = reviewBinding(state)
  const bindingGate = backend.workspaceReviewRestoreBindingGate({ state: stateBindingInput(state), bindingID })
  if (bindingGate.action === "invalid") throw new WorkspaceRepositoryValidationError()
  if (bindingGate.action !== "continue" || binding === null) return bindingChanged()
  const blocked = restoreBlocked(state)
  const busy = blocked ? false : await ports.busy()
  const gate = backend.workspaceReviewRestoreGate({ blocked, busy })
  if (gate.action === "busy") return restoreResponse("busy")
  if (!ports.checks.warm) {
    const checkpoint = backend.workspaceReviewRestoreCheckpoint({ warm: false, hasCheckpoint: hasReviewCheckpoint(state) })
    if (checkpoint.action === "no_checkpoint") return restoreResponse("no_checkpoint")
    await ports.prepare()
  }
  const review = await readPublicReview(state, ports.checks, ports.dispatcher, request)
  if (!bindingMatches(await ports.store.get(), binding)) return bindingChanged()
  if (!review.head) return restoreResponse("head_unavailable")
  return Response.json(review, { headers: noStore })
}

/** Explicit restore shares the admission lock and runtime readiness path with other workspace work. */
export async function restoreWorkspaceReview(request: Request, ports: ReviewRestorePorts): Promise<Response> {
  if (request.method !== "POST") return restoreResponse("method")
  const bindingID = await restoreBindingID(request)
  if (!bindingID) return restoreResponse("invalid")
  try { return await ports.admission(() => restoreReview(bindingID, ports, request)) }
  catch { return restoreResponse("restore_failed") }
}

function filterIntents<T extends { binding: WorkspaceRepositoryReceipt }>(intents: T[], identity: string): T[] {
  const plan = backend.workspaceReviewFilterIntents({ intents, identity })
  const selected: T[] = []
  for (const index of plan.indices) {
    const intent = intents[index]
    if (intent === undefined) throw new Error("Invalid review intent selection.")
    selected.push(intent)
  }
  return selected
}

async function readReview(
  binding: WorkspaceRepositoryBinding | null,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: Pick<ConversationWorkspaceCheckDispatcher, "get">,
): Promise<WorkspaceReview> {
  const review: WorkspaceReview = {
    repository: binding ? reviewRepository(binding) : null,
    head: null,
    checks: [],
    coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" },
  }
  if (binding?.status !== "bound" || binding.baseCommit === null) return review

  const identity = bindingIdentity(binding)
  const [head, intents] = await Promise.all([
    checks.reviewHead({ ...binding, status: "bound", baseCommit: binding.baseCommit }),
    checks.list(),
  ])
  const matching = filterIntents(intents, identity)
  const rows = await Promise.all(matching.map(async (intent): Promise<RetainedReviewCheck> => {
    const execution = await dispatcher.get(intent.requestID)
    return { check: reviewCheck(intent, head, execution), profile: comparisonProfile(execution) }
  }))
  const { baselineChecks, baselineComparisons } = compareRetainedChecks(rows, binding.baseCommit, head)
  return { ...review, head, checks: rows.map(({ check }) => check), baselineComparisons,
    coverage: { ...review.coverage, baselineChecks } }
}

/** Share Work's head and check projection while reading only retained publication receipts. */
async function readSlackWorkspaceReview(
  store: Pick<ConversationStore, "get">,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: Pick<ConversationWorkspaceCheckDispatcher, "get">,
  storage: Pick<PublicationStorage, "get">,
): Promise<SlackWorkspaceReview> {
  const state = await store.get()
  const plan = backend.workspaceReviewSlackPlan(stateBindingInput(state))
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  const binding = plan.kind === "binding" ? plan.binding as WorkspaceRepositoryBinding : null
  const publicationBinding = plan.publication && binding?.status === "bound" && binding.baseCommit !== null
    ? { ...binding, status: "bound" as const, baseCommit: binding.baseCommit }
    : null
  const [review, publication] = await Promise.all([
    readReview(binding, checks, dispatcher),
    publicationBinding ? readWorkspacePublicationReview(storage, publicationBinding) : null,
  ])
  if (!bindingMatches(await store.get(), binding)) throw new Error(backend.workspaceReviewSlackError())
  return { review, publication }
}

export function slackWorkspaceReviewCommands(
  store: Pick<ConversationStore, "get">,
  checks: () => Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: () => Pick<ConversationWorkspaceCheckDispatcher, "get" | "status">,
  storage: Pick<PublicationStorage, "get">,
) {
  return {
    checks: () => dispatcher().status(),
    review: () => readSlackWorkspaceReview(store, checks(), dispatcher(), storage),
  }
}

/** Server-retained checks for evidence composition, fenced to the publication binding. */
export function workspaceReviewChecks(
  store: Pick<ConversationStore, "get">,
  checks: () => Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: () => Pick<ConversationWorkspaceCheckDispatcher, "get">,
) {
  return async (binding: WorkspaceRepositoryReceipt): Promise<WorkspaceReviewCheck[]> => {
    const plan = backend.workspaceReviewChecksTarget({ state: stateBindingInput(await store.get()), binding })
    if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
    if (plan.kind !== "read") return []
    const current = plan.binding as WorkspaceRepositoryBinding
    return (await readReview(current, checks(), dispatcher())).checks
  }
}

/** Public check and review routes. Collector authority remains on its own route. */
export async function workspaceCheckRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const { pathname } = new URL(request.url)
  const route = backend.workspaceReviewCheckRoute({ pathname })
  if (route.kind === "github_ci") return checks.githubCI.refresh(request)
  if (route.kind === "restore") return methodResponse(backend.workspaceReviewMethodPlan({ allow: "POST" }))
  if (route.kind === "review") return reviewRequest(request, store, checks, dispatcher)
  const response = await checks.fetch(request)
  const statusPlan = backend.workspaceReviewChecksStatus({ pathname, method: request.method, responseOk: response.ok })
  if (!statusPlan.enrich) return response
  try {
    const body = await response.json() as { workspaceCheck: unknown }
    return Response.json({ ...body, execution: await dispatcher.get(statusPlan.requestID) ?? null }, { headers: noStore })
  } catch { return errorResponse(backend.workspaceReviewChecksStatusFailure()) }
}
