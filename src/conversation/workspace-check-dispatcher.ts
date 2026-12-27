import { workspaceCheckDispatcherBackend as backend } from "../blood/api-workspace-check-dispatcher"
import type { ConversationWorkspaceChecks, WorkspaceCheckTurnOwner } from "./workspace-checks"
import { readWorkspaceCheckBytes } from "./workspace-checks"
import type { CheckPersistence } from "./workspace-check-ports"
import type { SlackTarget } from "../state"
import { OperatorNativeCheckGrantDenied } from "./native-check-grants"
import { archiveMetadata } from "../archive-metadata"
import { encryptBytes } from "../archive-crypto"
import { sameOwner, type NativeExecutionSample, type NativeExecutionUsage } from "./native-execution-usage"
import { parseWorkspaceCheckArgv, parseWorkspaceCheckRequest, workspaceCheckObservation, workspaceCheckUnknownObservation, workspaceCheckRequestFrom, WorkspaceCheckValidationError, type WorkspaceCheckIntent, type WorkspaceCheckLocalReceipt, type WorkspaceCheckObservation, type WorkspaceCheckRequest } from "../workspace-check"
import type { BrowserWorkspaceCheckRequest } from "../workspace-check-request"
import { CheckError } from "./workspace-check-source"
import { WorkspaceRepositoryValidationError } from "../workspace-repository"
import {
  parseWorkspaceCheckCollectorClaim, parseWorkspaceCheckCollectorClaimRequest,
  parseWorkspaceCheckCollectorCompletion, parseWorkspaceCheckExecution, WorkspaceCheckDispatchError,
  type WorkspaceCheckExecution, type WorkspaceCheckCollectorClaimRequest,
} from "../workspace-check-dispatch"

const PREFIX = "workspaceCheckExecution:"
const encoder = new TextEncoder()
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })
function replyPlan(plan: { status: number; cacheControl: string; body: string }): Response {
  return Response.json(JSON.parse(plan.body) as unknown, { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}
function requireGate(gate: { ok: boolean; code: string; status: number }): void {
  if (!gate.ok) throw new WorkspaceCheckDispatcherError(gate.code, gate.status)
}
function validateCompletionLog(receipt: WorkspaceCheckLocalReceipt, name: "stdout" | "stderr", captured: Uint8Array) {
  const lengthGate = backend.workspaceCheckDispatcherLogLengthGate({ receipt, name, capturedBytes: captured.length })
  if (!lengthGate.ok) return lengthGate
  return digest(captured).then(hash => backend.workspaceCheckDispatcherLogDigestGate({ receipt, name, sha256: hash }))
}
function earlier(current: number | undefined, next: number): number {
  return current === undefined ? next : Math.min(current, next)
}
function routeEarlyResponse(route: { kind: string; code: string; status: number; body: string; allow: string }): Response | undefined {
  if (route.kind === "not_found") throw new WorkspaceCheckDispatcherError(route.code, route.status)
  if (route.kind === "method") return new Response(route.body, { status: route.status, headers: { allow: route.allow } })
  return undefined
}
function collectorErrorPlan(error: unknown) {
  const kind = error instanceof WorkspaceCheckDispatcherError ? "dispatch" : error instanceof WorkspaceCheckDispatchError || error instanceof WorkspaceCheckValidationError || error instanceof SyntaxError ? "client" : "unavailable"
  return backend.workspaceCheckDispatcherCollectorError({ kind, code: error instanceof WorkspaceCheckDispatcherError ? error.code : "", status: error instanceof WorkspaceCheckDispatcherError ? error.status : 0 })
}
export class WorkspaceCheckDispatcherError extends Error { constructor(readonly code: string, readonly status = 409) { super(code) } }
async function digest(value: string | Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)))].map(byte => byte.toString(16).padStart(2, "0")).join("")
}
function bytes(value: string): Uint8Array { return Uint8Array.from(atob(value), char => char.charCodeAt(0)) }
async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new WorkspaceCheckDispatcherError("CHECK_STORAGE_TIMEOUT", 503)), 30_000) })]) }
  finally { if (timer) clearTimeout(timer) }
}
export async function workspaceCheckRequestID(key: string, eventID: string): Promise<string> {
  const hash = await digest(key + "\0" + eventID)
  return backend.workspaceCheckDispatcherRequestId({ hash })
}
interface Options {
  storage: CheckPersistence["storage"]
  id: string
  key(): string
  checks: ConversationWorkspaceChecks
  turnCommand?(owner: WorkspaceCheckTurnOwner, requestID: string, binding: WorkspaceCheckIntent["binding"]): Promise<string[]>
  bucket: CheckPersistence["bucket"]
  checkpoints: CheckPersistence["checkpoints"]
  admission<T>(operation: () => Promise<T>): Promise<T>
  config(): NativeCollectorConfig
  offlineSetupPin?(): { imageID: string; platform: "linux/amd64" | "linux/arm64" } | undefined
  offlineSetupReport?(request: Request): Promise<Response>
  projectSetup?: { create(request: Request): Promise<Response>; report(request: Request): Promise<Response>; approvalSHA256(): string | undefined }
  usage?: Pick<NativeExecutionUsage, "record">
  register(): Promise<void>
  schedule(at: number): Promise<void>
  notify(target: SlackTarget, text: string): Promise<boolean>
}

