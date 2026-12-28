import type { ConversationStore } from "../state"
import type { ConversationState } from "../conversation-state"
import { type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt, WorkspaceRepositoryValidationError } from "../workspace-repository"
import { WorkspaceCheckValidationError, type WorkspaceCheckIntent } from "../workspace-check"
import { workspaceOfflineSetupReview } from "../workspace-offline-setup-report"
import { workspaceProjectSetupReview } from "../workspace-project-setup-report"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { WORKSPACE_REVIEW_RESTORE_PATH, type SlackWorkspaceReview, type WorkspaceReview, type WorkspaceReviewCheck, type WorkspaceReviewHead } from "../workspace-review"
import { formatWorkspaceReviewSummary, type WorkspaceReviewSummaryOrder } from "../workspace-review-summary"
import { turnByID } from "../turns"
import { readWorkspaceCheckBytes, WorkspacePatchExportError, type ConversationWorkspaceChecks } from "./workspace-checks"
import { parseBrowserWorkspaceCheckRequest, WORKSPACE_BROWSER_CHECK_HEADER, WORKSPACE_CHECK_REQUEST_PATH } from "../workspace-check-request"
import { evidenceCapabilityState } from "./workspace-publish-evidence"
import type { ReviewEvidenceCapability } from "../workspace-review-evidence"
import { CheckError } from "./workspace-check-source"
import { WorkspaceCheckDispatcherError, type ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import { workspacePatchHeader } from "../workspace-patch"
import { WORKSPACE_REVIEW_CHANGES_PATH } from "../workspace-review-changes"
import { readWorkspacePublicationReview, type PublicationStorage } from "./workspace-publish"
import { compareRetainedChecks, comparisonProfile, type RetainedReviewCheck } from "./workspace-review-comparison"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER, WORKSPACE_GITHUB_CI_PATH } from "../workspace-github-ci"
import { matchesReviewHead, selectedReviewBinding, workspaceReviewSelection } from "./workspace-review-selection"
import { workspaceReviewBackend as backend } from "../blood/api-workspace-review"

export { WORKSPACE_REVIEW_RESTORE_PATH }

const reviewPath = "/workspace/review"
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
  let selection: ReturnType<typeof workspaceReviewSelection>
  try {
    selection = workspaceReviewSelection(url.searchParams)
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

function sameReviewSource(head: Awaited<ReturnType<ConversationWorkspaceChecks["reviewSourceHead"]>>,
  revision: ReturnType<typeof workspaceReviewSelection>["revision"], revisionID?: string): head is WorkspaceReviewHead {
  return matchesReviewHead(head, revision) && head.revisionID === revisionID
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
    const { review, revisionID } = await readSourceReview(binding, checks, dispatcher)
    if (!matchesReviewHead(review.head, revision)) return summaryStale()
    const [order, githubCI] = await Promise.all([selectedSummaryOrder(store, turnID), readGitHubCI(request, checks, binding, review.head)])
    if (order === undefined) return summaryTurnUnavailable()

    const head = await checks.reviewSourceHead(binding)
    if (!sameReviewSource(head, revision, revisionID)) return summaryStale()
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

type PublicReviewChecks = Pick<ConversationWorkspaceChecks, "reviewSourceHead" | "turnOwner" | "list" | "warm" | "listOfflineSetupReports" | "projectSetupReports" | "githubCI">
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

async function readSourceReview(binding: WorkspaceRepositoryBinding | null, checks: PublicReviewChecks, dispatcher: PublicReviewDispatcher) {
  // Keep the Stow identity inside the projection. Neither Review nor the
  // downloadable summary exposes an owner record or a private revision ID.
  let revisionID: string | undefined
  const review = await readReview(binding, {
    async reviewHead(bound) {
      const selected = await checks.reviewSourceHead(bound)
      if (!selected) return null
      revisionID = selected.revisionID
      const { commit, tree, observedAt } = selected
      return { commit, tree, observedAt }
    },
    list: () => checks.list(),
    async compareOwner(requestID) {
      const owner = await checks.turnOwner(requestID)
      if (!owner && !revisionID) return "matches"
      if (!owner || !revisionID) return "unknown"
      return owner.revisionID === revisionID ? "matches" : "different"
    },
  }, dispatcher)
  return { review, revisionID }
}

async function recheckEmbeddedSource(checks: PublicReviewChecks, binding: WorkspaceRepositoryReceipt,
  head: WorkspaceReviewHead | null, revisionID?: string) {
  if (!revisionID || !head) return
  const current = await checks.reviewSourceHead(binding)
  if (!sameReviewSource(current, { base: binding.baseCommit, ...head }, revisionID)) throw new Error("Review source changed")
}

async function readPublicReview(state: ConversationState, checks: PublicReviewChecks, dispatcher: PublicReviewDispatcher, request: Request) {
  const binding = reviewBinding(state)
  const { review, revisionID } = await readSourceReview(binding, checks, dispatcher)
  if (binding?.status === "bound") {
    const context = { review, identity: bindingIdentity(binding), checks, dispatcher }
    const [githubCI] = await Promise.all([readGitHubCI(request, checks, binding as WorkspaceRepositoryReceipt, review.head),
      attachSetupReports(context), attachProjectSetupReports(context)])
    if (githubCI) review.githubCI = githubCI
    await recheckEmbeddedSource(checks, binding as WorkspaceRepositoryReceipt, review.head, revisionID)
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

export async function readReview(
  binding: WorkspaceRepositoryBinding | null,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead" | "list"> & {
    compareOwner?(requestID: string): Promise<WorkspaceReviewCheck["comparison"]>
  },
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
    const check = reviewCheck(intent, head, execution)
    if (check.comparison === "matches" && checks.compareOwner) check.comparison = await checks.compareOwner(intent.requestID)
    return { check, profile: comparisonProfile(execution) }
  }))
  const { baselineChecks, baselineComparisons } = compareRetainedChecks(rows, binding.baseCommit, head)
  return { ...review, head, checks: rows.map(({ check }) => check), baselineComparisons,
    coverage: { ...review.coverage, baselineChecks } }
}

