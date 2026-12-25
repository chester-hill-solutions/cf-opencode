import { backend } from "../blood/backend"
import type { ConversationStore, WorkspaceRepositorySelectionResult } from "../state"
import type { HarnessSettings } from "../settings"
import type { WorkspaceRepositorySelection } from "../workspace-repository"

type RepositoryDefaults = Pick<HarnessSettings, "workspaceRepo" | "workspaceBranch">
type RepositoryStore = Pick<ConversationStore, "get" | "selectWorkspaceRepository">
interface RepositoryStorage { list(): Promise<Map<string, unknown>> }

export interface WorkspaceRepositoryRouteOptions {
  pinnedStarts?: boolean
  store: RepositoryStore
  storage: RepositoryStorage
  settings(): Promise<RepositoryDefaults>
  withLock<T>(task: () => Promise<T>): Promise<T>
  exclusive<T>(task: () => Promise<T>): Promise<T>
  runtimeBusy(): Promise<boolean>
}

interface ReplyPlan {
  status: number
  cacheControl: string
  body: string
  allow?: string
}

function replyPlan(plan: ReplyPlan): Response {
  const headers: Record<string, string> = plan.allow
    ? { allow: plan.allow, "cache-control": plan.cacheControl }
    : { "cache-control": plan.cacheControl }
  return Response.json(JSON.parse(plan.body), { status: plan.status, headers })
}

async function hasUnrelatedStorage(options: WorkspaceRepositoryRouteOptions): Promise<boolean> {
  const stored = await options.storage.list()
  const entries = [...stored.entries()].map(([key, value]) => ({
    key,
    value: value === undefined ? null : value,
  }))
  const needsSnapshot = backend.workspaceRepositoryStorageNeedsSnapshot({ entries }).needed
  const snapshot = needsSnapshot ? await options.store.get() : undefined
  return backend.workspaceRepositoryHasUnrelatedStorage({
    entries,
    snapshotPresent: snapshot !== undefined,
    snapshot: snapshot === undefined ? null : snapshot,
  }).unrelated
}

function resultReply(result: WorkspaceRepositorySelectionResult, fresh: boolean): Response {
  return replyPlan(backend.workspaceRepositoryResultReply({
    resultKind: result.kind,
    binding: result.binding ?? null,
    bindingPresent: result.binding !== undefined,
    fresh,
  }))
}

async function selectFreshRepository(
  options: WorkspaceRepositoryRouteOptions,
  selection: WorkspaceRepositorySelection,
): Promise<Response> {
  return options.exclusive(async () => {
    const busy = Boolean(await options.runtimeBusy())
    let unrelated = false
    if (!busy) unrelated = await hasUnrelatedStorage(options)
    const gate = backend.workspaceRepositoryFreshGate({ busy, unrelated })
    if (gate.action !== "proceed") return replyPlan(gate)
    const result = await options.store.selectWorkspaceRepository(selection, crypto.randomUUID())
    return resultReply(result, true)
  })
}

async function putWorkspaceRepository(request: Request, options: WorkspaceRepositoryRouteOptions): Promise<Response> {
  let input: unknown
  try { input = await request.json() } catch {
    return replyPlan(backend.workspaceRepositoryPutPreflight({
      jsonOk: false,
      body: null,
      pinnedStarts: Boolean(options.pinnedStarts),
    }))
  }
  const body = input === undefined ? null : input
  const preflight = backend.workspaceRepositoryPutPreflight({
    jsonOk: true,
    body,
    pinnedStarts: Boolean(options.pinnedStarts),
  })
  if (preflight.action !== "proceed") return replyPlan(preflight)

  return options.withLock(async () => {
    let defaults: unknown = null
    let selection: WorkspaceRepositorySelection
    try {
      const stored = (await options.store.get()).workspaceRepository
      const storedValue = stored === undefined ? null : stored
      const defaultsPlan = backend.workspaceRepositoryDefaultsPlan({ body, stored: storedValue })
      if (defaultsPlan.action === "reply") return replyPlan(defaultsPlan)
      if (defaultsPlan.action === "use_stored") defaults = storedValue
      else if (defaultsPlan.action === "need_settings") defaults = await options.settings()
      const selectionPlan = backend.workspaceRepositorySelectionPlan({ body, defaults })
      if (!selectionPlan.ok) return replyPlan(selectionPlan)
      selection = JSON.parse(selectionPlan.selectionJson) as WorkspaceRepositorySelection
    } catch {
      return replyPlan(backend.workspaceRepositoryInvalidSelectionReply())
    }

    const current = (await options.store.get()).workspaceRepository
    if (current) {
      const result = await options.store.selectWorkspaceRepository(selection, crypto.randomUUID())
      return resultReply(result, false)
    }
    return selectFreshRepository(options, selection)
  })
}

export async function workspaceRepositoryRoute(request: Request, options: WorkspaceRepositoryRouteOptions): Promise<Response> {
  const route = backend.workspaceRepositoryRoute({ method: request.method })
  if (route.action === "get") {
    try {
      const value = (await options.store.get()).workspaceRepository
      return replyPlan(backend.workspaceRepositoryGetReply({
        present: value !== undefined,
        value: value === undefined ? null : value,
      }))
    } catch {
      return replyPlan(backend.workspaceRepositoryUnavailableReply())
    }
  }
  if (route.action === "method_not_allowed") return replyPlan(route)
  return putWorkspaceRepository(request, options)
}
