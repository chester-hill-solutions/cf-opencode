import type { ConversationStore } from "../state"
import type { ConversationState } from "../conversation-state"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { sameWorkspaceCheckRequest, WorkspaceCheckValidationError, type WorkspaceCheckIntent } from "../workspace-check"
import { parseBrowserWorkspaceCheckRequest, WORKSPACE_BROWSER_CHECK_HEADER, WORKSPACE_CHECK_REQUEST_PATH } from "../workspace-check-request"
import { isWorkspaceOfflineSetup } from "../workspace-offline-setup"
import { workspaceOfflineSetupReview } from "../workspace-offline-setup-report"
import { isWorkspaceProjectSetupArgv, workspaceProjectSetupReview } from "../workspace-project-setup-report"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { WORKSPACE_REVIEW_RESTORE_PATH, WORKSPACE_REVIEW_SUMMARY_PATH, type SlackWorkspaceReview, type WorkspaceReview, type WorkspaceReviewCheck, type WorkspaceReviewHead } from "../workspace-review"
import { formatWorkspaceReviewSummary, workspaceReviewSummaryFilename, type WorkspaceReviewSummaryOrder } from "../workspace-review-summary"
import { turnByID } from "../turns"
import { readWorkspaceCheckBytes, WorkspacePatchExportError, type ConversationWorkspaceChecks } from "./workspace-checks"
import { WorkspaceCheckDispatcherError, type ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import { CheckError } from "./workspace-check-source"
import { workspacePatchFilename, workspacePatchHeader } from "../workspace-patch"
import { WORKSPACE_REVIEW_CHANGES_PATH } from "../workspace-review-changes"
import { readWorkspacePublicationReview, type PublicationStorage } from "./workspace-publish"
import { evidenceCapabilityState } from "./workspace-publish-evidence"
import type { ReviewEvidenceCapability } from "../workspace-review-evidence"
import { compareRetainedChecks, comparisonProfile, type RetainedReviewCheck } from "./workspace-review-comparison"
import { matchesReviewHead, selectedReviewBinding, workspaceReviewSelection } from "./workspace-review-selection"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER, WORKSPACE_GITHUB_CI_PATH } from "../workspace-github-ci"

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
  revision: ReturnType<typeof workspaceReviewSelection>["revision"], changes: boolean): Promise<Response> {
  if (changes) return Response.json(await checks.reviewChanges(binding, revision), { headers: noStore })
  const diff = await checks.reviewPatch(binding, revision)
  const header = workspacePatchHeader(binding.repository, revision, diff.byteLength)
  return new Response(new Blob([header, new Uint8Array(diff)]), { headers: {
    ...noStore, "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename="${workspacePatchFilename(revision.commit)}"`,
  } })
}

