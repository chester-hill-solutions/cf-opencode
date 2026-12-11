import type { ConversationStore } from "../state"
import type { ConversationState } from "../conversation-state"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { sameWorkspaceCheckRequest, type WorkspaceCheckIntent } from "../workspace-check"
import { isWorkspaceOfflineSetup } from "../workspace-offline-setup"
import { workspaceOfflineSetupReview } from "../workspace-offline-setup-report"
import { isWorkspaceProjectSetupArgv, workspaceProjectSetupReview } from "../workspace-project-setup-report"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { WORKSPACE_REVIEW_RESTORE_PATH, WORKSPACE_REVIEW_SUMMARY_PATH, type SlackWorkspaceReview, type WorkspaceReview, type WorkspaceReviewCheck, type WorkspaceReviewHead } from "../workspace-review"
import { formatWorkspaceReviewSummary, workspaceReviewSummaryFilename, type WorkspaceReviewSummaryOrder } from "../workspace-review-summary"
import { turnByID } from "../turns"
import { readWorkspaceCheckBytes, WorkspacePatchExportError, type ConversationWorkspaceChecks } from "./workspace-checks"
import type { ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import { parseWorkspacePatchRevision, workspacePatchFilename, workspacePatchHeader, type WorkspacePatchRevision } from "../workspace-patch"
import { WORKSPACE_REVIEW_CHANGES_PATH } from "../workspace-review-changes"
import { readWorkspacePublicationReview, type PublicationStorage } from "./workspace-publish"
import { compareRetainedChecks, comparisonProfile, type RetainedReviewCheck } from "./workspace-review-comparison"

export { WORKSPACE_REVIEW_RESTORE_PATH }

const reviewPath = "/workspace/review"
const patchPath = `${reviewPath}/patch`
const noStore = { "cache-control": "no-store" }

function isReviewPath(path: string): boolean {
  return path === reviewPath || path.startsWith(`${reviewPath}/`)
}

export function isWorkspaceCheckPath(path: string): boolean {
  return isReviewPath(path) || /^\/workspace\/checks(?:\/|$)/.test(path)
}

function comparison(intent: WorkspaceCheckIntent, head: WorkspaceReviewHead | null): WorkspaceReviewCheck["comparison"] {
  if (!head) return "unknown"
  if (intent.commitOID !== head.commit) return "different"
  if (!intent.source) return "unknown"
  return intent.source.treeOID === head.tree ? "matches" : "different"
}

function resultFor(intent: WorkspaceCheckIntent, execution: WorkspaceCheckExecution): WorkspaceReviewCheck["result"] {
  const receipt = execution.receipt
  if (!receipt) return null
  if (!intent.source || !sameWorkspaceCheckRequest(receipt.request, intent) ||
    JSON.stringify(receipt.binding) !== JSON.stringify(intent.binding) ||
    receipt.treeOID !== intent.source.treeOID || receipt.sourceSHA256 !== intent.source.sourceSHA256) {
    throw new Error("Workspace check receipt does not match its intent")
  }
  const { outcome, exitCode, finishedAt, provenance } = receipt
  const cleanup = receipt.cleanupConfirmed ? "confirmed" : execution.cleanupReconciledAt === null ? "unconfirmed" : "reconciled"
  return { outcome, exitCode, finishedAt, provenance, cleanup }
}

function reviewCheck(intent: WorkspaceCheckIntent, head: WorkspaceReviewHead | null, execution?: WorkspaceCheckExecution): WorkspaceReviewCheck {
  if (execution && (execution.requestID !== intent.requestID || intent.status !== "exported")) {
    throw new Error("Workspace check execution has no matching exported intent")
  }
  return {
    requestID: intent.requestID, argv: intent.argv, commit: intent.commitOID, tree: intent.source?.treeOID ?? null,
    status: execution?.status ?? intent.status, comparison: comparison(intent, head),
    result: execution ? resultFor(intent, execution) : null,
  }
}

function reviewRepository(binding: ReturnType<typeof parseWorkspaceRepositoryBinding>): NonNullable<WorkspaceReview["repository"]> {
  const { bindingID, repository, baseBranch, baseCommit, workingBranch, status } = binding
  return { bindingID, repository, baseBranch, baseCommit, workingBranch, status }
}

function patchError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: noStore })
}

function patchSelection(params: URLSearchParams) {
  const bindingID = params.get("bindingID")
  if (params.size !== 4 || !bindingID) throw new Error("Missing review binding")
  return { bindingID, revision: parseWorkspacePatchRevision(params.get("base"), params.get("commit"), params.get("tree")) }
}