/** Separate authorization/attempt/outbox state; exported intents never become run receipts. */
export class ConversationWorkspaceCheckDispatcher {
  private readonly completions = new EventTarget()
  constructor(private readonly options: Options) {}
  offlineSetupPin(): { imageID: string; platform: "linux/amd64" | "linux/arm64" } | undefined {
    const pin = this.options.offlineSetupPin?.()
    return pin ? { imageID: pin.imageID, platform: pin.platform } : undefined
  }
  private key(id: string): string { return PREFIX + id }
  reportOfflineSetup(request: Request): Promise<Response> {
    return this.options.offlineSetupReport?.(request) ?? Promise.resolve(replyPlan(backend.workspaceCheckDispatcherRouteNotFoundReply()))
  }
  createProjectSetup(request: Request): Promise<Response> {
    return this.options.projectSetup?.create(request) ?? Promise.resolve(replyPlan(backend.workspaceCheckDispatcherRouteNotFoundReply()))
  }
  reportProjectSetup(request: Request): Promise<Response> {
    return this.options.projectSetup?.report(request) ?? Promise.resolve(replyPlan(backend.workspaceCheckDispatcherRouteNotFoundReply()))
  }
  projectSetupApprovalSHA256(): string | undefined { return this.options.projectSetup?.approvalSHA256() }
  private parseStoredExecution(key: string, value: unknown): WorkspaceCheckExecution {
    const row = parseWorkspaceCheckExecution(value)
    if (key !== this.key(row.requestID)) throw new WorkspaceCheckDispatcherError("CHECK_REQUEST_CONFLICT")
    return row
  }
  private async rows(): Promise<WorkspaceCheckExecution[]> {
    return [...(await this.options.storage.list({ prefix: PREFIX, limit: 11 })).entries()].map(([key, value]) => this.parseStoredExecution(key, value))
  }
  async get(id: string): Promise<WorkspaceCheckExecution | undefined> {
    const key = this.key(id), value = await this.options.storage.get(key)
    return value === undefined ? undefined : this.parseStoredExecution(key, value)
  }
  async turnObservation(turnID: string, usage?: NativeExecutionUsage) {
    const binding = await usage?.getRequestBinding(turnID)
    if (!binding) return undefined
    const owner = await this.options.checks.turnOwner(binding.requestID)
    if (!owner || !sameOwner(owner, binding.owner)) return undefined
    return this.observation(binding.requestID)
  }
  /** Read only validated executions. Reconciliation proves cleanup, never an exit. */
  async observation(requestID: string): Promise<WorkspaceCheckObservation | undefined> {
    const row = await this.get(requestID)
    if (!row) return undefined
    if (row.receipt) return workspaceCheckObservation(row.receipt)
    if (row.status !== "claimed" || row.cleanupReconciledAt === null) return undefined
    const intent = await this.options.checks.get(requestID)
    if (intent?.requestID !== requestID || intent.status !== "exported") return undefined
    return workspaceCheckUnknownObservation(intent)
  }
  async hasUnresolved(): Promise<boolean> {
    return backend.workspaceCheckDispatcherHasUnresolved({ rows: await this.rows() })
  }