/** Share Work's head and check projection while reading only retained publication receipts. */
export interface SlackWorkspaceReviewPorts {
  storage: Pick<PublicationStorage, "get">
  evidenceCapability?: (repository: string) => Promise<ReviewEvidenceCapability | undefined>
}

async function readSlackWorkspaceReview(
  store: Pick<ConversationStore, "get">,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: Pick<ConversationWorkspaceCheckDispatcher, "get">,
  ports: SlackWorkspaceReviewPorts,
): Promise<SlackWorkspaceReview> {
  const state = await store.get()
  const plan = backend.workspaceReviewSlackPlan(stateBindingInput(state))
  if (plan.kind === "invalid") throw new WorkspaceRepositoryValidationError()
  const binding = plan.kind === "binding" ? plan.binding as WorkspaceRepositoryBinding : null
  const publicationBinding = plan.publication && binding?.status === "bound" && binding.baseCommit !== null
    ? { ...binding, status: "bound" as const, baseCommit: binding.baseCommit }
    : null
  const capability = publicationBinding ? await evidenceCapabilityState(ports, publicationBinding.repository) : { known: false }
  const [review, publication] = await Promise.all([
    readReview(binding, checks, dispatcher),
    publicationBinding ? readWorkspacePublicationReview(ports.storage, publicationBinding, capability) : null,
  ])
  if (!bindingMatches(await store.get(), binding)) throw new Error(backend.workspaceReviewSlackError())
  return { review, publication }
}