const patchMessages = {
  selection: "A patch requires the reviewed repository binding, base, commit and tree.",
  stale: "The workspace no longer matches this review. Refresh the review before downloading a patch.",
  limit: "The patch exceeds the 4 MiB export limit.",
  unavailable: "A verified patch could not be exported. Refresh the review when the checkout is available.",
}
const changedFileMessages = {
  selection: "Changed files require the reviewed repository binding, base, commit and tree.",
  stale: "The workspace no longer matches this review. Refresh the review to inspect changed files.",
  limit: "The changed file listing exceeds the inspection limit.",
  unavailable: "Changed files are unavailable. Try again when the reviewed checkout is running.",
}

async function revisionResponse(checks: ConversationWorkspaceChecks, binding: WorkspaceRepositoryReceipt,
  revision: ReturnType<typeof parseWorkspacePatchRevision>, changes: boolean): Promise<Response> {
  if (changes) return Response.json(await checks.reviewChanges(binding, revision), { headers: noStore })
  const diff = await checks.reviewPatch(binding, revision)
  const header = workspacePatchHeader(binding.repository, revision)
  return new Response(new Blob([header, new Uint8Array(diff)]), { headers: {
    ...noStore, "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename="${workspacePatchFilename(revision.commit)}"`,
  } })
}

function selectedReviewBinding(value: ConversationState["workspaceRepository"], { bindingID, revision }: ReturnType<typeof patchSelection>) {
  if (value?.status !== "bound" || value.bindingID !== bindingID || value.baseCommit !== revision.base) return null
  return parseWorkspaceRepositoryReceipt(value)
}

async function reviewRevisionRequest(url: URL, store: ConversationStore, checks: ConversationWorkspaceChecks): Promise<Response> {
  const changes = url.pathname === WORKSPACE_REVIEW_CHANGES_PATH
  const copy = changes ? changedFileMessages : patchMessages
  let selection: ReturnType<typeof patchSelection>
  try {
    selection = patchSelection(url.searchParams)
  } catch { return patchError(400, copy.selection) }

  try {
    const binding = selectedReviewBinding((await store.get()).workspaceRepository, selection)
    if (!binding) return patchError(409, copy.stale)
    const response = await revisionResponse(checks, binding, selection.revision, changes)
    if (JSON.stringify((await store.get()).workspaceRepository) !== JSON.stringify(binding)) return patchError(409, copy.stale)
    return response
  } catch (error) {
    if (error instanceof WorkspacePatchExportError) {
      return error.status === 409 ? patchError(409, copy.stale) : patchError(413, copy.limit)
    }
    return patchError(503, copy.unavailable)
  }
}

function summarySelection(params: URLSearchParams) {
  const turnIDs = params.getAll("turnID")
  const turnID = turnIDs[0]
  if (turnIDs.length > 1 || (turnID !== undefined && !/^[!-~]{1,128}$/.test(turnID))) throw new Error("Invalid Work turn")
  const revisionParams = new URLSearchParams(params)
  revisionParams.delete("turnID")
  return { ...patchSelection(revisionParams), turnID }
}

function matchesSummaryHead(head: WorkspaceReviewHead | null, revision: WorkspacePatchRevision): head is WorkspaceReviewHead {
  return !!head && head.commit === revision.commit && head.tree === revision.tree
}

async function selectedSummaryOrder(store: ConversationStore, turnID?: string): Promise<WorkspaceReviewSummaryOrder | null | undefined> {
  if (turnID === undefined) return null
  const turn = await store.getTurn(turnID)
  if (!turn) return undefined
  const order = await store.turnWorkOrder(turn)
  if (turn.hasWorkOrder && !order) return undefined
  const criteria = order ? { goal: order.goal, acceptanceCriteria: order.acceptanceCriteria } : undefined
  return { turnID: turn.id, acceptedAt: turn.acceptedAt, order: criteria }
}

function summaryStale(): Response { return patchError(409, "Review changed. Refresh Review and download again.") }
function summaryTurnUnavailable(): Response {
  return patchError(404, "The selected Work turn is no longer available. Clear the selection or choose another turn.")
}

