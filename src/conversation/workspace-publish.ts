import type { ConversationState } from "../state"
import { parseWorkspaceRepositoryReceipt, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import type { WorkspaceRevisionSelection } from "../workspace-revision"
import type { WorkspacePublicationReview } from "../workspace-review"
import type { ConversationRuntimeAccess } from "./runtime-access"
import type { ContainerPort } from "../opencode"
import {
  ensureDraftPullRequest, parsePublicationReceipt, parsePublicationRequest, readWorkspaceRemoteHead,
  type PublicationReceipt, type PublicationRequest,
} from "../workspace-publication"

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
  token(): Promise<string | undefined>
  now(): number
}

/** A discarded workspace can bind again while publication history stays scoped to its old binding. */
export function isRetainedPublicationMetadata(key: string, value: unknown): boolean {
  try {
    if (key === PUBLICATION_KEY) return Boolean(parsePublicationReceipt(value))
    return key === JOURNAL && Array.isArray(value) && value.length <= HISTORY_LIMIT && value.every(isPublicationEntry)
  } catch { return false }
}

function isPublicationEntry(entry: Entry): boolean {
  if (!["prepared", "attempting", "pushed", "stale", "completed"].includes(entry.stage)) return false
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
  catch { return reply({ error: "Publication metadata is invalid.", code: "INVALID_PUBLICATION" }, 400) }
  return deps.withLock(() => publish(deps, input))
}

async function currentBinding(deps: WorkspacePublishDeps): Promise<WorkspaceRepositoryReceipt | null> {
  const stored = (await deps.state()).workspaceRepository
  if (stored?.status !== "bound") return null
  try { return parseWorkspaceRepositoryReceipt(stored) } catch { return null }
}

function sameBinding(entry: PublicationIntent, binding: WorkspaceRepositoryReceipt): boolean {
  return JSON.stringify(entry.binding) === JSON.stringify(binding)
}

function running(entry: Entry): boolean {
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
  const { pending, publication } = await readWorkspacePublicationReview(deps.storage, binding)
  const selection = pending ? null : await readSelection(deps, binding)
  return reply({ selection, pending, publication })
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
  return {
    pending: active ? { requestID: active.input.requestID, revision: active.input.revision } : null,
    publication: completed?.stage === "completed" ? completed.receipt : legacy && legacyMatches(legacy, binding) ? legacy : null,
    stale: latest?.stage === "stale" ? { requestID: latest.input.requestID, revision: latest.input.revision } : null,
  }
}

async function readSelection(deps: WorkspacePublishDeps, binding: WorkspaceRepositoryReceipt): Promise<WorkspaceRevisionSelection | null> {
  const head = await deps.reviewHead?.(binding)
  if (!head || head.commit === binding.baseCommit) return null
  const remoteHead = await observeRemote(binding, await deps.token())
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

async function publish(deps: WorkspacePublishDeps, input: PublicationRequest): Promise<Response> {
  const binding = await currentBinding(deps)
  if (!binding) return reply({ error: "Publish a reviewed revision from a materialized repository binding.", code: "WORKSPACE_NOT_BOUND" }, 409)
  const history = await deps.storage.get<Entry[]>(JOURNAL) ?? []
  const prior = history.find(entry => entry.input.requestID === input.requestID)
  if (prior) return sameBinding(prior, binding) ? resume(deps, history, prior, input) : conflict(input.requestID)
  const legacy = await legacyReceipt(deps.storage)
  if (legacy?.requestID === input.requestID) {
    return !input.revision && legacyMatches(legacy, binding) ? reply({ publication: legacy }) : conflict(input.requestID)
  }
  return start(deps, history, binding, input)
}

async function readyToken(deps: WorkspacePublishDeps): Promise<string | Response> {
  if (!await deps.idle()) {
    return reply({ error: "Wait for work and settlement to finish before publishing.", code: "WORKSPACE_BUSY" }, 409)
  }
  return await deps.token() ?? reply({ error: "Reconnect GitHub in onboarding before publishing.", code: "GITHUB_CREDENTIAL_UNAVAILABLE" }, 409)
}

async function observeRemote(binding: WorkspaceRepositoryReceipt, token?: string): Promise<string | null | undefined> {
  return readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.workingBranch, token }).catch(() => undefined)
}

async function record(storage: PublicationStorage, history: Entry[], next: Entry) {
  const others = history.filter(entry => entry.input.requestID !== next.input.requestID)
  await storage.put(JOURNAL, [next, ...others].slice(0, HISTORY_LIMIT))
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
  const token = await readyToken(deps)
  if (token instanceof Response) return token
  const remote = await observeRemote(binding, token)
  if (remote === undefined) return reply({ error: "The remote working branch could not be verified. Retry the same request.", code: "GITHUB_UNAVAILABLE" }, 502)
  if (remote !== revision.remoteHead) return stale(input.requestID)

  return pushAndFinish(deps, history, { input: { ...input, revision }, binding, stage: "prepared" }, token)
}

async function resume(
  deps: WorkspacePublishDeps, history: Entry[], prior: Entry, input: PublicationRequest,
): Promise<Response> {
  if (!matchesRequest(prior.input, input)) return conflict(input.requestID)
  if (prior.stage === "completed") return reply({ publication: prior.receipt })
  if (prior.stage === "stale") return stale(input.requestID, prior.effect)
  const token = await readyToken(deps)
  if (token instanceof Response) return token
  return reconcile(deps, history, prior, token)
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
  const result = await controlPush(deps, intent.input.revision, token)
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

async function confirmAndFinish(deps: WorkspacePublishDeps, history: Entry[], intent: PublicationIntent, token: string) {
  const { input, binding } = intent
  const { revision, requestID } = input
  await record(deps.storage, history, { ...intent, stage: "pushed" })
  const remote = await observeRemote(binding, token)
  if (remote === undefined) return pending(requestID)
  if (remote !== revision.commit) return finishStale(deps.storage, history, intent, "branch_verified")
  const pullRequest = await ensureDraftPullRequest({
    repository: binding.repository, branch: binding.workingBranch, baseBranch: binding.baseBranch, commit: revision.commit, token,
    title: input.title ?? `Aboiteau: ${binding.workingBranch}`,
    body: input.body ?? `Opened by Aboiteau from a reviewed workspace.\n\nBase: ${revision.base}\nHead: ${revision.commit}`,
  }).catch(() => undefined)
  if (!pullRequest) return pending(requestID)
  const confirmed = await observeRemote(binding, token)
  if (confirmed === undefined) return pending(requestID)
  if (confirmed !== revision.commit) return finishStale(deps.storage, history, intent, "pull_request_verified")
  const receipt: PublicationReceipt = {
    schemaVersion: 1, requestID, repository: binding.repository, branch: binding.workingBranch,
    baseBranch: binding.baseBranch, commit: revision.commit, pullRequest, publishedAt: deps.now(),
  }
  await record(deps.storage, history, { ...intent, stage: "completed", receipt })
  return reply({ publication: receipt })
}

/** Reads the latest receipt, including the retained receipt from older deployments. */
export async function readPublication(storage: PublicationStorage): Promise<PublicationReceipt | null> {
  const history = await storage.get<Entry[]>(JOURNAL) ?? []
  const latest = history.find(entry => entry.stage === "completed")
  return latest?.stage === "completed" ? latest.receipt : legacyReceipt(storage)
}
