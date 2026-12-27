import { workspaceLifecycleBackend as backend } from "../blood/api-workspace-lifecycle"
import { parseWorkspaceDiscardRecord, parseWorkspaceDiscardAlias, parseWorkspaceProfile, WORKSPACE_DISCARD_ALIAS_PREFIX, WORKSPACE_DISCARD_PREFIX, WORKSPACE_PROFILE_KEY,
  WORKSPACE_PENDING_DISCARD_KEY as PENDING, WORKSPACE_LEGACY_CLEANUP_KEY as LEGACY,
  type WorkspaceDiscardRecord, type WorkspaceDiscardAliasRecord, type WorkspaceProfile } from "../workspace-profile"
import { readWorkspaceCheckBytes } from "./workspace-checks"

interface LegacyCleanup { schemaVersion: 1; operation: "reset" | "delete"; profileID: string; revision: number }
interface DiscardRequest { requestID: string; expectedProfileID: string; expectedRevision: number }
interface Options {
  id: string; storage: DurableObjectStorage
  admission<T>(task: () => Promise<T>): Promise<T>
  cleanupOwned(operation: "reset" | "delete", beforeCleanup: () => Promise<void>, resume: boolean): Promise<Response>
}
export class WorkspaceMaintenanceError extends Error { constructor() { super("Workspace cleanup is pending; resume the same operation before starting new work.") } }
class LifecycleError extends Error { constructor(readonly code: string, readonly status = 409) { super(code) } }
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } })
function raise(result: { ok: boolean; code: string; status: number }): void {
  if (!result.ok) throw new LifecycleError(result.code, result.status)
}
function errorState(error: unknown): { lifecycle: boolean; code: string; status: number } {
  return {
    lifecycle: error instanceof LifecycleError,
    code: error instanceof LifecycleError ? error.code : "",
    status: error instanceof LifecycleError ? error.status : 0,
  }
}