  /** The stored execution is authoritative across evictions. A local wake avoids polling while this host is alive. */
  async waitForCompletion(requestID: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const listener = new AbortController()
    const stop = () => listener.abort()
    signal?.addEventListener("abort", stop, { once: true })
    const ready = new Promise<void>(resolve => {
      this.completions.addEventListener(requestID, () => resolve(), { once: true, signal: listener.signal })
      listener.signal.addEventListener("abort", () => resolve(), { once: true })
    })
    const timer = setTimeout(() => listener.abort(), 25_000)
    try {
      const current = await this.get(requestID)
      if (!backend.workspaceCheckDispatcherCompletedStatus({ present: current !== undefined, row: current ?? null })) await ready
      signal?.throwIfAborted()
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
      listener.abort()
    }
  }

  /** Queue an already exported request supplied by a trusted host integration. */
  async enqueueExported(requestValue: WorkspaceCheckRequest, target: SlackTarget | null = null, signal?: AbortSignal): Promise<WorkspaceCheckExecution> {
    signal?.throwIfAborted()
    const request = parseWorkspaceCheckRequest(requestValue)
    return this.enqueueVerifiedExported(request, target, signal)
  }

  private async enqueueVerifiedExported(request: WorkspaceCheckRequest, target: SlackTarget | null, signal?: AbortSignal): Promise<WorkspaceCheckExecution> {
    return this.options.admission(async () => {
      signal?.throwIfAborted()
      const intent = await this.options.checks.get(request.requestID)
      signal?.throwIfAborted()
      const config = this.options.config()
      const gate = backend.workspaceCheckDispatcherExportedGate({ intent: intent ?? null, request, config: { imageID: config.imageID, timeoutMs: config.timeoutMs } })
      requireGate(gate)
      const activeIntent = intent as WorkspaceCheckIntent
      await this.authorizeTurn(activeIntent)
      signal?.throwIfAborted()
      // Register discovery before the row becomes claimable by the external runner.
      await this.options.register()
      signal?.throwIfAborted()
      const prior = await this.get(request.requestID)
      if (prior) {
        await this.recordUsage(activeIntent, { state: "pending" })
        const verify = backend.workspaceCheckDispatcherVerifyPriorExecution({ prior, intent, request, target })
        requireGate(verify)
        return prior
      }
      const row = parseWorkspaceCheckExecution({ schemaVersion: 1, requestID: request.requestID, status: "queued", queuedAt: Date.now(), target,
        attempt: null, receipt: null, completedAt: null, completionSHA256: null, cleanupReconciledAt: null, logs: null,
        notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 }, machineIdentitySHA256: config.machineIdentitySHA256 ?? null,
        machinePlatform: config.machineIdentitySHA256 ? config.platform : null })
      // The admission lock keeps collectors from claiming the row until both are durable.
      await this.recordUsage(activeIntent, { state: "pending" })
      signal?.throwIfAborted()
      await this.options.storage.put(this.key(request.requestID), row)
      return row
    })
  }

  private async authorizeTurn(intent: WorkspaceCheckIntent) {
    const binding = backend.workspaceCheckDispatcherTurnBindingPlan({ row: intent })
    if (binding.required && !await this.options.checks.currentBindingMatches(intent.binding)) requireGate(binding.gate)
    const owner = await this.options.checks.turnOwner(intent.requestID)
    if (!owner) return
    await this.options.checks.assertTurnOwner(owner, intent.binding)
    let allowed: string[] | undefined
    try { allowed = await this.options.turnCommand?.(owner, intent.requestID, intent.binding) }
    catch (error) {
      if (error instanceof OperatorNativeCheckGrantDenied) {
        requireGate(backend.workspaceCheckDispatcherTurnAllowedGate({ intent, allowed: null }))
      }
      throw error
    }
    const gate = backend.workspaceCheckDispatcherTurnAllowedGate({ intent, allowed: allowed ?? null })
    requireGate(gate)
  }

  private async claimIntent(id: string) {
    const intent = await this.options.checks.get(id)
    const gate = backend.workspaceCheckDispatcherClaimIntentGate({ present: intent !== undefined, intent: intent ?? null })
    requireGate(gate)
    await this.authorizeTurn(intent as WorkspaceCheckIntent)
    return intent as WorkspaceCheckIntent
  }

  private async claimQueuedIntent(id: string): Promise<WorkspaceCheckIntent | undefined> {
    try { return await this.claimIntent(id) }
    catch (error) {
      if (!(error instanceof WorkspaceCheckDispatcherError) || !backend.workspaceCheckDispatcherClaimRecoverable({ code: error.code })) throw error
      await this.recordQueuedNotStarted(await this.get(id))
      await this.options.storage.delete(this.key(id))
      return undefined
    }
  }

  async queue(
    argvValue: string[], target: SlackTarget, eventID: string | undefined, checkTarget?: WorkspaceCheckRequest["target"],
  ): Promise<string> {
    const argv = parseWorkspaceCheckArgv(argvValue), { imageID, timeoutMs } = this.options.config()
    const eventGate = backend.workspaceCheckDispatcherQueueEventGate({ present: eventID !== undefined && eventID !== null, eventID: eventID ?? "" })
    requireGate(eventGate)
    const requestID = await workspaceCheckRequestID(this.options.key(), eventID as string)
    const intent = await this.ensureQueueSource({ requestID, argv, imageID, timeoutMs, ...(checkTarget ? { target: checkTarget } : {}) })
    const execution = await this.enqueueVerifiedExported(workspaceCheckRequestFrom(intent), target)
    return backend.workspaceCheckDispatcherQueueReply({ requestID: execution.requestID, status: execution.status, checkTarget: checkTarget ?? null })
  }

  private matchesBrowserRequest(prior: WorkspaceCheckIntent, input: BrowserWorkspaceCheckRequest, argv: string[]): boolean {
    return prior.target === undefined && prior.binding.bindingID === input.bindingID && prior.commitOID === input.commit &&
      JSON.stringify(prior.argv) === JSON.stringify(argv) && (prior.source === null || prior.source.treeOID === input.tree)
  }

  private async pinnedBrowserRevision(input: BrowserWorkspaceCheckRequest) {
    const revision = await this.currentRevision()
    if (revision.binding.bindingID !== input.bindingID || revision.commit !== input.commit || revision.tree !== input.tree) {
      throw new WorkspaceCheckDispatcherError("WORKSPACE_CHECK_REVISION_STALE", 409)
    }
    return { binding: revision.binding, commit: revision.commit }
  }

  /** Browser checks add only argv and an idempotency key to the shared queue path. */
  async queueBrowserCheck(input: BrowserWorkspaceCheckRequest): Promise<{ intent: WorkspaceCheckIntent; execution: WorkspaceCheckExecution; replayed: boolean }> {
    const argv = parseWorkspaceCheckArgv(input.argv)
    const requestID = await workspaceCheckRequestID(this.options.key(), `browser:${input.idempotencyKey}`)
    const prior = await this.options.checks.get(requestID)
    if (prior && !this.matchesBrowserRequest(prior, input, argv)) {
      throw new WorkspaceCheckDispatcherError("CHECK_REQUEST_CONFLICT")
    }
    if (prior) {
      const existing = await this.get(requestID)
      if (existing) {
        requireGate(backend.workspaceCheckDispatcherVerifyPriorExecution({ prior: existing, intent: prior, request: workspaceCheckRequestFrom(prior), target: null }))
        return { intent: prior, execution: existing, replayed: true }
      }
    }
    const config = this.collectorConfig()
    const selected = prior ? undefined : await this.pinnedBrowserRevision(input)
    try {
      const intent = await this.ensureQueueSource({ requestID, argv, imageID: config.imageID, timeoutMs: config.timeoutMs }, selected)
      const execution = await this.enqueueVerifiedExported(workspaceCheckRequestFrom(intent), null)
      return { intent, execution, replayed: Boolean(prior) }
    } catch (error) {
      if (error instanceof CheckError) throw new WorkspaceCheckDispatcherError(error.code, error.status)
      throw error
    }
  }

  private collectorConfig() {
    try { return this.options.config() } catch { throw new WorkspaceCheckDispatcherError("CHECK_COLLECTOR_UNAVAILABLE", 503) }
  }

  private async currentRevision(): Promise<{ binding: WorkspaceCheckIntent["binding"]; commit: string; tree: string }> {
    try { return await this.options.checks.currentHead() } catch (error) {
      if (error instanceof CheckError) throw new WorkspaceCheckDispatcherError(error.code, error.status)
      if (error instanceof WorkspaceRepositoryValidationError) throw new WorkspaceCheckDispatcherError("WORKSPACE_CHECK_REQUIRES_BOUND_REPOSITORY", 409)
      throw error
    }
  }

  private async ensureQueueSource(input: Omit<WorkspaceCheckRequest, "expectedBindingID" | "commitOID">, selectedInput?: { binding: WorkspaceCheckIntent["binding"]; commit: string }): Promise<WorkspaceCheckIntent> {
    const prior = await this.options.checks.get(input.requestID)
    const selected = prior ? { binding: prior.binding, commit: prior.commitOID } : selectedInput ?? await this.options.checks.currentHead(input.target)
    const request = { ...input, expectedBindingID: selected.binding.bindingID, commitOID: selected.commit }
    const sourcePlan = backend.workspaceCheckDispatcherQueueSourcePlan({ priorPresent: prior !== undefined, prior: prior ?? null, request })
    requireGate(sourcePlan.gate)
    if (sourcePlan.action === "reuse") return prior as WorkspaceCheckIntent
    const exported = await this.options.checks.create(request)
    const exportGate = backend.workspaceCheckDispatcherExportResultGate({ ok: exported.ok, status: exported.status })
    requireGate(exportGate)
    const intent = await this.options.checks.get(input.requestID)
    const intentGate = backend.workspaceCheckDispatcherExportedIntentGate({ present: intent !== undefined, intent: intent ?? null })
    requireGate(intentGate)
    return intent as WorkspaceCheckIntent
  }

  async status(): Promise<string> {
    return backend.workspaceCheckDispatcherStatusText({ rows: await this.rows() })
  }

  private async claim(request: WorkspaceCheckCollectorClaimRequest): Promise<unknown> {
    const config = this.options.config()
    const collectorGate = backend.workspaceCheckDispatcherCollectorGate({ collectorID: request.collectorID, expectedCollectorID: config.collectorID })
    requireGate(collectorGate)
    return this.options.admission(async () => {
      const rows = await this.rows()
      const priorIndex = backend.workspaceCheckDispatcherClaimPriorIndex({ rows, collectorID: request.collectorID, claimRequestID: request.claimRequestID }).index
      let row: WorkspaceCheckExecution
      let intent: WorkspaceCheckIntent | undefined
      if (priorIndex >= 0) {
        row = rows[priorIndex] as WorkspaceCheckExecution
        intent = await this.claimIntent(row.requestID)
      } else {
        const imageGate = backend.workspaceCheckDispatcherCollectorImageGate({ imageID: request.imageID, expectedImageID: config.imageID })
        requireGate(imageGate)
        const unresolvedGate = backend.workspaceCheckDispatcherAttemptUnresolvedGate({ rows })
        requireGate(unresolvedGate)
        let next: WorkspaceCheckExecution | undefined
        const ordered = backend.workspaceCheckDispatcherQueuedOrder({ rows }).requestIDs
        for (const requestID of ordered) {
          const queued = rows.find(candidate => candidate.requestID === requestID) as WorkspaceCheckExecution | undefined
          const candidate = await this.claimQueuedIntent(requestID)
          if (backend.workspaceCheckDispatcherCandidateMatches({ present: candidate !== undefined, candidate: candidate ?? null, imageID: request.imageID })) {
            next = queued
            intent = candidate
            break
          }
        }
        if (!next) return null
        row = backend.workspaceCheckDispatcherClaimedRow({ row: next, attemptID: crypto.randomUUID(), collectorID: request.collectorID,
          claimRequestID: request.claimRequestID, claimedAt: Date.now() }) as WorkspaceCheckExecution
        // Persist before releasing an execution authorization to an external host.
        await this.options.storage.put(this.key(row.requestID), row)
      }
      const intentGate = backend.workspaceCheckDispatcherSourcePresentGate({ present: intent !== undefined })
      requireGate(intentGate)
      return parseWorkspaceCheckCollectorClaim({ ...request, attemptID: row.attempt?.attemptID ?? "", conversationKey: this.options.key(), workspaceCheck: intent })
    })
  }

  private async attempt(id: string): Promise<WorkspaceCheckExecution> {
    const rows = await this.rows()
    const found = backend.workspaceCheckDispatcherAttemptFind({ rows, attemptID: id })
    if (!found.found) requireGate(found.gate)
    const row = rows[found.index] as WorkspaceCheckExecution
    const collectorGate = backend.workspaceCheckDispatcherAttemptCollectorGate({ row, collectorID: this.options.config().collectorID })
    requireGate(collectorGate)
    return row
  }

  private async complete(value: unknown, id: string): Promise<WorkspaceCheckExecution> {
    const completion = parseWorkspaceCheckCollectorCompletion(value)
    const completionSHA256 = await digest(JSON.stringify(completion))
    return this.options.admission(async () => {
      const row = await this.attempt(id), intent = await this.options.checks.get(row.requestID)
      const attemptGate = backend.workspaceCheckDispatcherCompletionAttemptGate({ completion, row, id })
      requireGate(attemptGate)
      const state = backend.workspaceCheckDispatcherCompletionState({ row, completionSHA256 })
      requireGate(state.gate)
      if (state.action === "replay") {
        await this.recordReceiptUsage(row)
        // Republish a missing wake safely; this never re-authorizes Docker execution.
        if (state.reschedule) await this.options.schedule(Date.now())
        return row
      }
      const receipt = completion.receipt
      const expectedPlatform = row.machinePlatform ?? this.options.config().platform
      const receiptGate = backend.workspaceCheckDispatcherReceiptGate({ receipt, intent: intent ?? null, row, platform: expectedPlatform, now: Date.now() })
      requireGate(receiptGate)
      const evidenceGate = backend.workspaceCheckDispatcherMachineEvidenceGate({ row, receipt })
      requireGate(evidenceGate)
      requireGate(await validateCompletionLog(receipt, "stdout", bytes(completion.logs.stdoutBase64)))
      requireGate(await validateCompletionLog(receipt, "stderr", bytes(completion.logs.stderrBase64)))
      const key = await this.options.checkpoints.cryptoKey()
      if (!key) requireGate(backend.workspaceCheckDispatcherEncryptionGate({ keyPresent: false }))
      const logJSON = JSON.stringify(completion.logs), logsSHA256 = await digest(logJSON)
      const logKey = backend.workspaceCheckDispatcherLogKey({ id: this.options.id, requestID: row.requestID, attemptID: id })
      const existing = await bounded(this.options.bucket.get(logKey))
      if (existing) {
        const metadataGate = backend.workspaceCheckDispatcherExistingLogGate({ metadata: existing.customMetadata ?? null, size: existing.size, completionSHA256 })
        if (!metadataGate.ok) {
          try { void existing.body.cancel().catch(() => {}) } catch {}
        }
        requireGate(metadataGate)
        const clear = await this.options.checkpoints.decryptBody(existing.body, true, existing.customMetadata)
        const clearDigest = await digest(await readWorkspaceCheckBytes(clear, 180_000))
        const digestGate = backend.workspaceCheckDispatcherExistingLogDigestGate({ actual: clearDigest, expected: logsSHA256 })
        requireGate(digestGate)
      } else {
        const cipher = await encryptBytes(encoder.encode(logJSON), key as CryptoKey)
        await bounded(this.options.bucket.put(logKey, cipher, { customMetadata: archiveMetadata({ encrypted: "1", kind: "workspace-check-logs", completionSHA256 }, await this.options.checkpoints.keyId()) }))
      }
      const completedAt = Date.now()
      const nextAttemptAt = Date.now()
      const next = backend.workspaceCheckDispatcherCompletedRow({ row, receipt, completedAt, completionSHA256, logsKey: logKey, logsSHA256, nextAttemptAt }) as WorkspaceCheckExecution
      await this.options.storage.transaction(async txn => {
        await txn.put(this.key(row.requestID), next)
        if (next.target) await this.options.schedule(Date.now())
      })
      await this.recordReceiptUsage(next)
      this.completions.dispatchEvent(new Event(row.requestID))
      return next
    })
  }

  private async recordUsage(intent: WorkspaceCheckIntent, sample: NativeExecutionSample): Promise<void> {
    const owner = await this.options.checks.turnOwner(intent.requestID)
    if (owner) await this.options.usage?.record(owner, intent.requestID, sample)
  }

  private async recordQueuedNotStarted(row: WorkspaceCheckExecution | undefined): Promise<void> {
    if (!row) return
    if (!backend.workspaceCheckDispatcherMachinePinned({ row })) return
    const intent = await this.options.checks.get(row.requestID)
    if (!intent) return
    await this.recordUsage(intent, { state: "not_started" })
  }

  private async recordReceiptUsage(row: WorkspaceCheckExecution): Promise<void> {
    const sample = backend.workspaceCheckDispatcherReceiptUsageSample({ row })
    if (!sample) return
    const intent = await this.options.checks.get(row.requestID)
    if (intent) await this.recordUsage(intent, sample)
  }

  private async reconcile(value: unknown, id: string): Promise<WorkspaceCheckExecution> {
    if (!backend.workspaceCheckDispatcherReconcileBodyValid({ value: value ?? null, id })) throw new WorkspaceCheckDispatchError()
    const raw = value as { collectorID: string; claimRequestID: string }
    return this.options.admission(async () => {
      const row = await this.attempt(id)
      const attemptGate = backend.workspaceCheckDispatcherReconcileAttemptGate({ row, collectorID: raw.collectorID, claimRequestID: raw.claimRequestID })
      requireGate(attemptGate)
      const state = backend.workspaceCheckDispatcherReconcileStatePlan({ row })
      requireGate(state.gate)
      const cleanupReconciledAt = state.cleanupReconciledAt ?? Date.now()
      const next = backend.workspaceCheckDispatcherReconciledRow({ row, cleanupReconciledAt }) as WorkspaceCheckExecution
      await this.options.storage.put(this.key(row.requestID), next)
      return next
    })
  }

  /** Collector-only routes, reached only after the entrypoint's separate capability check. */
  async fetch(request: Request): Promise<Response> {
    try {
      const route = backend.workspaceCheckDispatcherRoute({ pathname: new URL(request.url).pathname, method: request.method })
      const early = routeEarlyResponse(route)
      if (early) return early
      if (route.kind === "pending") {
        const rows = await this.rows()
        const indices = backend.workspaceCheckDispatcherPendingIndices({ rows }).indices
        const pending = await Promise.all(indices.map(async index => {
          const row = rows[index] as WorkspaceCheckExecution
          const intent = await this.options.checks.get(row.requestID)
          const gate = backend.workspaceCheckDispatcherSourcePresentGate({ present: intent !== undefined })
          requireGate(gate)
          return backend.workspaceCheckDispatcherPendingItem({ conversationKey: this.options.key(), row, intent: intent as WorkspaceCheckIntent })
        }))
        return response({ pending })
      }
      if (route.kind === "claim") return response({ claim: await this.claim(parseWorkspaceCheckCollectorClaimRequest(await request.json())) })
      const id = route.id, operation = route.operation
      if (operation === "complete" || operation === "reconcile") {
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readWorkspaceCheckBytes(request.body, 200_000)))
        return response({ execution: operation === "complete" ? await this.complete(value, id) : await this.reconcile(value, id) })
      }
      return await this.readAttempt(id, operation, route.source)
    } catch (error) {
      return replyPlan(collectorErrorPlan(error))
    }
  }

  private async readAttempt(id: string, operation: string, source: boolean) {
    const row = await this.attempt(id)
    if (source) await this.claimIntent(row.requestID)
    return this.options.checks.fetch(new Request("https://conversation/workspace/checks/" + row.requestID + "/" + operation))
  }

  /** Delivery outbox retries do not re-enter claim, export or execution. */
  async notify(): Promise<{ rescheduleAt: number } | undefined> {
    let earliest: number | undefined
    for (const saved of await this.rows()) {
      const rowPlan = backend.workspaceCheckDispatcherNotifyRowGate({ row: saved })
      if (!rowPlan.eligible) continue
      if (backend.workspaceCheckDispatcherNotifyLater({ nextAttemptAt: rowPlan.nextAttemptAt, now: Date.now() })) {
        earliest = earlier(earliest, rowPlan.nextAttemptAt)
        continue
      }
      const selected = await this.options.admission(async () => {
        const current = await this.get(saved.requestID)
        if (current?.notification.status !== "pending") return undefined
        const attemptPlan = backend.workspaceCheckDispatcherNotifyNextAttempt({ row: current, now: Date.now() })
        const next = parseWorkspaceCheckExecution({ ...current, notification: { ...current.notification,
          attempts: attemptPlan.attempts, nextAttemptAt: attemptPlan.nextAttemptAt } })
        await this.options.storage.put(this.key(next.requestID), next)
        return next
      })
      if (!selected) continue
      const message = backend.workspaceCheckDispatcherNotifyMessage({ row: selected })
      if (!message.eligible) continue
      let sent = false
      try { sent = await this.options.notify(selected.target as SlackTarget, message.text) } catch {}
      if (sent) await this.options.admission(async () => {
        const current = await this.get(selected.requestID)
        const delivery = backend.workspaceCheckDispatcherNotifyDeliveryPlan({ currentPresent: current !== undefined, current: current ?? null, selectedCompletionSHA256: selected.completionSHA256 })
        if (delivery.update && current) await this.options.storage.put(this.key(current.requestID), delivery.row)
      })
      else earliest = earlier(earliest, selected.notification.nextAttemptAt)
    }
    const result = backend.workspaceCheckDispatcherNotifyResult({ present: earliest !== undefined, earliest: earliest ?? 0 })
    return result.hasReschedule ? { rescheduleAt: result.rescheduleAt } : undefined
  }

  async clear(): Promise<void> { for (const key of (await this.options.storage.list({ prefix: PREFIX })).keys()) await this.options.storage.delete(key) }
}

export type NativeCollectorConfig = { collectorID: string; imageID: string; timeoutMs: number; platform: "linux/amd64" | "linux/arm64"; machineIdentitySHA256?: string }
