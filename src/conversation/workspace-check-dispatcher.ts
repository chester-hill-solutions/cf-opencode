import type { ConversationWorkspaceChecks, WorkspaceCheckTurnOwner } from "./workspace-checks"
import { readWorkspaceCheckBytes } from "./workspace-checks"
import type { CheckPersistence } from "./workspace-check-ports"
import type { SlackTarget } from "../state"
import { OperatorNativeCheckGrantDenied } from "./native-check-grants"
import { archiveMetadata } from "../archive-metadata"
import { encryptBytes } from "../archive-crypto"
import { sameOwner, type NativeExecutionSample, type NativeExecutionUsage } from "./native-execution-usage"
import { parseWorkspaceCheckArgv, parseWorkspaceCheckRequest, sameWorkspaceCheckRequest, workspaceCheckObservation, workspaceCheckUnknownObservation, workspaceCheckRequestFrom, WorkspaceCheckValidationError, type WorkspaceCheckIntent, type WorkspaceCheckLocalReceipt, type WorkspaceCheckObservation, type WorkspaceCheckRequest } from "../workspace-check"
import type { BrowserWorkspaceCheckRequest } from "../workspace-check-request"
import { CheckError } from "./workspace-check-source"
import { WorkspaceRepositoryValidationError } from "../workspace-repository"
import {
  CHECK_UUID, parseWorkspaceCheckCollectorClaim, parseWorkspaceCheckCollectorClaimRequest,
  parseWorkspaceCheckCollectorCompletion, parseWorkspaceCheckExecution, WorkspaceCheckDispatchError,
  type WorkspaceCheckExecution, type WorkspaceCheckCollectorClaimRequest,
} from "../workspace-check-dispatch"
import { isWorkspaceProjectSetupArgv } from "../workspace-project-setup-report"