async function reviewSummaryRequest(url: URL, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher) {
  let selection: ReturnType<typeof summarySelection>
  try { selection = summarySelection(url.searchParams) }
  catch { return patchError(400, "A review summary requires the reviewed binding, base, commit and tree.") }

  try {
    const { revision, turnID } = selection
    const binding = selectedReviewBinding((await store.get()).workspaceRepository, selection)
    if (!binding) return summaryStale()
    const review = await readReview(binding, checks, dispatcher)
    if (!matchesSummaryHead(review.head, revision)) return summaryStale()
    const order = await selectedSummaryOrder(store, turnID)
    if (order === undefined) return summaryTurnUnavailable()

    const head = await checks.reviewHead(binding)
    if (!matchesSummaryHead(head, revision)) return summaryStale()
    const current = await store.get()
    if (JSON.stringify(current.workspaceRepository) !== JSON.stringify(binding)) return summaryStale()
    if (order && !turnByID(current, order.turnID)) return summaryTurnUnavailable()
    const body = formatWorkspaceReviewSummary({ binding, revision, observedAt: head.observedAt, order, checks: review.checks })
    return new Response(body, { headers: {
      "cache-control": "private, no-store", "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="${workspaceReviewSummaryFilename(revision.commit)}"`,
    } })
  } catch { return patchError(503, "The verified review summary is unavailable. Refresh Review and try again.") }
}

async function reviewRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const url = new URL(request.url)
  const revisionRead = url.pathname === patchPath || url.pathname === WORKSPACE_REVIEW_CHANGES_PATH
  const summaryRead = url.pathname === WORKSPACE_REVIEW_SUMMARY_PATH
  if (url.pathname !== reviewPath && !revisionRead && !summaryRead) return patchError(404, "Workspace review route not found.")
  if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "GET" } })
  if (summaryRead) return reviewSummaryRequest(url, store, checks, dispatcher)
  if (revisionRead) return reviewRevisionRequest(url, store, checks)
  try {
    const state = await store.get()
    const review = await readPublicReview(state, checks, dispatcher)
    if (await reviewSetupBindingChanged(review, store, state)) {
      return patchError(409, "The workspace binding changed. Refresh Review to check offline setup evidence.")
    }
    return Response.json(review, { headers: noStore })
  }
  catch { return patchError(503, "Workspace review is unavailable.") }
}

async function reviewSetupBindingChanged(review: WorkspaceReview, store: ConversationStore, state: ConversationState): Promise<boolean> {
  if (!review.offlineSetup?.length && !review.projectSetup?.length) return false
  return JSON.stringify((await store.get()).workspaceRepository) !== JSON.stringify(state.workspaceRepository)
}

function reviewBinding(state: ConversationState) {
  const value = state.workspaceRepository
  return value === undefined ? null : parseWorkspaceRepositoryBinding(value)
}

function hasReviewCheckpoint(state: ConversationState): boolean {
  return Boolean(state.checkpointManifest?.workspace || state.checkpointKey)
}

type PublicReviewChecks = Pick<ConversationWorkspaceChecks, "reviewHead" | "list" | "warm" | "listOfflineSetupReports" | "projectSetupReports">
type PublicReviewDispatcher = Pick<ConversationWorkspaceCheckDispatcher, "get" | "offlineSetupPin" | "projectSetupApprovalSHA256">
type SetupReviewContext = { review: WorkspaceReview; identity: string; checks: PublicReviewChecks; dispatcher: PublicReviewDispatcher }