async function reviewRevisionRequest(url: URL, store: ConversationStore, checks: ConversationWorkspaceChecks): Promise<Response> {
  const changes = url.pathname === WORKSPACE_REVIEW_CHANGES_PATH
  const copy = changes ? changedFileMessages : patchMessages
  let selection: ReturnType<typeof workspaceReviewSelection>
  try {
    selection = workspaceReviewSelection(url.searchParams)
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
  return { ...workspaceReviewSelection(revisionParams), turnID }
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

function sameReviewSource(head: Awaited<ReturnType<ConversationWorkspaceChecks["reviewSourceHead"]>>,
  revision: ReturnType<typeof workspaceReviewSelection>["revision"], revisionID?: string): head is WorkspaceReviewHead {
  return matchesReviewHead(head, revision) && head.revisionID === revisionID
}

function summaryStale(): Response { return patchError(409, "Review changed. Refresh Review and download again.") }
function summaryTurnUnavailable(): Response {
  return patchError(404, "The selected Work turn is no longer available. Clear the selection or choose another turn.")
}

async function reviewSummaryRequest(request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher) {
  let selection: ReturnType<typeof summarySelection>
  try { selection = summarySelection(new URL(request.url).searchParams) }
  catch { return patchError(400, "A review summary requires the reviewed binding, base, commit and tree.") }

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
    if (JSON.stringify(current.workspaceRepository) !== JSON.stringify(binding)) return summaryStale()
    if (order && !turnByID(current, order.turnID)) return summaryTurnUnavailable()
    const body = formatWorkspaceReviewSummary({ binding, revision, observedAt: head.observedAt, order, checks: review.checks, githubCI })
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
  if (summaryRead) return reviewSummaryRequest(request, store, checks, dispatcher)
  if (revisionRead) return reviewRevisionRequest(url, store, checks)
  try {
    const state = await store.get()
    const review = await readPublicReview(state, checks, dispatcher, request)
    if (JSON.stringify(reviewBinding(await store.get())) !== JSON.stringify(reviewBinding(state))) {
      return patchError(409, "The workspace binding changed. Refresh Review to read the current evidence.")
    }
    return Response.json(review, { headers: noStore })
  }
  catch { return patchError(503, "Workspace review is unavailable.") }
}

function reviewBinding(state: ConversationState) {
  const value = state.workspaceRepository
  return value === undefined ? null : parseWorkspaceRepositoryBinding(value)
}

function hasReviewCheckpoint(state: ConversationState): boolean {
  return Boolean(state.checkpointManifest?.workspace || state.checkpointKey)
}

type PublicReviewChecks = Pick<ConversationWorkspaceChecks, "reviewSourceHead" | "turnOwner" | "list" | "warm" | "listOfflineSetupReports" | "projectSetupReports" | "githubCI">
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

function readGitHubCI(request: Request, checks: PublicReviewChecks, binding: WorkspaceRepositoryReceipt, head: WorkspaceReviewHead | null) {
  if (request.headers.get(WORKSPACE_GITHUB_CI_AUTHORITY_HEADER) === "1") return checks.githubCI.read(binding, head)
  return undefined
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
    const context = { review, identity: JSON.stringify(binding), checks, dispatcher }
    const receipt = parseWorkspaceRepositoryReceipt(binding)
    const [githubCI] = await Promise.all([readGitHubCI(request, checks, receipt, review.head),
      attachSetupReports(context), attachProjectSetupReports(context)])
    if (githubCI) review.githubCI = githubCI
    await recheckEmbeddedSource(checks, receipt, review.head, revisionID)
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

async function restoreReview(bindingID: string, ports: ReviewRestorePorts, request: Request): Promise<Response> {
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
  const review = await readPublicReview(state, ports.checks, ports.dispatcher, request)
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
  try { return await ports.admission(() => restoreReview(bindingID, ports, request)) }
  catch { return restoreRefusal(503, "WORKSPACE_REVIEW_RESTORE_FAILED", "The workspace could not be restored. Check its recovery status and try again.") }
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

  const identity = JSON.stringify(binding)
  const [head, intents] = await Promise.all([
    checks.reviewHead({ ...binding, status: "bound", baseCommit: binding.baseCommit }),
    checks.list(),
  ])
  const matching = intents.filter((intent) => !isWorkspaceOfflineSetup(intent.argv) && !isWorkspaceProjectSetupArgv(intent.argv) && JSON.stringify(intent.binding) === identity)
    .sort((a, b) => b.createdAt - a.createdAt)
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
  const { storage, evidenceCapability } = ports
  const binding = reviewBinding(await store.get())
  const capability = binding?.status === "bound" && binding.baseCommit !== null && evidenceCapability
    ? await evidenceCapabilityState({ evidenceCapability }, binding.repository) : { known: false }
  const [review, publication] = await Promise.all([
    readReview(binding, checks, dispatcher),
    binding?.status === "bound" && binding.baseCommit !== null
      ? readWorkspacePublicationReview(storage, { ...binding, status: "bound", baseCommit: binding.baseCommit }, capability)
      : null,
  ])
  if (JSON.stringify(reviewBinding(await store.get())) !== JSON.stringify(binding)) throw new Error("The review binding changed while reading")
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
    const current = reviewBinding(await store.get())
    if (!current || current.status !== "bound" || current.baseCommit === null) return []
    const expected: WorkspaceRepositoryReceipt = { ...current, status: "bound", baseCommit: current.baseCommit }
    if (JSON.stringify(expected) !== JSON.stringify(binding)) return []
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

async function augmentWorkspaceCheckResponse(request: Request, dispatcher: ConversationWorkspaceCheckDispatcher, response: Response, pathname: string): Promise<Response> {
  const match = /^\/workspace\/checks\/([a-f0-9-]+)$/.exec(pathname)
  if (request.method !== "GET" || !match?.[1] || !response.ok) return response
  try {
    const body = await response.json() as { workspaceCheck: unknown }
    return Response.json({ ...body, execution: await dispatcher.get(match[1]) ?? null }, { headers: noStore })
  } catch { return Response.json({ error: "Workspace check status is unavailable." }, { status: 503, headers: noStore }) }
}

/** Public check and review routes. Collector authority remains on its own route. */
export async function workspaceCheckRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (isBrowserCheckRoute(request, pathname)) return browserWorkspaceCheckRequest(request, dispatcher)
  if (pathname === WORKSPACE_GITHUB_CI_PATH) return checks.githubCI.refresh(request)
  if (pathname === WORKSPACE_REVIEW_RESTORE_PATH) {
    return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "POST" } })
  }
  if (isReviewPath(pathname)) return reviewRequest(request, store, checks, dispatcher)
  return augmentWorkspaceCheckResponse(request, dispatcher, await checks.fetch(request), pathname)
}