const PREFIX = "workspaceCheckExecution:"
const encoder = new TextEncoder()
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })
function checkNotification(receipt: WorkspaceCheckLocalReceipt, cleanedUp: boolean): string {
  const { request, outcome, freshness } = receipt
  const label = request.target === "bound_base" ? "Recorded base commit" : "Commit"
  return `Check ${request.requestID}: ${outcome}. ${label} ${request.commitOID.slice(0, 12)}. Cleanup ${cleanedUp ? "confirmed" : "UNKNOWN"}. Revision freshness after check: ${freshness.after}. Committed tree only. Working edits and test or configuration behavior remain unverified.`
}
function receiptUsageSample(row: WorkspaceCheckExecution): NativeExecutionSample | undefined {
  const receipt = row.receipt, evidence = receipt?.machineExecution
  if (!receipt || !evidence || !machineUsagePinMatches(row, receipt, evidence)) return undefined
  if (evidence.state === "not_started") return { state: "not_started" }
  const { startedAt, stoppedAt, receiptSHA256, machineIdentitySHA256 } = evidence
  if (startedAt < receipt.startedAt - 1000 || stoppedAt > receipt.finishedAt + 1000) return undefined
  return { state: "measured", startedAt, stoppedAt, machineIdentitySHA256, receiptSHA256 }
}
function machineUsagePinMatches(row: WorkspaceCheckExecution, receipt: NonNullable<WorkspaceCheckExecution["receipt"]>, evidence: NonNullable<WorkspaceCheckExecution["receipt"]>["machineExecution"]): boolean {
  return Boolean(evidence && row.machineIdentitySHA256 && row.machinePlatform && evidence.machineIdentitySHA256 === row.machineIdentitySHA256 && receipt.platform === row.machinePlatform)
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
function unresolved(execution: WorkspaceCheckExecution): boolean {
  return execution.cleanupReconciledAt === null && (execution.status === "claimed" || execution.receipt?.cleanupConfirmed === false)
}
function matchesExportedRequest(intent: WorkspaceCheckIntent | undefined, request: WorkspaceCheckRequest, config: ReturnType<Options["config"]>): intent is WorkspaceCheckIntent {
  return Boolean(intent && intent.status === "exported" && intent.source && sameWorkspaceCheckRequest(intent, request) &&
    !isWorkspaceProjectSetupArgv(intent.argv) && intent.binding.bindingID === request.expectedBindingID && request.imageID === config.imageID && request.timeoutMs === config.timeoutMs)
}
function verifyPriorExecution(prior: WorkspaceCheckExecution, intent: WorkspaceCheckIntent, request: WorkspaceCheckRequest, target: SlackTarget | null): WorkspaceCheckExecution {
  if (JSON.stringify(prior.target) !== JSON.stringify(target)) throw new WorkspaceCheckDispatcherError("CHECK_TARGET_CONFLICT")
  if (prior.receipt && (!sameWorkspaceCheckRequest(prior.receipt.request, request) ||
    prior.receipt.binding.bindingID !== intent.binding.bindingID || prior.receipt.treeOID !== intent.source?.treeOID ||
    prior.receipt.sourceSHA256 !== intent.source?.sourceSHA256)) throw new WorkspaceCheckDispatcherError("CHECK_REQUEST_CONFLICT")
  return prior
}
type CompletionReceiptInput = { receipt: NonNullable<WorkspaceCheckExecution["receipt"]>; intent: WorkspaceCheckIntent | undefined; row: WorkspaceCheckExecution; platform: string; now: number }
function receiptMatchesIntent(receipt: NonNullable<WorkspaceCheckExecution["receipt"]>, intent: WorkspaceCheckIntent | undefined): boolean {
  return Boolean(intent?.source && sameWorkspaceCheckRequest(receipt.request, intent) && JSON.stringify(receipt.binding) === JSON.stringify(intent.binding) &&
    receipt.treeOID === intent.source.treeOID && receipt.sourceSHA256 === intent.source.sourceSHA256)
}
function receiptWithinAttempt(input: { receipt: NonNullable<WorkspaceCheckExecution["receipt"]>; row: WorkspaceCheckExecution; platform: string; now: number; timeoutMs: number }): boolean {
  const { receipt, row, platform, now, timeoutMs } = input
  const claimedAt = row.attempt?.claimedAt
  return claimedAt !== undefined && receipt.platform === platform && receipt.startedAt >= claimedAt - 60_000 && receipt.finishedAt <= now + 60_000 &&
    receipt.finishedAt - receipt.startedAt <= timeoutMs + 180_000
}
function receiptOutcomeAllowed(receipt: NonNullable<WorkspaceCheckExecution["receipt"]>): boolean {
  return receipt.outcome !== "passed" || receipt.freshness.before === "matched"
}
function completionReceiptMatches(input: CompletionReceiptInput): boolean {
  return Boolean(input.intent && receiptMatchesIntent(input.receipt, input.intent) && receiptWithinAttempt({ ...input, timeoutMs: input.intent.timeoutMs }) && receiptOutcomeAllowed(input.receipt))
}
export function workspaceCheckRequestID(key: string, eventID: string): Promise<string> {
  return digest(`${key}\0${eventID}`).then(hash => `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`)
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
  private parseStoredExecution(key: string, value: unknown): WorkspaceCheckExecution {
    const row = parseWorkspaceCheckExecution(value)
    if (key !== this.key(row.requestID)) throw new WorkspaceCheckDispatcherError("CHECK_REQUEST_CONFLICT")
    return row
  }
  reportOfflineSetup(request: Request): Promise<Response> {
    return this.options.offlineSetupReport?.(request) ?? Promise.resolve(response({ error: "CHECK_ROUTE_NOT_FOUND" }, 404))
  }
  createProjectSetup(request: Request): Promise<Response> {
    return this.options.projectSetup?.create(request) ?? Promise.resolve(response({ error: "CHECK_ROUTE_NOT_FOUND" }, 404))
  }
  reportProjectSetup(request: Request): Promise<Response> {
    return this.options.projectSetup?.report(request) ?? Promise.resolve(response({ error: "CHECK_ROUTE_NOT_FOUND" }, 404))
  }
  projectSetupApprovalSHA256(): string | undefined { return this.options.projectSetup?.approvalSHA256() }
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
  async hasUnresolved(): Promise<boolean> { return (await this.rows()).some(row => row.status === "queued" || unresolved(row) || row.notification.status === "pending") }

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
      if ((await this.get(requestID))?.status !== "completed") await ready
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
      if (!matchesExportedRequest(intent, request, config)) throw new WorkspaceCheckDispatcherError("CHECK_REQUEST_CONFLICT")
      await this.authorizeTurn(intent)
      signal?.throwIfAborted()
      // Register discovery before the row becomes claimable by the external runner.
      await this.options.register()
      signal?.throwIfAborted()
      const prior = await this.get(request.requestID)
      if (prior) {
        await this.recordUsage(intent, { state: "pending" })
        return verifyPriorExecution(prior, intent, request, target)
      }
      const row = parseWorkspaceCheckExecution({ schemaVersion: 1, requestID: request.requestID, status: "queued", queuedAt: Date.now(), target,
        attempt: null, receipt: null, completedAt: null, completionSHA256: null, cleanupReconciledAt: null, logs: null,
        notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 }, machineIdentitySHA256: config.machineIdentitySHA256 ?? null,
        machinePlatform: config.machineIdentitySHA256 ? config.platform : null })
      // The admission lock keeps collectors from claiming the row until both are durable.
      await this.recordUsage(intent, { state: "pending" })
      signal?.throwIfAborted()
      await this.options.storage.put(this.key(request.requestID), row)
      return row
    })
  }

  private async authorizeTurn(intent: WorkspaceCheckIntent) {
    if (intent.target === "bound_base" && !await this.options.checks.currentBindingMatches(intent.binding)) {
      throw new WorkspaceCheckDispatcherError("CHECK_BASE_BINDING_STALE")
    }
    const owner = await this.options.checks.turnOwner(intent.requestID)
    if (!owner) return
    await this.options.checks.assertTurnOwner(owner, intent.binding)
    let allowed: string[] | undefined
    try { allowed = await this.options.turnCommand?.(owner, intent.requestID, intent.binding) }
    catch (error) {
      if (error instanceof OperatorNativeCheckGrantDenied) throw new WorkspaceCheckDispatcherError("CHECK_TURN_GRANT_REVOKED", 403)
      throw error
    }
    if (!allowed || JSON.stringify(allowed) !== JSON.stringify(intent.argv)) throw new WorkspaceCheckDispatcherError("CHECK_TURN_GRANT_REVOKED", 403)
  }

  private async claimIntent(id: string) {
    const intent = await this.options.checks.get(id)
    if (!intent || intent.status !== "exported") throw new WorkspaceCheckDispatcherError("CHECK_SOURCE_UNAVAILABLE", 503)
    await this.authorizeTurn(intent)
    return intent
  }

  private async claimQueuedIntent(id: string): Promise<WorkspaceCheckIntent | undefined> {
    try { return await this.claimIntent(id) }
    catch (error) {
      if (!(error instanceof WorkspaceCheckDispatcherError) || !["CHECK_TURN_GRANT_REVOKED", "CHECK_BASE_BINDING_STALE"].includes(error.code)) throw error
      await this.recordQueuedNotStarted(await this.get(id))
      await this.options.storage.delete(this.key(id))
      return undefined
    }
  }

  async queue(
    argvValue: string[], target: SlackTarget, eventID: string | undefined, checkTarget?: WorkspaceCheckRequest["target"],
  ): Promise<string> {
    const argv = parseWorkspaceCheckArgv(argvValue), { imageID, timeoutMs } = this.options.config()
    if (!eventID || eventID.length > 512) throw new WorkspaceCheckDispatcherError("CHECK_EVENT_ID_REQUIRED", 400)
    const requestID = await workspaceCheckRequestID(this.options.key(), eventID)
    const intent = await this.ensureQueueSource({ requestID, argv, imageID, timeoutMs, ...(checkTarget ? { target: checkTarget } : {}) })
    const execution = await this.enqueueVerifiedExported(workspaceCheckRequestFrom(intent), target)
    const scope = checkTarget === "bound_base" ? "the bound base commit" : "the frozen committed tree"
    return `Check ${execution.requestID} ${execution.status}. This checks ${scope} only. Working edits and test or configuration behavior remain unverified.`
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
        const verified = verifyPriorExecution(existing, prior, workspaceCheckRequestFrom(prior), null)
        return { intent: prior, execution: verified, replayed: true }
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
    if (prior && !sameWorkspaceCheckRequest(prior, request)) throw new WorkspaceCheckDispatcherError("CHECK_REQUEST_CONFLICT")
    if (prior?.status === "exported") return prior
    const exported = await this.options.checks.create(request)
    if (!exported.ok) throw new WorkspaceCheckDispatcherError("CHECK_EXPORT_REFUSED", exported.status)
    const intent = await this.options.checks.get(input.requestID)
    if (!intent || intent.status !== "exported") throw new WorkspaceCheckDispatcherError("CHECK_EXPORT_UNAVAILABLE", 503)
    return intent
  }

  async status(): Promise<string> {
    const rows = await this.rows()
    if (!rows.length) return "No checks have been queued for this conversation."
    return rows.sort((a, b) => b.queuedAt - a.queuedAt).map(row =>
      `Check ${row.requestID}: ${row.receipt?.outcome ?? row.status}${unresolved(row) ? "; cleanup/attempt unresolved" : row.cleanupReconciledAt ? "; absence observed, original result retained" : ""}. Committed tree only; working edits unverified.`).join("\n")
  }

  private async claim(request: WorkspaceCheckCollectorClaimRequest): Promise<unknown> {
    const config = this.options.config()
    if (request.collectorID !== config.collectorID) throw new WorkspaceCheckDispatcherError("CHECK_COLLECTOR_MISMATCH", 403)
    return this.options.admission(async () => {
      const rows = await this.rows()
      const prior = rows.find(row => row.attempt?.collectorID === request.collectorID && row.attempt.claimRequestID === request.claimRequestID)
      let row: WorkspaceCheckExecution
      let intent: WorkspaceCheckIntent | undefined
      if (prior) { row = prior; intent = await this.claimIntent(prior.requestID) }
      else {
        if (request.imageID !== config.imageID) throw new WorkspaceCheckDispatcherError("CHECK_COLLECTOR_MISMATCH", 403)
        if (rows.some(unresolved)) throw new WorkspaceCheckDispatcherError("CHECK_ATTEMPT_UNRESOLVED")
        let next: WorkspaceCheckExecution | undefined
        for (const queued of rows.filter(row => row.status === "queued").sort((a, b) => a.queuedAt - b.queuedAt)) {
          const candidate = await this.claimQueuedIntent(queued.requestID)
          if (candidate?.imageID === request.imageID) { next = queued; intent = candidate; break }
        }
        if (!next) return null
        row = parseWorkspaceCheckExecution({ ...next, status: "claimed", attempt: { attemptID: crypto.randomUUID(), collectorID: request.collectorID,
          claimRequestID: request.claimRequestID, claimedAt: Date.now() } })
        // Persist before releasing an execution authorization to an external host.
        await this.options.storage.put(this.key(row.requestID), row)
      }
      if (!intent) throw new WorkspaceCheckDispatcherError("CHECK_SOURCE_UNAVAILABLE", 503)
      return parseWorkspaceCheckCollectorClaim({ ...request, attemptID: row.attempt!.attemptID, conversationKey: this.options.key(), workspaceCheck: intent })
    })
  }

  private async attempt(id: string): Promise<WorkspaceCheckExecution> {
    const row = (await this.rows()).find(row => row.attempt?.attemptID === id)
    if (!row || row.attempt?.collectorID !== this.options.config().collectorID) throw new WorkspaceCheckDispatcherError("CHECK_ATTEMPT_NOT_FOUND", 404)
    return row
  }

  private async complete(value: unknown, id: string): Promise<WorkspaceCheckExecution> {
    const completion = parseWorkspaceCheckCollectorCompletion(value)
    const completionSHA256 = await digest(JSON.stringify(completion))
    return this.options.admission(async () => {
      const row = await this.attempt(id), intent = await this.options.checks.get(row.requestID)
      if (completion.attemptID !== id || completion.collectorID !== row.attempt!.collectorID || completion.claimRequestID !== row.attempt!.claimRequestID) throw new WorkspaceCheckDispatcherError("CHECK_ATTEMPT_CONFLICT")
      if (row.status === "completed") {
        if (row.completionSHA256 !== completionSHA256) throw new WorkspaceCheckDispatcherError("CHECK_COMPLETION_CONFLICT")
        await this.recordReceiptUsage(row)
        // Republish a missing wake safely; this never re-authorizes Docker execution.
        if (row.notification.status === "pending") await this.options.schedule(Date.now())
        return row
      }
      if (row.cleanupReconciledAt !== null) throw new WorkspaceCheckDispatcherError("CHECK_ATTEMPT_RECONCILED")
      const receipt = completion.receipt
      const expectedPlatform = row.machinePlatform ?? this.options.config().platform
      if (!completionReceiptMatches({ receipt, intent, row, platform: expectedPlatform, now: Date.now() })) throw new WorkspaceCheckDispatcherError("CHECK_RECEIPT_CONFLICT")
      this.validateMachineEvidence(row, receipt)
      for (const name of ["stdout", "stderr"] as const) {
        const captured = bytes(completion.logs[`${name}Base64`])
        if (captured.length !== receipt.logs[name].capturedBytes || await digest(captured) !== receipt.logs[name].sha256) throw new WorkspaceCheckDispatcherError("CHECK_LOG_CONFLICT")
      }
      const key = await this.options.checkpoints.cryptoKey()
      if (!key) throw new WorkspaceCheckDispatcherError("CHECK_ENCRYPTION_REQUIRED", 503)
      const logJSON = JSON.stringify(completion.logs), logsSHA256 = await digest(logJSON)
      const logKey = `workspaces/${this.options.id}/checks/${row.requestID}/${id}.logs.json`
      const existing = await bounded(this.options.bucket.get(logKey))
      if (existing) {
        if (existing.customMetadata?.encrypted !== "1" || existing.customMetadata.completionSHA256 !== completionSHA256 || existing.size > 200_000) {
          try { void existing.body.cancel().catch(() => {}) } catch {}
          throw new WorkspaceCheckDispatcherError("CHECK_LOG_UNAVAILABLE", 503)
        }
        const clear = await this.options.checkpoints.decryptBody(existing.body, true, existing.customMetadata)
        if (await digest(await readWorkspaceCheckBytes(clear, 180_000)) !== logsSHA256) throw new WorkspaceCheckDispatcherError("CHECK_LOG_UNAVAILABLE", 503)
      } else {
        const cipher = await encryptBytes(encoder.encode(logJSON), key)
        await bounded(this.options.bucket.put(logKey, cipher, { customMetadata: archiveMetadata({ encrypted: "1", kind: "workspace-check-logs", completionSHA256 }, await this.options.checkpoints.keyId()) }))
      }
      const next = parseWorkspaceCheckExecution({ ...row, status: "completed", receipt, completedAt: Date.now(), completionSHA256,
        logs: { key: logKey, sha256: logsSHA256 }, notification: { ...row.notification, status: row.target ? "pending" : "not_requested", nextAttemptAt: Date.now() } })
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
    if (!row || !row.machineIdentitySHA256 || !row.machinePlatform) return
    const intent = await this.options.checks.get(row.requestID)
    if (!intent) return
    await this.recordUsage(intent, { state: "not_started" })
  }

  private async recordReceiptUsage(row: WorkspaceCheckExecution): Promise<void> {
    const sample = receiptUsageSample(row)
    if (!sample) return
    const intent = await this.options.checks.get(row.requestID)
    if (intent) await this.recordUsage(intent, sample)
  }

  private validateMachineEvidence(row: WorkspaceCheckExecution, receipt: WorkspaceCheckExecution["receipt"]): void {
    if (!receipt?.machineExecution) return
    if (!row.machineIdentitySHA256 && !row.machinePlatform) return
    const evidence = receipt.machineExecution
    if (!row.machineIdentitySHA256 || !row.machinePlatform || evidence.machineIdentitySHA256 !== row.machineIdentitySHA256 || receipt.platform !== row.machinePlatform) {
      throw new WorkspaceCheckDispatcherError("CHECK_MACHINE_EVIDENCE_CONFLICT")
    }
  }

  private async reconcile(value: unknown, id: string): Promise<WorkspaceCheckExecution> {
    const raw = value as Record<string, unknown>
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 4 || raw.attemptID !== id || raw.cleanupConfirmed !== true ||
      typeof raw.collectorID !== "string" || !CHECK_UUID.test(raw.collectorID) || typeof raw.claimRequestID !== "string" || !CHECK_UUID.test(raw.claimRequestID)) throw new WorkspaceCheckDispatchError()
    return this.options.admission(async () => {
      const row = await this.attempt(id)
      if (row.attempt!.collectorID !== raw.collectorID || row.attempt!.claimRequestID !== raw.claimRequestID) throw new WorkspaceCheckDispatcherError("CHECK_ATTEMPT_CONFLICT")
      if (!unresolved(row) && row.cleanupReconciledAt === null) throw new WorkspaceCheckDispatcherError("CHECK_NOT_UNRESOLVED")
      const next = parseWorkspaceCheckExecution({ ...row, cleanupReconciledAt: row.cleanupReconciledAt ?? Date.now() })
      await this.options.storage.put(this.key(row.requestID), next)
      return next
    })
  }

  /** Collector-only routes, reached only after the entrypoint's separate capability check. */
  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname.slice("/workspace/check-collector".length)
      if (path === "/pending" && request.method === "GET") {
        const pending = await Promise.all((await this.rows()).filter(row => row.status === "queued" || unresolved(row)).map(async row => {
          const intent = await this.options.checks.get(row.requestID)
          if (!intent) throw new WorkspaceCheckDispatcherError("CHECK_SOURCE_UNAVAILABLE", 503)
          return {
          conversationKey: this.options.key(), requestID: row.requestID, imageID: intent.imageID, queuedAt: row.queuedAt,
          status: row.status === "queued" ? "queued" : "claimed", attemptID: row.attempt?.attemptID ?? null,
          collectorID: row.attempt?.collectorID ?? null, claimRequestID: row.attempt?.claimRequestID ?? null,
        } }))
        return response({ pending })
      }
      if (path === "/claim" && request.method === "POST") return response({ claim: await this.claim(parseWorkspaceCheckCollectorClaimRequest(await request.json())) })
      const match = /^\/attempts\/([a-f0-9-]+)\/(source|freshness|complete|reconcile)$/.exec(path)
      if (!match || !CHECK_UUID.test(match[1]!)) throw new WorkspaceCheckDispatcherError("CHECK_ROUTE_NOT_FOUND", 404)
      const id = match[1]!, operation = match[2]!
      if (operation === "complete" || operation === "reconcile") {
        if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readWorkspaceCheckBytes(request.body, 200_000)))
        return response({ execution: operation === "complete" ? await this.complete(value, id) : await this.reconcile(value, id) })
      }
      if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } })
      return await this.readAttempt(id, operation)
    } catch (error) {
      const status = error instanceof WorkspaceCheckDispatcherError ? error.status : error instanceof WorkspaceCheckDispatchError || error instanceof WorkspaceCheckValidationError || error instanceof SyntaxError ? 400 : 503
      return response({ error: "Workspace check collector operation could not be completed.", code: error instanceof WorkspaceCheckDispatcherError ? error.code : "CHECK_COLLECTOR_UNAVAILABLE" }, status)
    }
  }

  private async readAttempt(id: string, operation: string) {
    const row = await this.attempt(id)
    if (operation === "source") await this.claimIntent(row.requestID)
    return this.options.checks.fetch(new Request(`https://conversation/workspace/checks/${row.requestID}/${operation}`))
  }

  /** Delivery outbox retries do not re-enter claim, export or execution. */
  async notify(): Promise<{ rescheduleAt: number } | undefined> {
    let earliest = Infinity
    for (const saved of await this.rows()) {
      if (saved.notification.status !== "pending" || !saved.target || !saved.receipt) continue
      if (saved.notification.nextAttemptAt > Date.now()) { earliest = Math.min(earliest, saved.notification.nextAttemptAt); continue }
      const selected = await this.options.admission(async () => {
        const current = await this.get(saved.requestID)
        if (current?.notification.status !== "pending") return undefined
        const next = parseWorkspaceCheckExecution({ ...current, notification: { ...current.notification,
          attempts: Math.min(32, current.notification.attempts + 1), nextAttemptAt: Date.now() + Math.min(300_000, 5000 * 2 ** Math.min(6, current.notification.attempts)) } })
        await this.options.storage.put(this.key(next.requestID), next)
        return next
      })
      if (!selected?.target || !selected.receipt) continue
      const receipt = selected.receipt
      const text = checkNotification(receipt, Boolean(receipt.cleanupConfirmed || selected.cleanupReconciledAt))
      let sent = false
      try { sent = await this.options.notify(selected.target, text) } catch {}
      if (sent) await this.options.admission(async () => {
        const current = await this.get(selected.requestID)
        if (current?.completionSHA256 === selected.completionSHA256 && current.notification.status === "pending") {
          await this.options.storage.put(this.key(current.requestID), { ...current, notification: { ...current.notification, status: "delivered" } })
        }
      })
      else earliest = Math.min(earliest, selected.notification.nextAttemptAt)
    }
    return Number.isFinite(earliest) ? { rescheduleAt: earliest } : undefined
  }

  async clear(): Promise<void> { for (const key of (await this.options.storage.list({ prefix: PREFIX })).keys()) await this.options.storage.delete(key) }
}

export type NativeCollectorConfig = { collectorID: string; imageID: string; timeoutMs: number; platform: "linux/amd64" | "linux/arm64"; machineIdentitySHA256?: string }