/** Retention is intent, never a TTL. Only explicit fenced cleanup removes work. */
export class ConversationWorkspaceLifecycle {
  cleanupActive = false
  private initial?: Promise<WorkspaceProfile>
  constructor(private readonly options: Options) {}
  private initialProfile(): Promise<WorkspaceProfile> {
    return this.initial ??= (async () => {
      const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("workspace-profile-v1:" + this.options.id)))].map(byte => byte.toString(16).padStart(2, "0")).join("")
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
      return backend.workspaceLifecycleNewProfile(id)
    })()
  }
  private async storedProfile(): Promise<WorkspaceProfile> {
    const raw = await this.options.storage.get(WORKSPACE_PROFILE_KEY)
    if (raw === undefined) return this.initialProfile()
    const profile = parseWorkspaceProfile(raw)
    raise(backend.workspaceLifecycleProfileCheck(profile))
    return profile
  }
  private async canonical(id: string): Promise<string> {
    const raw = await this.options.storage.get(WORKSPACE_DISCARD_ALIAS_PREFIX + id)
    if (raw === undefined) return id
    const alias = parseWorkspaceDiscardAlias(raw)
    const result = backend.workspaceLifecycleCanonicalCheck({ id, hasAlias: true, alias })
    raise(result)
    return result.canonical
  }
  private async discard(id: string): Promise<WorkspaceDiscardRecord | undefined> {
    const canonical = await this.canonical(id), raw = await this.options.storage.get(WORKSPACE_DISCARD_PREFIX + canonical)
    if (raw === undefined) return undefined
    const value = parseWorkspaceDiscardRecord(raw)
    const hasAlias = canonical !== id
    const alias = hasAlias ? parseWorkspaceDiscardAlias(await this.options.storage.get(WORKSPACE_DISCARD_ALIAS_PREFIX + id)) : null
    const result = backend.workspaceLifecycleDiscardRecordCheck({
      id, canonical, hasRecord: true, record: value, hasAlias, alias,
    })
    raise(result)
    return result.present ? result.record : undefined
  }
  async hasPending(): Promise<boolean> {
    const [id, old] = await Promise.all([this.options.storage.get<string>(PENDING), this.options.storage.get(LEGACY)])
    if (old !== undefined) { raise(backend.workspaceLifecycleParseLegacy(old)); return true }
    const idCheck = backend.workspaceLifecyclePendingIdCheck(id !== undefined, id)
    raise(idCheck)
    if (!idCheck.candidate) return false
    const record = await this.discard(id as string)
    raise(backend.workspaceLifecycleHasPendingRecordCheck(record !== undefined, record ?? null))
    return true
  }
  async profile(): Promise<WorkspaceProfile> {
    const profile = await this.storedProfile()
    return backend.workspaceLifecycleProfileView(profile, await this.hasPending())
  }
  private successor(): WorkspaceProfile { return backend.workspaceLifecycleNewProfile(crypto.randomUUID()) }
  private async update(value: unknown): Promise<Response> {
    const parsed = backend.workspaceLifecycleParseUpdate(value)
    raise(parsed)
    const request = {
      expectedProfileID: parsed.expectedProfileID,
      expectedRevision: parsed.expectedRevision,
      retention: parsed.retention,
      keepName: parsed.keepName,
      name: parsed.name,
    }
    return this.options.admission(async () => {
      if (await this.hasPending()) {
        raise(backend.workspaceLifecycleUpdateDecision({ request, pending: true, current: null }))
      }
      const current = await this.storedProfile()
      const decision = backend.workspaceLifecycleUpdateDecision({ request, pending: false, current })
      raise(decision)
      if (decision.kind === "unchanged") return reply({ workspace: current })
      const next = parseWorkspaceProfile(decision.workspace)
      await this.options.storage.put(WORKSPACE_PROFILE_KEY, next)
      return reply({ workspace: next })
    })
  }
  private async applyDiscard(value: unknown): Promise<Response> {
    const request = backend.workspaceLifecycleParseDiscard(value)
    raise(request)
    return this.options.admission(() => this.applyDiscardAdmitted(request))
  }
  private async applyDiscardAdmitted(request: DiscardRequest): Promise<Response> {
    const previous = await this.discard(request.requestID)
    const previousDecision = backend.workspaceLifecycleDiscardPrevious({
      request, hasPrevious: previous !== undefined, previous: previous ?? null,
    })
    raise(previousDecision)
    if (previousDecision.kind === "complete") return reply({ discard: previousDecision.previous, workspace: await this.profile() })
    if (!previous) await this.storePreparedDiscard(request)
    const current = await this.storedProfile()
    raise(backend.workspaceLifecycleDiscardCurrentCheck(request, current))
    raise(backend.workspaceLifecycleDiscardLegacyCheck(await this.options.storage.get(LEGACY) !== undefined))
    const pendingID = await this.options.storage.get<string>(PENDING)
    const pending = pendingID ? await this.discard(pendingID) : undefined
    const pendingDecision = backend.workspaceLifecycleDiscardPending({
      request,
      pendingIDValue: pendingID ?? null,
      pendingRecordPresent: pending !== undefined,
      pending: pending ?? null,
    })
    raise(pendingDecision)
    const canonicalID = pendingDecision.canonicalID
    const beforeCleanup = () => this.beforeDiscardCleanup(request, pendingDecision, pending, canonicalID)
    this.cleanupActive = true
    let result: Response
    try { result = await this.options.cleanupOwned("delete", beforeCleanup, Boolean(pendingID)) } finally { this.cleanupActive = false }
    if (!result.ok) return result
    return this.completeDiscard(request, canonicalID)
  }
  private async storePreparedDiscard(request: DiscardRequest): Promise<void> {
    const prepared = backend.workspaceLifecycleDiscardRecord({
      requestID: request.requestID,
      expectedProfileID: request.expectedProfileID,
      expectedRevision: request.expectedRevision,
      status: "prepared",
      createdAt: Date.now(),
      completedAt: null,
    })
    await this.options.storage.put(WORKSPACE_DISCARD_PREFIX + request.requestID, prepared satisfies WorkspaceDiscardRecord)
  }
  private async beforeDiscardCleanup(
    request: DiscardRequest,
    pendingDecision: { pendingActive: boolean; canonicalID: string },
    pending: WorkspaceDiscardRecord | undefined,
    canonicalID: string,
  ): Promise<void> {
    let hasCanonicalOfRequest = false
    let canonicalOfRequest = ""
    if (pendingDecision.pendingActive && request.requestID !== canonicalID) {
      canonicalOfRequest = await this.canonical(request.requestID)
      hasCanonicalOfRequest = true
    }
    const beforePlan = backend.workspaceLifecycleBeforeCleanup({
      requestID: request.requestID,
      pendingActive: pendingDecision.pendingActive,
      pending: pending ?? null,
      canonicalID,
      hasCanonicalOfRequest,
      canonicalOfRequest,
    })
    raise(beforePlan)
    if (beforePlan.kind === "new") {
      const entry = backend.workspaceLifecycleDiscardRecord({
        requestID: request.requestID,
        expectedProfileID: request.expectedProfileID,
        expectedRevision: request.expectedRevision,
        status: "pending",
        createdAt: Date.now(),
        completedAt: null,
      })
      await this.options.storage.transaction(async txn => {
        await txn.put(WORKSPACE_DISCARD_PREFIX + request.requestID, entry satisfies WorkspaceDiscardRecord)
        await txn.put(PENDING, request.requestID)
      })
    } else if (beforePlan.kind === "alias" && beforePlan.alias) {
      const alias = beforePlan.alias
      await this.options.storage.transaction(async txn => {
        await txn.put(WORKSPACE_DISCARD_ALIAS_PREFIX + request.requestID, alias satisfies WorkspaceDiscardAliasRecord)
        await txn.delete(WORKSPACE_DISCARD_PREFIX + request.requestID)
      })
    }
  }
  private async completeDiscard(request: DiscardRequest, canonicalID: string): Promise<Response> {
    const saved = await this.discard(canonicalID)
    const savedCheck = backend.workspaceLifecycleDiscardSavedCheck(saved !== undefined, saved ?? null)
    raise(savedCheck)
    if (!saved) throw new LifecycleError(savedCheck.code, savedCheck.status)
    const completedAt = Date.now()
    const completion = backend.workspaceLifecycleDiscardCompletion({
      saved,
      requestID: request.requestID,
      completedAt,
      profileID: crypto.randomUUID(),
    })
    raise(completion)
    await this.options.storage.transaction(async txn => {
      const pendingValue = await txn.get(PENDING)
      raise(backend.workspaceLifecyclePendingFence(pendingValue, canonicalID))
      await txn.put(WORKSPACE_DISCARD_PREFIX + canonicalID, completion.complete satisfies WorkspaceDiscardRecord)
      const aliases = await txn.list({ prefix: WORKSPACE_DISCARD_ALIAS_PREFIX })
      const updates: Promise<void>[] = []
      for (const [key, raw] of aliases) {
        const alias = parseWorkspaceDiscardAlias(raw)
        const updated = backend.workspaceLifecycleAliasCompletion({ alias, canonicalID, completedAt })
        if (updated.updated) updates.push(txn.put(key, updated.alias satisfies WorkspaceDiscardAliasRecord))
      }
      await Promise.all(updates)
      await txn.put(WORKSPACE_PROFILE_KEY, completion.successor)
      await txn.delete(PENDING)
    })
    return reply({ discard: completion.responseDiscard, workspace: completion.successor })
  }
  /** Same existing cleanup, with an incarnation fence retained on uncertain I/O. */
  async legacyCleanup(operation: "reset" | "delete"): Promise<Response> {
    return this.options.admission(async () => {
      raise(backend.workspaceLifecycleDiscardPendingGuard(await this.options.storage.get(PENDING) !== undefined))
      const prior = await this.options.storage.get(LEGACY), profile = await this.storedProfile()
      if (prior !== undefined) {
        const parsed = backend.workspaceLifecycleParseLegacy(prior)
        raise(parsed)
        raise(backend.workspaceLifecycleLegacyCheck(operation, profile, parsed.record))
      }
      this.cleanupActive = true
      let response: Response
      try { response = await this.options.cleanupOwned(operation, async () => {
        if (prior === undefined) {
          const intent = backend.workspaceLifecycleLegacyIntent(operation, profile)
          raise(intent)
          await this.options.storage.put(LEGACY, intent.record satisfies LegacyCleanup)
        }
      }, prior !== undefined) } finally { this.cleanupActive = false }
      if (!response.ok) return response
      await this.options.storage.transaction(async txn => { await txn.put(WORKSPACE_PROFILE_KEY, this.successor()); await txn.delete(LEGACY) })
      return response
    }).catch(error => {
      const envelope = backend.workspaceLifecycleLegacyError(errorState(error))
      return reply({ error: envelope.error, code: envelope.code }, envelope.status)
    })
  }
  private async readDiscard(url: URL) {
    const queryID = url.searchParams.get("requestID")
    let pendingPresent = false
    let pendingValue: unknown = null
    if (queryID === null) {
      const pending = await this.options.storage.get<string>(PENDING)
      pendingPresent = pending !== undefined
      pendingValue = pending ?? null
    }
    const plan = backend.workspaceLifecycleDiscardGetPlan({
      queryPresent: queryID !== null,
      queryID: queryID ?? "",
      pendingPresent,
      pendingValue,
    })
    raise(plan)
    const selected = plan.hasSelection ? await this.discard(plan.selection) ?? null : null
    return reply({ discard: selected })
  }
  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url)
      const route = backend.workspaceLifecycleRoute(url.pathname, request.method)
      if (route.kind === "profile_get") return reply({ workspace: await this.profile() })
      if (route.kind === "profile_put") return await this.update(JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(request.body, 4096))))
      if (route.kind === "discard_get") return await this.readDiscard(url)
      if (route.kind === "discard_post") return await this.applyDiscard(JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(request.body, 4096))))
      if (route.kind === "method_not_allowed") return new Response(route.message, { status: route.status, headers: { allow: route.allow } })
      return reply({ error: route.jsonError }, route.status)
    } catch (error) {
      const envelope = backend.workspaceLifecycleFetchError(errorState(error))
      return reply({ error: envelope.error, code: envelope.code }, envelope.status)
    }
  }
}