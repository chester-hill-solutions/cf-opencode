import {
  ConversationStore,
  isBenignSlackControlTombstones,
} from "../state"
import { pinnedStartRefusal, type FeatureRollout } from "../workspace-features"
import type { HarnessSettings } from "../settings"
import {
  parseWorkspaceRepositoryBinding,
  parseWorkspaceRepositorySelection,
  type WorkspaceRepositoryBinding,
  type WorkspaceRepositorySelection,
} from "../workspace-repository"
import { LEGACY_ALARM_MIGRATION_KEY, isFreshLegacyAlarmMigration } from "./job-state"
import {
  isWorkspaceLifecycleMetadata,
  parseWorkspaceDiscardRecord,
  parseWorkspaceProfile,
  WORKSPACE_DISCARD_ALIAS_PREFIX,
  WORKSPACE_DISCARD_PREFIX,
  WORKSPACE_LEGACY_CLEANUP_KEY,
  WORKSPACE_PENDING_DISCARD_KEY,
  WORKSPACE_PROFILE_KEY,
} from "../workspace-profile"
import { isRetainedPublicationMetadata } from "./workspace-publish"
import { isEmbeddedSessionOwnerMetadata } from "./session-owner"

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

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } })
}

function conflict(): Response {
  return reply({ error: "workspace is already bound or has accepted work; use a new conversation", code: "WORKSPACE_REPOSITORY_CONFLICT" }, 409)
}

function hasValidSelectionBody(value: unknown): value is UnknownRecord & { workingBranch: string; repository?: string; baseBranch?: string } {
  if (!isRecord(value)) return false
  if (Object.keys(value).some((key) => !["repository", "baseBranch", "workingBranch", "expectedBaseCommit"].includes(key))) return false
  return typeof value.workingBranch === "string" &&
    (value.repository === undefined || typeof value.repository === "string") &&
    (value.baseBranch === undefined || typeof value.baseBranch === "string")
}

function selectionInput(
  body: UnknownRecord & { workingBranch: string; repository?: string; baseBranch?: string },
  defaults: WorkspaceRepositoryBinding | RepositoryDefaults | undefined,
): WorkspaceRepositorySelection {
  return parseWorkspaceRepositorySelection({
    repository: body.repository ?? defaultRepository(defaults),
    baseBranch: body.baseBranch ?? defaultBranch(defaults),
    workingBranch: body.workingBranch,
    ...(Object.hasOwn(body, "expectedBaseCommit") ? { expectedBaseCommit: body.expectedBaseCommit } : {}),
  })
}

function defaultRepository(defaults: WorkspaceRepositoryBinding | RepositoryDefaults | undefined): string | undefined {
  if (!defaults) return undefined
  return "repository" in defaults ? defaults.repository : defaults.workspaceRepo
}

function defaultBranch(defaults: WorkspaceRepositoryBinding | RepositoryDefaults | undefined): string | undefined {
  if (!defaults) return undefined
  return "baseBranch" in defaults ? defaults.baseBranch : defaults.workspaceBranch
}

async function selectionDefaults(options: WorkspaceRepositoryRouteOptions, body: UnknownRecord): Promise<WorkspaceRepositoryBinding | RepositoryDefaults | undefined> {
  const value = (await options.store.get()).workspaceRepository
  if (value) return parseWorkspaceRepositoryBinding(value)
  return body.repository === undefined || body.baseBranch === undefined ? options.settings() : undefined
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
  return /^tombstones:\d{4}-\d{2}-\d{2}$/.test(key)
}

function isAllowedStorageMetadata(key: string, value: unknown): boolean {
  return key === "state" || isEmbeddedSessionOwnerMetadata(key, value) || isWorkspaceLifecycleMetadata(key, value) || isRetainedPublicationMetadata(key, value) ||
    (key === "conversationJobEpoch" && Number.isSafeInteger(value) && (value as number) > 0) ||
    (key === LEGACY_ALARM_MIGRATION_KEY && isFreshLegacyAlarmMigration(value))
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
    if (busy || await hasUnrelatedStorage(options, stored)) return conflict()
    const result = await options.store.selectWorkspaceRepository(selection, crypto.randomUUID())
    if (result.kind === "selected") return reply({ workspaceRepository: result.binding }, 201)
    if (result.kind === "existing") return reply({ workspaceRepository: result.binding })
    return conflict()
  })
}

async function putWorkspaceRepository(request: Request, options: WorkspaceRepositoryRouteOptions): Promise<Response> {
  let input: unknown
  try { input = await request.json() } catch { return reply({ error: "valid JSON is required" }, 400) }
  if (!hasValidSelectionBody(input)) {
    return reply({ error: "repository selection requires a workingBranch and optional repository/baseBranch" }, 400)
  }

  const refusal = pinnedStartRefusal(input, options.rollout)
  if (refusal) return refusal
  return options.withLock(async () => {
    let selection: WorkspaceRepositorySelection
    try {
      selection = selectionInput(input, await selectionDefaults(options, input))
    } catch {
      return reply({ error: "invalid repository selection" }, 400)
    }
    const current = (await options.store.get()).workspaceRepository
    if (current) {
      const result = await options.store.selectWorkspaceRepository(selection, crypto.randomUUID())
      return result.kind === "existing" ? reply({ workspaceRepository: result.binding }) : conflict()
    }
    return selectFreshRepository(options, selection)
  })
}

export async function workspaceRepositoryRoute(request: Request, options: WorkspaceRepositoryRouteOptions): Promise<Response> {
  if (request.method === "GET") {
    try {
      const value = (await options.store.get()).workspaceRepository
      return reply({ workspaceRepository: value === undefined ? null : parseWorkspaceRepositoryBinding(value) })
    } catch {
      return reply({ error: "workspace repository state is unavailable", code: "WORKSPACE_REPOSITORY_UNAVAILABLE" }, 503)
    }
  }
  if (request.method !== "PUT") {
    return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT", "cache-control": "no-store" } })
  }
  return putWorkspaceRepository(request, options)
}
