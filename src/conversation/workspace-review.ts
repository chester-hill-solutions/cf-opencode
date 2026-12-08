import type { ConversationStore } from "../state"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { sameWorkspaceCheckRequest, type WorkspaceCheckIntent } from "../workspace-check"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import type { SlackWorkspaceReview, WorkspaceReview, WorkspaceReviewCheck, WorkspaceReviewHead } from "../workspace-review"
import { WorkspacePatchExportError, type ConversationWorkspaceChecks } from "./workspace-checks"
import type { ConversationWorkspaceCheckDispatcher } from "./workspace-check-dispatcher"
import { parseWorkspacePatchRevision, workspacePatchFilename, workspacePatchHeader } from "../workspace-patch"
import { readWorkspacePublicationReview, type PublicationStorage } from "./workspace-publish"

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

async function patchRequest(url: URL, store: ConversationStore, checks: ConversationWorkspaceChecks): Promise<Response> {
  let selection: ReturnType<typeof patchSelection>
  try {
    selection = patchSelection(url.searchParams)
  } catch { return patchError(400, "A patch requires the reviewed repository binding, base, commit and tree.") }

  const { bindingID, revision } = selection
  const stale = "The workspace no longer matches this review. Refresh the review before downloading a patch."
  try {
    const value = (await store.get()).workspaceRepository
    if (value?.status !== "bound" || value.bindingID !== bindingID || value.baseCommit !== revision.base) return patchError(409, stale)
    const binding = parseWorkspaceRepositoryReceipt(value)
    const diff = await checks.reviewPatch(binding, revision)
    if (JSON.stringify((await store.get()).workspaceRepository) !== JSON.stringify(binding)) return patchError(409, stale)
    const header = workspacePatchHeader(binding.repository, revision)
    return new Response(new Blob([header, new Uint8Array(diff)]), { headers: {
      ...noStore, "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="${workspacePatchFilename(revision.commit)}"`,
    } })
  } catch (error) {
    if (error instanceof WorkspacePatchExportError) {
      return error.status === 409 ? patchError(409, stale) : patchError(413, "The patch exceeds the 4 MiB export limit.")
    }
    return patchError(503, "A verified patch could not be exported. Refresh the review when the checkout is available.")
  }
}

async function reviewRequest(
  request: Request, store: ConversationStore, checks: ConversationWorkspaceChecks, dispatcher: ConversationWorkspaceCheckDispatcher,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname !== reviewPath && url.pathname !== patchPath) return patchError(404, "Workspace review route not found.")
  if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { ...noStore, allow: "GET" } })
  if (url.pathname === patchPath) return patchRequest(url, store, checks)
  try { return Response.json(await readReview(await reviewBinding(store), checks, dispatcher), { headers: noStore }) }
  catch { return patchError(503, "Workspace review is unavailable.") }
}

async function reviewBinding(store: Pick<ConversationStore, "get">) {
  const value = (await store.get()).workspaceRepository
  return value === undefined ? null : parseWorkspaceRepositoryBinding(value)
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
  const matching = intents.filter((intent) => JSON.stringify(intent.binding) === identity)
    .sort((a, b) => b.createdAt - a.createdAt)
  const results = await Promise.all(matching.map(async (intent) =>
    reviewCheck(intent, head, await dispatcher.get(intent.requestID))))
  return { ...review, head, checks: results }
}

/** Share Work's head and check projection while reading only retained publication receipts. */
async function readSlackWorkspaceReview(
  store: Pick<ConversationStore, "get">,
  checks: Pick<ConversationWorkspaceChecks, "reviewHead" | "list">,
  dispatcher: Pick<ConversationWorkspaceCheckDispatcher, "get">,
  storage: Pick<PublicationStorage, "get">,
): Promise<SlackWorkspaceReview> {
  const binding = await reviewBinding(store)
  const [review, publication] = await Promise.all([
    readReview(binding, checks, dispatcher),
    binding?.status === "bound" && binding.baseCommit !== null
      ? readWorkspacePublicationReview(storage, { ...binding, status: "bound", baseCommit: binding.baseCommit })
      : null,
  ])
  if (JSON.stringify(await reviewBinding(store)) !== JSON.stringify(binding)) throw new Error("The review binding changed while reading")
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
    const current = await reviewBinding(store)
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
  if (isReviewPath(pathname)) return reviewRequest(request, store, checks, dispatcher)
  const response = await checks.fetch(request)
  const match = /^\/workspace\/checks\/([a-f0-9-]+)$/.exec(pathname)
  if (request.method !== "GET" || !match?.[1] || !response.ok) return response
  try {
    const body = await response.json() as { workspaceCheck: unknown }
    return Response.json({ ...body, execution: await dispatcher.get(match[1]) ?? null }, { headers: noStore })
  } catch { return Response.json({ error: "Workspace check status is unavailable." }, { status: 503, headers: noStore }) }
}