export function slackWorkspaceReviewCommands(
  store: Pick<ConversationStore, "get">,
  checks: () => Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: () => Pick<ConversationWorkspaceCheckDispatcher, "get" | "status">,
  ports: SlackWorkspaceReviewPorts,
) {
  return {
    checks: () => dispatcher().status(),
    review: () => readSlackWorkspaceReview(store, checks(), dispatcher(), ports),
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

const browserCheckMessages: Record<string, string> = {
  CHECK_COLLECTOR_UNAVAILABLE: "The trusted check collector is unavailable. Ask your operator to configure the collector, or review retained checks.",
  WORKSPACE_CHECK_RUNTIME_NOT_WARM: "The workspace is cold. Restore it in Work Review, then request the check again.",
  WORKSPACE_CHECK_WORKSPACE_BUSY: "The workspace is busy with current work or recovery. Wait for it to finish, then request the check again.",
  WORKSPACE_CHECK_REVISION_STALE: "The reviewed commit or tree is no longer the observed head. Refresh Review and request a check for the current revision.",
  CHECK_REQUEST_CONFLICT: "This request key was already used for a different revision or command. Start a new check request.",
  WORKSPACE_CHECK_REQUEST_CONFLICT: "This request key was already used for a different revision or command. Start a new check request.",
  WORKSPACE_CHECK_REQUIRES_BOUND_REPOSITORY: "This workspace has no bound repository to check.",
  WORKSPACE_CHECK_BINDING_CONFLICT: "The repository binding changed. Refresh Review and request the check again.",
  WORKSPACE_CHECK_HEAD_UNAVAILABLE: "The current commit and tree could not be verified. Restore the workspace or refresh Review, then try again.",
  WORKSPACE_CHECK_SOURCE_UNAVAILABLE: "The committed snapshot could not be exported. Keep the workspace running and try again.",
  WORKSPACE_CHECK_EXPORT_REFUSED: "The committed snapshot could not be exported. Keep the workspace running and try again.",
  WORKSPACE_CHECK_EXPORT_UNAVAILABLE: "The workspace could not export the checked snapshot. Try again when it is running.",
  WORKSPACE_CHECK_SOURCE_CONFLICT: "The workspace moved while exporting the committed snapshot. Refresh Review and try again.",
  WORKSPACE_CHECK_INTENT_LIMIT: "This workspace has reached the retained check request limit.",
  WORKSPACE_CHECK_STATE_UNAVAILABLE: "Check storage is temporarily unavailable. Try again.",
  WORKSPACE_CHECK_ENCRYPTION_REQUIRED: "Check storage is not configured. Ask your operator to inspect the workspace.",
}

function browserCheckFailure(error: unknown): Response {
  const known = error instanceof WorkspaceCheckDispatcherError || error instanceof CheckError
  const code = known ? error.code : "WORKSPACE_CHECK_REQUEST_UNAVAILABLE"
  const status = known ? error.status : 503
  const errorMessage = browserCheckMessages[code] ?? "The check request could not be completed. Inspect the workspace and try again."
  return Response.json({ code, error: errorMessage }, { status, headers: noStore })
}

async function browserWorkspaceCheckRequest(request: Request, dispatcher: ConversationWorkspaceCheckDispatcher): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "POST" } })
  }
  let input: ReturnType<typeof parseBrowserWorkspaceCheckRequest>
  try {
    if (!request.body) throw new WorkspaceCheckValidationError()
    const bytes = await readWorkspaceCheckBytes(request.body, 16 * 1024, 5000)
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes))
    input = parseBrowserWorkspaceCheckRequest(value)
  } catch {
    return Response.json({
      code: "INVALID_WORKSPACE_CHECK_REQUEST",
      error: "Send only the reviewed binding, commit, tree, bounded argv and request key. Collector settings and targets are server-owned.",
    }, { status: 400, headers: noStore })
  }
  try {
    const result = await dispatcher.queueBrowserCheck(input)
    return Response.json({ workspaceCheck: result.intent, execution: result.execution, replayed: result.replayed },
      { status: result.replayed ? 200 : 201, headers: noStore })
  } catch (error) { return browserCheckFailure(error) }
}

function isBrowserCheckRoute(request: Request, pathname: string): boolean {
  return pathname === WORKSPACE_CHECK_REQUEST_PATH && request.method === "POST" && request.headers.get(WORKSPACE_BROWSER_CHECK_HEADER) === "1"
}

/** Public check and review routes. Collector authority remains on its own route. */
export async function workspaceCheckRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (isBrowserCheckRoute(request, pathname)) return browserWorkspaceCheckRequest(request, dispatcher)
  if (pathname === WORKSPACE_GITHUB_CI_PATH) return checks.githubCI.refresh(request)
  if (pathname === WORKSPACE_REVIEW_RESTORE_PATH) return methodResponse(backend.workspaceReviewMethodPlan({ allow: "POST" }))
  if (pathname === reviewPath || pathname.startsWith(`${reviewPath}/`)) return reviewRequest(request, store, checks, dispatcher)
  const response = await checks.fetch(request)
  const statusPlan = backend.workspaceReviewChecksStatus({ pathname, method: request.method, responseOk: response.ok })
  if (!statusPlan.enrich) return response
  try {
    const body = await response.json() as { workspaceCheck: unknown }
    return Response.json({ ...body, execution: await dispatcher.get(statusPlan.requestID) ?? null }, { headers: noStore })
  } catch { return errorResponse(backend.workspaceReviewChecksStatusFailure()) }
}
