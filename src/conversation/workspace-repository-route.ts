import { workspaceRepositoryRouteBackend as backend } from "../blood/api-workspace-repository-route"
import { isBenignSlackControlTombstones, type ConversationStore, type WorkspaceRepositorySelectionResult } from "../state"
import { pinnedStartRefusal, type FeatureRollout } from "../workspace-features"
import type { HarnessSettings } from "../settings"
import type { WorkspaceRepositorySelection } from "../workspace-repository"
import { LEGACY_ALARM_MIGRATION_KEY, isFreshLifecycleMetadata, isFreshLegacyAlarmMigration } from "./job-state"
import {
  parseWorkspaceDiscardRecord,
  parseWorkspaceProfile,
  WORKSPACE_DISCARD_ALIAS_PREFIX,
  WORKSPACE_DISCARD_PREFIX,
  WORKSPACE_LEGACY_CLEANUP_KEY,
  WORKSPACE_PENDING_DISCARD_KEY,
  WORKSPACE_PROFILE_KEY,
} from "../workspace-profile"
import { isEmbeddedSessionOwnerMetadata } from "./session-owner"
import { isRetainedPublicationMetadata } from "./workspace-publish"

type RepositoryDefaults = Pick<HarnessSettings, "workspaceRepo" | "workspaceBranch">
type RepositoryStore = Pick<ConversationStore, "get" | "selectWorkspaceRepository">
interface RepositoryStorage { list(options?: { prefix?: string }): Promise<Map<string, unknown>> }

export interface WorkspaceRepositoryRouteOptions {
  rollout?: FeatureRollout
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

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } })
}

function hasPendingDiscard(stored: ReadonlyMap<string, unknown>): boolean {
  const id = stored.get(WORKSPACE_PENDING_DISCARD_KEY)
  if (typeof id !== "string" || stored.has(WORKSPACE_LEGACY_CLEANUP_KEY) || stored.has(WORKSPACE_DISCARD_ALIAS_PREFIX + id)) return false
  try {
    const record = parseWorkspaceDiscardRecord(stored.get(WORKSPACE_DISCARD_PREFIX + id))
    const profile = parseWorkspaceProfile(stored.get(WORKSPACE_PROFILE_KEY))
    return record.requestID === id && record.status === "pending" &&
      profile.status === "active" && profile.retention === "disposable" &&
      profile.profileID === record.expectedProfileID && profile.revision === record.expectedRevision
  } catch {
    return false
  }
}

async function hasUnrelatedStorage(options: WorkspaceRepositoryRouteOptions, stored: ReadonlyMap<string, unknown>): Promise<boolean> {
  const hasTombstone = [...stored.keys()].some(isTombstoneKey)
  const snapshot = hasTombstone ? await options.store.get() : undefined
  for (const [key, value] of stored) {
    if (isAllowedStorageMetadata(key, value)) continue
    if (!isTombstoneKey(key) || !snapshot || !isBenignSlackControlTombstones(value, snapshot)) return true
  }
  return false
}

function isTombstoneKey(key: string): boolean {
  return backend.workspaceRepositoryTombstoneKey({ key })
}

function isAllowedStorageMetadata(key: string, value: unknown): boolean {
  return key === "state" || isFreshLifecycleMetadata(key, value) || isEmbeddedSessionOwnerMetadata(key, value) || isRetainedPublicationMetadata(key, value) ||
    (key === "conversationJobEpoch" && Number.isSafeInteger(value) && (value as number) > 0) ||
    (key === LEGACY_ALARM_MIGRATION_KEY && isFreshLegacyAlarmMigration(value))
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
    const busy = await options.runtimeBusy()
    const stored = await options.storage.list(busy ? { prefix: "workspaceLifecycle:" } : undefined)
    // Discard records its intent before stopping the runtime or clearing other storage.
    if (hasPendingDiscard(stored)) {
      return reply({
        code: "WORKSPACE_DISCARD_PENDING",
        error: "Workspace discard is pending. Check its status and resume the original discard request before retrying repository selection in this conversation.",
      }, 409)
    }
    const unrelated = !busy && await hasUnrelatedStorage(options, stored)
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
      pinnedStarts: false,
    }))
  }
  const body = input === undefined ? null : input
  // Validate the body first. The tenant rollout below owns pinned-start admission.
  const preflight = backend.workspaceRepositoryPutPreflight({
    jsonOk: true,
    body,
    pinnedStarts: true,
  })
  if (preflight.action !== "proceed") return replyPlan(preflight)
  const refusal = pinnedStartRefusal(body as object, options.rollout)
  if (refusal) return refusal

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