function orderedSetupReports<T extends { report: { receipt: { binding: WorkspaceRepositoryReceipt } }; ack: { reportedAt: number } }>(records: T[], identity: string) {
  return records.filter(record => JSON.stringify(record.report.receipt.binding) === identity)
    .sort((left, right) => right.ack.reportedAt - left.ack.reportedAt)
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

async function readPublicReview(state: ConversationState, checks: PublicReviewChecks, dispatcher: PublicReviewDispatcher) {
  const binding = reviewBinding(state)
  const review = await readReview(binding, checks, dispatcher)
  if (binding?.status === "bound") {
    const context = { review, identity: JSON.stringify(binding), checks, dispatcher }
    await Promise.all([attachSetupReports(context), attachProjectSetupReports(context)])
  }
  if (!review.head && review.repository?.status === "bound" && !checks.warm) {
    review.restore = hasReviewCheckpoint(state) ? "available" : "no_checkpoint"
  }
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

function restoreRefusal(status: number, code: string, error: string): Response {
  return Response.json({ code, error }, { status, headers: noStore })
}

async function restoreBindingID(request: Request): Promise<string | undefined> {
  try {
    const bytes = await readWorkspaceCheckBytes(request.body, 1024)
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (value && typeof value === "object" && Object.keys(value).length === 1 && "bindingID" in value &&
      typeof value.bindingID === "string" && value.bindingID) return value.bindingID
  } catch { /* Invalid or oversized request. */ }
  return undefined
}

function bindingChanged(): Response {
  return restoreRefusal(409, "WORKSPACE_REVIEW_BINDING_CHANGED", "The repository binding changed. Refresh Review before restoring.")
}

function restoreBlocked(state: ConversationState): boolean {
  return Boolean(Object.keys(state.pending).length || state.checkpointPending || state.lifecycleJobsSealed)
}

async function restoreReview(bindingID: string, ports: ReviewRestorePorts): Promise<Response> {
  const state = await ports.store.get()
  const binding = reviewBinding(state)
  if (binding?.status !== "bound" || binding.bindingID !== bindingID) return bindingChanged()
  if (restoreBlocked(state) || await ports.busy()) {
    return restoreRefusal(409, "WORKSPACE_REVIEW_BUSY", "Wait for current work or recovery to finish before restoring.")
  }
  if (!ports.checks.warm) {
    if (!hasReviewCheckpoint(state)) {
      return restoreRefusal(409, "WORKSPACE_REVIEW_NO_CHECKPOINT", "There is no saved checkpoint for this workspace.")
    }
    await ports.prepare()
  }
  const review = await readPublicReview(state, ports.checks, ports.dispatcher)
  if (JSON.stringify(reviewBinding(await ports.store.get())) !== JSON.stringify(binding)) return bindingChanged()
  if (!review.head) {
    return restoreRefusal(503, "WORKSPACE_REVIEW_HEAD_UNAVAILABLE", "The current commit and tree could not be verified. Refresh Review to check again.")
  }
  return Response.json(review, { headers: noStore })
}

/** Explicit restore shares the admission lock and runtime readiness path with other workspace work. */
export async function restoreWorkspaceReview(request: Request, ports: ReviewRestorePorts): Promise<Response> {
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "POST" } })
  const bindingID = await restoreBindingID(request)
  if (!bindingID) return restoreRefusal(400, "INVALID_REVIEW_RESTORE", "Select a repository binding before restoring.")
  try { return await ports.admission(() => restoreReview(bindingID, ports)) }
  catch { return restoreRefusal(503, "WORKSPACE_REVIEW_RESTORE_FAILED", "The workspace could not be restored. Check its recovery status and try again.") }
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

  const identity = JSON.stringify(binding)
  const [head, intents] = await Promise.all([
    checks.reviewHead({ ...binding, status: "bound", baseCommit: binding.baseCommit }),
    checks.list(),
  ])
  const matching = intents.filter((intent) => !isWorkspaceOfflineSetup(intent.argv) && !isWorkspaceProjectSetupArgv(intent.argv) && JSON.stringify(intent.binding) === identity)
    .sort((a, b) => b.createdAt - a.createdAt)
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
  const binding = reviewBinding(await store.get())
  const [review, publication] = await Promise.all([
    readReview(binding, checks, dispatcher),
    binding?.status === "bound" && binding.baseCommit !== null
      ? readWorkspacePublicationReview(storage, { ...binding, status: "bound", baseCommit: binding.baseCommit })
      : null,
  ])
  if (JSON.stringify(reviewBinding(await store.get())) !== JSON.stringify(binding)) throw new Error("The review binding changed while reading")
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
    const current = reviewBinding(await store.get())
    if (!current || current.status !== "bound" || current.baseCommit === null) return []
    const expected: WorkspaceRepositoryReceipt = { ...current, status: "bound", baseCommit: current.baseCommit }
    if (JSON.stringify(expected) !== JSON.stringify(binding)) return []
    return (await readReview(current, checks(), dispatcher())).checks
  }
}

/** Public check and review routes. Collector authority remains on its own route. */
export async function workspaceCheckRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (pathname === WORKSPACE_REVIEW_RESTORE_PATH) {
    return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "POST" } })
  }
  if (isReviewPath(pathname)) return reviewRequest(request, store, checks, dispatcher)
  const response = await checks.fetch(request)
  const match = /^\/workspace\/checks\/([a-f0-9-]+)$/.exec(pathname)
  if (request.method !== "GET" || !match?.[1] || !response.ok) return response
  try {
    const body = await response.json() as { workspaceCheck: unknown }
    return Response.json({ ...body, execution: await dispatcher.get(match[1]) ?? null }, { headers: noStore })
  } catch { return Response.json({ error: "Workspace check status is unavailable." }, { status: 503, headers: noStore }) }
}
