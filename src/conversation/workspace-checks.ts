import { createHash } from "node:crypto"
import type { ContainerPort } from "../opencode"
import type { ConversationStore } from "../state"
import type { CheckPersistence } from "./workspace-check-ports"
import { DEFAULT_CHUNK_SIZE, encryptBytes, encryptedLength, encryptTransform } from "../archive-crypto"
import {
  parseWorkspaceCheckIntent, parseWorkspaceCheckRequest, workspaceCheckRequestSHA256,
  WorkspaceCheckValidationError, type WorkspaceCheckIntent, type WorkspaceCheckRequest,
} from "../workspace-check"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import { verifyWorkspaceCheckSnapshot, workspaceCheckObjectOID,
  WORKSPACE_CHECK_SNAPSHOT_LIMITS, type VerifiedWorkspaceCheckSnapshot, type WorkspaceCheckSnapshotIdentity } from "../workspace-check-snapshot"
import { streamWorkspaceCheckSnapshot, verifyWorkspaceCheckStream, WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER, WORKSPACE_CHECK_EXPORT_TIMEOUT_MS, WORKSPACE_CHECK_FORMAT_HEADER, WORKSPACE_CHECK_STREAM_FORMAT } from "../workspace-check-stream"
import { WORKSPACE_OFFLINE_SETUP_LOCKFILE, WORKSPACE_OFFLINE_SETUP_MANIFEST, workspaceOfflineSetupInputs } from "../workspace-offline-setup"
import type { WorkspaceOfflineSetupRecord, WorkspaceOfflineSetupReport } from "../workspace-offline-setup-report"
import { WorkspaceOfflineSetupReportStore } from "./workspace-offline-setup-report-store"
import type { WorkspaceProjectSetupApproval } from "../workspace-project-setup-report"
import { projectSetupSourceObserver, type WorkspaceCheckSourceObserver } from "./workspace-project-setup-source"
import { WorkspaceProjectSetupReportStore } from "./workspace-project-setup-report-store"
import { bindingDecision, matchesWorkspaceCheckTurnOwner, cancel, uploadDescriptor,
  CheckError, checkHeadRequest, checkedHead, snapshotRequest, type CheckReadOptions,
  type WorkspaceCheckTurnOwner, type EmbeddedWorkspaceCheckSource } from "./workspace-check-source"
import { CHECK_UUID } from "../workspace-check-dispatch"
import { WorkspaceGitHubCI } from "./workspace-github-ci"
import type { SettingsHandle } from "../vault"
import { WORKSPACE_PATCH_MAX_BYTES, type WorkspacePatchRevision } from "../workspace-patch"
import { parseWorkspaceReviewChanges, WORKSPACE_CHANGE_BYTES, WORKSPACE_REVIEW_CHANGES_PATH, type WorkspaceReviewChanges } from "../workspace-review-changes"
import { workspaceChecksBackend as backend } from "../blood/api-workspace-checks"
const CONSTANTS = backend.workspaceChecksConstants()
const ROW_PREFIX = CONSTANTS.rowPrefix
const OWNER_PREFIX = CONSTANTS.ownerPrefix
const MAX_INTENTS = CONSTANTS.maxIntents
const LEGACY_SOURCE_BYTES = CONSTANTS.legacySourceBytes
type StoredCheckSource = WorkspaceCheckSnapshotIdentity & ({ canonicalJSON: string } | { etag: string })
type VerifiedStreamTree = { files: { path: string; mode: "100644" | "100755"; oid: string }[]; symlinks: { path: string; target: string }[] }
type ProjectSetupAdmission = { approval: WorkspaceProjectSetupApproval; stillApproved: () => boolean }
type OfflineSetupSource = { intent: WorkspaceCheckIntent; identity: WorkspaceCheckSnapshotIdentity; manifestSHA256: string; lockfileSHA256: string }
const offlineSetupEncoder = new TextEncoder()
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex")
function streamSetupInput(tree: VerifiedStreamTree, path: string, expectedOID: string): void {
  const result = backend.workspaceChecksStreamSetupInput({ tree, path, expectedOID })
  if (!result.ok) throw new Error(result.message)
}
export type { WorkspaceCheckTurnOwner, EmbeddedWorkspaceCheckSource } from "./workspace-check-source"

export { CheckError, matchesWorkspaceCheckTurnOwner } from "./workspace-check-source"
export class WorkspacePatchExportError extends Error {
  constructor(readonly status: 409 | 413) { super("Workspace patch export refused.") }
}
interface WorkspaceChecksOptions {
  id: string
  storage: CheckPersistence["storage"]
  store: ConversationStore
  settings(): SettingsHandle | undefined
  fixedLengthStream(bytes: number): ReadableWritablePair<Uint8Array, Uint8Array>
  bucket: CheckPersistence["bucket"]
  checkpoints: CheckPersistence["checkpoints"]
  admission<T>(operation: () => Promise<T>): Promise<T>
  usage<T>(operation: () => Promise<T>): Promise<T>
  isWarm(): boolean
  useWarmRuntime<T>(operation: () => Promise<T>): Promise<T>
  control(): ContainerPort
  blocked(): Promise<boolean>
  embeddedBlocked?(): Promise<boolean>
  embeddedSource?: EmbeddedWorkspaceCheckSource
}
function publicCheckRequest(value: unknown): WorkspaceCheckRequest {
  const result = backend.workspaceChecksPublicRequest({ value })
  if (result.kind === "invalid") throw new WorkspaceCheckValidationError()
  if (result.kind === "error") throw new CheckError(result.status, result.code)
  return result.request as WorkspaceCheckRequest
}
function freshnessResponse(intent: WorkspaceCheckIntent, status: "current" | "stale" | "unknown", observedCommitOID: string | null, observedTreeOID: string | null): Response {
  return reply(backend.workspaceChecksFreshnessBody({ intent, status, observedCommitOID, observedTreeOID }))
}
function reply(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } })
}
async function within<T>(operation: Promise<T>, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CheckError(CONSTANTS.sourceTimeoutStatus, CONSTANTS.sourceTimeoutCode)), timeoutMs)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

/** Total body deadline; tests may lower, never raise, the production limit. */
export async function readWorkspaceCheckBytes(stream: ReadableStream<Uint8Array> | null, limit: number, timeoutMs = 30_000): Promise<Uint8Array> {
  const start = backend.workspaceChecksReadStart({ streamPresent: stream !== null, timeoutMs })
  if (!stream) throw new CheckError(start.status, start.code)
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CheckError(CONSTANTS.sourceTimeoutStatus, CONSTANTS.sourceTimeoutCode)), start.timeoutMs)
  })
  // The same deadline is shared by every read, so trickled bytes cannot renew it.
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), deadline])
      if (part.done) break
      const chunk = backend.workspaceChecksReadChunk({ current: size, chunkBytes: part.value.byteLength, limit })
      if (chunk.exceeded) throw new CheckError(chunk.status, chunk.code)
      size = chunk.size
      parts.push(part.value)
    }
  } catch (error) {
    try { void reader.cancel().catch(() => {}) } catch {}
    throw error
  } finally { if (timer) clearTimeout(timer); try { reader.releaseLock() } catch {} }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
  return bytes
}

async function readJSON(stream: ReadableStream<Uint8Array> | null, limit: number, timeoutMs = 30_000): Promise<unknown> {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readWorkspaceCheckBytes(stream, limit, timeoutMs)))
}

/** Immutable export intents only. This module never executes or accepts check results. */
export class ConversationWorkspaceChecks {
  private readonly offlineSetupReports: WorkspaceOfflineSetupReportStore
  readonly projectSetupReports: WorkspaceProjectSetupReportStore
  readonly githubCI: WorkspaceGitHubCI
  constructor(private readonly options: WorkspaceChecksOptions) {
    this.offlineSetupReports = new WorkspaceOfflineSetupReportStore(options.storage, options.store, options.admission, id => this.get(id))
    this.projectSetupReports = new WorkspaceProjectSetupReportStore({ storage: options.storage, store: options.store, admission: options.admission, getIntent: id => this.get(id) })
    this.githubCI = new WorkspaceGitHubCI({ storage: options.storage, store: options.store, settings: options.settings,
      admission: options.admission, head: binding => this.reviewHead(binding) })
  }
  get warm(): boolean { return this.options.isWarm() }
  private key(id: string): string { return backend.workspaceChecksKeys({ workspaceID: this.options.id, id }).rowKey }
  private ownerKey(id: string): string { return backend.workspaceChecksKeys({ workspaceID: this.options.id, id }).ownerKey }
  private sourceKey(id: string): string { return backend.workspaceChecksKeys({ workspaceID: this.options.id, id }).sourceKey }
  private parseOwner(value: unknown): WorkspaceCheckTurnOwner {
    const result = backend.workspaceChecksParseOwner({ value })
    if (!result.ok || !result.owner) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    return result.owner
  }
  private async ownerFor(id: string): Promise<WorkspaceCheckTurnOwner | undefined> {
    const value = await this.options.storage.get<unknown>(this.ownerKey(id))
    return value === undefined ? undefined : this.parseOwner(value)
  }
  private async assertActiveTurn(owner: WorkspaceCheckTurnOwner, binding: WorkspaceCheckIntent["binding"]): Promise<void> {
    const state = await this.options.store.get()
    if (!matchesWorkspaceCheckTurnOwner(state, owner, binding)) throw new CheckError(409, "WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT")
    if (await this.options.embeddedBlocked?.()) throw new CheckError(409, "WORKSPACE_CHECK_WORKSPACE_BUSY")
  }
  async turnOwner(requestID: string): Promise<WorkspaceCheckTurnOwner | undefined> {
    const owner = await this.ownerFor(requestID)
    if (owner) {
      const intent = await this.get(requestID)
      const gate = backend.workspaceChecksOwnerLookupGate({ ownerPresent: true, intentPresent: intent !== undefined })
      if (!gate.ok) throw new CheckError(gate.status, gate.code)
    }
    return owner
  }
  async assertTurnOwner(owner: WorkspaceCheckTurnOwner, expectedBinding?: WorkspaceCheckIntent["binding"]): Promise<void> {
    const state = await this.options.store.get()
    const gate = backend.workspaceChecksAssertBinding({
      workspaceRepository: state.workspaceRepository ?? null,
      expectedBinding: expectedBinding ?? null,
    })
    if (!gate.ok || !gate.binding) throw new CheckError(gate.status, gate.code)
    await this.assertActiveTurn(owner, gate.binding as WorkspaceCheckIntent["binding"])
  }
  async get(id: string): Promise<WorkspaceCheckIntent | undefined> {
    const value = await this.options.storage.get<unknown>(this.key(id))
    if (value === undefined) return undefined
    let intent: WorkspaceCheckIntent
    try { intent = parseWorkspaceCheckIntent(value) }
    catch { throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE") }
    if (intent.requestID !== id) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    return intent
  }
  /** Verify only the pinned root setup inputs while the retained source reader owns its own lock. */
  async readOfflineSetupSource(id: string): Promise<OfflineSetupSource> {
    return this.options.admission(async () => {
      const intent = await this.get(id)
      const gate = backend.workspaceChecksOfflineSourceGate({ value: intent ?? null })
      if (!gate.ok) throw new CheckError(gate.status, gate.code)
      const selected = intent as WorkspaceCheckIntent
      const algorithm = gate.algorithm as "SHA-1" | "SHA-256"
      const manifestBytes = offlineSetupEncoder.encode(WORKSPACE_OFFLINE_SETUP_MANIFEST)
      const lockfileBytes = offlineSetupEncoder.encode(WORKSPACE_OFFLINE_SETUP_LOCKFILE)
      const [manifestOID, lockfileOID] = await Promise.all([
        workspaceCheckObjectOID("blob", manifestBytes, algorithm), workspaceCheckObjectOID("blob", lockfileBytes, algorithm),
      ])
      let manifestSHA256: string | undefined, lockfileSHA256: string | undefined
      const source = await this.storedSource(selected, {
        async legacy(snapshot) {
          const symlinkGate = backend.workspaceChecksOfflineSymlinkGate({ count: snapshot.symlinks.length })
          if (!symlinkGate.ok) throw new Error(symlinkGate.message)
          const inputs = await workspaceOfflineSetupInputs(snapshot)
          manifestSHA256 = inputs.manifestSHA256
          lockfileSHA256 = inputs.lockfileSHA256
        },
        stream(tree) {
          const symlinkGate = backend.workspaceChecksOfflineSymlinkGate({ count: tree.symlinks.length })
          if (!symlinkGate.ok) throw new Error(symlinkGate.message)
          streamSetupInput(tree, "package.json", manifestOID)
          streamSetupInput(tree, "bun.lock", lockfileOID)
          manifestSHA256 = sha256(manifestBytes)
          lockfileSHA256 = sha256(lockfileBytes)
        },
      })
      const resultGate = backend.workspaceChecksOfflineResultGate({
        sourcePresent: source !== undefined,
        manifestSHA256: manifestSHA256 ?? null,
        lockfileSHA256: lockfileSHA256 ?? null,
      })
      if (!resultGate.ok) throw new CheckError(resultGate.status, resultGate.code)
      return { intent: selected, identity: source as WorkspaceCheckSnapshotIdentity,
        manifestSHA256: manifestSHA256 as string, lockfileSHA256: lockfileSHA256 as string }
    })
  }
  /** Commit one setup report only after its source was verified outside this lock. */
  async retainOfflineSetupReport(report: WorkspaceOfflineSetupReport, expectedIntent: WorkspaceCheckIntent, reportedAt: number, setupConfigCurrent: () => boolean): Promise<WorkspaceOfflineSetupRecord> {
    return this.offlineSetupReports.retain(report, expectedIntent, reportedAt, setupConfigCurrent)
  }
  listOfflineSetupReports(): Promise<WorkspaceOfflineSetupRecord[]> { return this.offlineSetupReports.list() }
  async verifyProjectSetupSource(intent: WorkspaceCheckIntent, approval: WorkspaceProjectSetupApproval): Promise<void> {
    await this.options.admission(async () => {
      const present = Boolean(await this.storedSource(intent, projectSetupSourceObserver(approval)))
      const gate = backend.workspaceChecksSourceAvailableGate({ present })
      if (!gate.ok) throw new CheckError(gate.status, gate.code)
    })
  }
  async list(): Promise<WorkspaceCheckIntent[]> {
    const rows = await this.options.storage.list<unknown>({ prefix: ROW_PREFIX, limit: MAX_INTENTS + 1 })
    const gate = backend.workspaceChecksListGate({ size: rows.size })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
    return Array.from(rows, ([key, value]) => {
      const decision = backend.workspaceChecksListRow({ key, value })
      if (decision.kind === "invalid") throw new WorkspaceCheckValidationError()
      if (decision.kind !== "ok" || !decision.intent) throw new CheckError(decision.status, decision.code)
      return decision.intent as WorkspaceCheckIntent
    })
  }
  private async eligible(bindingID: string): Promise<WorkspaceCheckIntent["binding"]> {
    const state = await this.options.store.get()
    const result = backend.workspaceChecksEligibleBinding({
      workspaceRepository: state.workspaceRepository ?? null,
      bindingID,
    })
    if (!result.ok || !result.binding) throw new CheckError(result.status, result.code)
    const blocked = await this.options.blocked()
    const busy = backend.workspaceChecksBusyGate({ blocked, state })
    if (!busy.ok) throw new CheckError(busy.status, busy.code)
    return result.binding as WorkspaceCheckIntent["binding"]
  }
  private matchSource(intent: WorkspaceCheckIntent, source: WorkspaceCheckSnapshotIdentity): void {
    const gate = backend.workspaceChecksMatchSourceGate({ intent, source })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
  }
  private verifyStreamValue(intent: WorkspaceCheckIntent, value: WorkspaceCheckSnapshotIdentity,
    expectedDigest: string | null, observer?: WorkspaceCheckSourceObserver): void {
    const accept = backend.workspaceChecksStreamAccept({ intent, identity: value, expectedDigest })
    if (accept.sourceConflict) throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    observer?.identity?.(value)
    if (accept.digestMismatch) throw new Error("source digest mismatch")
  }
  private assertHeadFence(left: { revisionID: string; commit: string; tree: string },
    right: { revisionID: string; commit: string; tree: string }): void {
    const gate = backend.workspaceChecksHeadFence({ left, right })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
  }
  private async checkpointKey(): Promise<CryptoKey> {
    const key = await this.options.checkpoints.cryptoKey()
    const gate = backend.workspaceChecksCryptoKeyGate({ present: Boolean(key) })
    if (!gate.ok || !key) throw new CheckError(gate.status, gate.code)
    return key
  }
  private async storedSource(intent: WorkspaceCheckIntent, observer?: WorkspaceCheckSourceObserver): Promise<StoredCheckSource | undefined> {
    const object = await within(this.options.bucket.get(this.sourceKey(intent.requestID)))
    if (!object) return undefined
    const metadata = object.customMetadata ?? {}
    const metadataGate = backend.workspaceChecksStoredSourceMetadata({
      objectSize: object.size,
      metadata,
      requestID: intent.requestID,
      requestSHA256: await workspaceCheckRequestSHA256(intent),
      encryptedLimit: encryptedLength(WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes),
    })
    if (!metadataGate.ok) {
      cancel(object.body)
      throw new CheckError(metadataGate.status, metadataGate.code)
    }
    try {
      const clear = await this.options.checkpoints.decryptBody(object.body, true, metadata)
      return metadata.sourceFormat === WORKSPACE_CHECK_STREAM_FORMAT
        ? await this.readStoredStream(intent, object, clear, { metadata, observer })
        : await this.readLegacySource(intent, clear, metadata.sourceSHA256, observer)
    } catch { throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE") }
  }
  private async readLegacySource(intent: WorkspaceCheckIntent, body: ReadableStream<Uint8Array>, digest?: string, observer?: WorkspaceCheckSourceObserver) {
    const source = await verifyWorkspaceCheckSnapshot(await readJSON(body, LEGACY_SOURCE_BYTES), { regularFilesOnly: false })
    this.matchSource(intent, source)
    observer?.identity?.(source)
    const accept = backend.workspaceChecksStreamAccept({ intent, identity: source, expectedDigest: digest ?? null })
    if (accept.digestMismatch) throw new Error("source digest mismatch")
    if (observer) await observer.legacy(source)
    return source
  }
  private async readStoredStream(intent: WorkspaceCheckIntent, object: { size: number; etag: string }, body: ReadableStream<Uint8Array>, { metadata, observer }: { metadata: Record<string, string>; observer?: WorkspaceCheckSourceObserver }) {
    const length = backend.workspaceChecksStoredStreamLength({
      sourceBytes: metadata.sourceBytes ?? null,
      objectSize: object.size,
      chunkSize: DEFAULT_CHUNK_SIZE,
    })
    if (!length.ok) {
      cancel(body)
      throw new Error(length.message)
    }
    let source: WorkspaceCheckSnapshotIdentity | undefined
    const verified = verifyWorkspaceCheckStream(length.bytes, value => {
      this.verifyStreamValue(intent, value, metadata.sourceSHA256 ?? null, observer)
      source = value
    }, observer?.stream, observer?.object)
    // Release the verification deadline before the collector can lose its host.
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)
    try { await body.pipeThrough(verified).pipeTo(new WritableStream(), { signal: abort.signal }) }
    finally { clearTimeout(timer) }
    if (!source) throw new Error("source verification incomplete")
    return { ...(source as WorkspaceCheckSnapshotIdentity), etag: object.etag }
  }
  private async exported(intent: WorkspaceCheckIntent, source: WorkspaceCheckSnapshotIdentity): Promise<WorkspaceCheckIntent> {
    this.matchSource(intent, source)
    return this.options.storage.transaction(async txn => {
      const current = await txn.get<unknown>(this.key(intent.requestID))
      const update = backend.workspaceChecksExportUpdate({ current: current ?? null, intent, source })
      if (update.kind === "invalid") throw new WorkspaceCheckValidationError()
      if (!update.ok || !update.intent) throw new CheckError(update.status, update.code)
      const next = update.intent as WorkspaceCheckIntent
      await txn.put(this.key(intent.requestID), next)
      return next
    })
  }
  async create(request: WorkspaceCheckRequest, project?: ProjectSetupAdmission): Promise<Response> {
    const setupGate = backend.workspaceChecksProjectSetupGate({ request, projectPresent: Boolean(project) })
    if (!setupGate.ok) throw new CheckError(setupGate.status, setupGate.code)
    const observer = project ? projectSetupSourceObserver(project.approval) : undefined
    return this.options.admission(() => this.createOwned(request, project, observer))
  }
  private async createOwned(request: WorkspaceCheckRequest, project: ProjectSetupAdmission | undefined,
    observer: WorkspaceCheckSourceObserver | undefined): Promise<Response> {
    let intent = await this.get(request.requestID)
    await this.assertNativeOwner(request.requestID)
    await this.requireProjectSetupBinding(request, project, intent)
    const created = !intent
    const existing = backend.workspaceChecksCreateExisting({ intent, request })
    if (existing.kind === "error" || existing.kind === "conflict") throw new CheckError(existing.status, existing.code)
    if (existing.kind === "exported") {
      const plan = backend.workspaceChecksCreateReply({ intent, created: false })
      return reply(plan.body, plan.status)
    }
    if (!intent) intent = await this.initializeIntent(request)
    const selected = intent as WorkspaceCheckIntent
    // A prior put may have succeeded despite losing its acknowledgement. Reuse
    // only the exact authenticated object; never overwrite conflicting bytes.
    const recovered = await this.storedSource(selected, observer)
    if (recovered) {
      const plan = backend.workspaceChecksCreateReply({ intent: await this.exported(selected, recovered), created })
      return reply(plan.body, plan.status)
    }
    await this.eligible(request.expectedBindingID)
    const warmGate = backend.workspaceChecksWarmGate({ value: this.options.isWarm() })
    if (!warmGate.ok) throw new CheckError(warmGate.status, warmGate.code)
    const key = await this.options.checkpoints.cryptoKey()
    const keyGate = backend.workspaceChecksCryptoKeyGate({ present: Boolean(key) })
    if (!keyGate.ok) throw new CheckError(keyGate.status, keyGate.code)
    const result = await this.options.usage(() => this.options.useWarmRuntime(() =>
      this.exportSource({ request, project, selected, key: key as CryptoKey, observer })))
    const plan = backend.workspaceChecksCreateReply({ intent: result, created })
    return reply(plan.body, plan.status)
  }
  private async initializeIntent(request: WorkspaceCheckRequest): Promise<WorkspaceCheckIntent> {
    const binding = await this.eligible(request.expectedBindingID)
    const warmGate = backend.workspaceChecksWarmGate({ value: this.options.isWarm() })
    if (!warmGate.ok) throw new CheckError(warmGate.status, warmGate.code)
    const requested = backend.workspaceChecksRequestedIntent({ request, binding, createdAt: Date.now() })
    if (requested.kind === "invalid") throw new WorkspaceCheckValidationError()
    const intent = requested.intent as WorkspaceCheckIntent
    const selected = intent
    await this.options.storage.transaction(async txn => {
      const limit = backend.workspaceChecksIntentLimit({ size: (await txn.list({ prefix: ROW_PREFIX, limit: MAX_INTENTS + 1 })).size })
      if (!limit.ok) throw new CheckError(limit.status, limit.code)
      await txn.put(this.key(request.requestID), selected)
    })
    return intent
  }
  private async exportSource({ request, project, selected, key, observer }: {
    request: WorkspaceCheckRequest; project?: ProjectSetupAdmission; selected: WorkspaceCheckIntent;
    key: CryptoKey; observer?: WorkspaceCheckSourceObserver
  }): Promise<WorkspaceCheckIntent> {
    const current = await this.eligible(request.expectedBindingID)
    const conflictGate = backend.workspaceChecksBindingConflict({ current, selected: selected.binding })
    if (!conflictGate.ok) throw new CheckError(conflictGate.status, conflictGate.code)
    const { path, body } = snapshotRequest(selected)
    const response = await within(this.options.control().fetch(`http://container${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT },
      signal: AbortSignal.timeout(WORKSPACE_CHECK_EXPORT_TIMEOUT_MS), redirect: "manual",
    }), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)
    const refusal = backend.workspaceChecksSnapshotRefusal({ responseOk: response.ok, status: response.status })
    if (!refusal.ok) {
      if (refusal.cancel) cancel(response.body)
      throw new CheckError(refusal.status, refusal.code)
    }
    const source = response.headers.get(WORKSPACE_CHECK_FORMAT_HEADER) === WORKSPACE_CHECK_STREAM_FORMAT
      ? await this.storeStream(selected, response, key, observer)
      : await this.storeLegacy(selected, response, key, observer)
    await this.requireProjectSetupBinding(request, project, selected)
    return this.exported(selected, source)
  }
  private async requireProjectSetupBinding(request: WorkspaceCheckRequest, project?: ProjectSetupAdmission, intent?: WorkspaceCheckIntent) {
    if (!project) return
    if (!project.stillApproved()) throw new CheckError(409, "PROJECT_SETUP_APPROVAL_CHANGED")
    const binding = await this.eligible(request.expectedBindingID)
    const gate = backend.workspaceChecksProjectSetupBinding({
      binding,
      approvalRepository: project.approval.profile.source.repository,
      intent: intent ?? null,
    })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
  }
  private async assertNativeOwner(requestID: string): Promise<void> {
    const owner = await this.ownerFor(requestID)
    const gate = backend.workspaceChecksEmbeddedOwnerGate({ present: owner !== undefined })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
  }
  /** Export a committed snapshot from the trusted server-selected Stow source. */
  async exportForTurn(requestInput: WorkspaceCheckRequest, ownerInput: WorkspaceCheckTurnOwner,
    authorize?: () => Promise<void>): Promise<WorkspaceCheckIntent> {
    const embeddedSource = this.options.embeddedSource
    const sourceGate = backend.workspaceChecksSourceAvailableGate({ present: Boolean(embeddedSource) })
    if (!sourceGate.ok || !embeddedSource) throw new CheckError(sourceGate.status, sourceGate.code)
    const request = parseWorkspaceCheckRequest(requestInput)
    const setupGate = backend.workspaceChecksProjectSetupGate({ request, projectPresent: false })
    if (!setupGate.ok) throw new CheckError(setupGate.status, setupGate.code)
    const owner = this.parseOwner(ownerInput)
    return this.options.admission(async () => {
      await authorize?.()
      return this.exportEmbedded(request, owner, embeddedSource)
    })
  }
  private async exportEmbedded(request: WorkspaceCheckRequest, owner: WorkspaceCheckTurnOwner, embeddedSource: EmbeddedWorkspaceCheckSource): Promise<WorkspaceCheckIntent> {
    const [existing, retainedOwner] = await Promise.all([this.get(request.requestID), this.ownerFor(request.requestID)])
    if (existing || retainedOwner) return this.reuseEmbedded(request, owner, existing, retainedOwner)
    return this.createEmbedded(request, owner, embeddedSource)
  }
  private async reuseEmbedded(request: WorkspaceCheckRequest, owner: WorkspaceCheckTurnOwner, intent?: WorkspaceCheckIntent,
    retainedOwner?: WorkspaceCheckTurnOwner): Promise<WorkspaceCheckIntent> {
    const gate = backend.workspaceChecksReuseGate({
      intent: intent ?? null, retainedOwner: retainedOwner ?? null, request, owner,
    })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
    const retained = intent as WorkspaceCheckIntent
    await this.assertActiveTurn(owner, retained.binding)
    if (gate.exported) return retained
    const recovered = await this.storedSource(retained)
    if (!recovered) return this.recoverEmbeddedSnapshot(retained, owner)
    const head = await this.embeddedHead(retained.binding)
    this.assertOwnerHead(head, owner, retained)
    return this.exported(retained, recovered)
  }
  private async recoverEmbeddedSnapshot(intent: WorkspaceCheckIntent, owner: WorkspaceCheckTurnOwner): Promise<WorkspaceCheckIntent> {
    const source = this.options.embeddedSource
    const sourceGate = backend.workspaceChecksSourceAvailableGate({ present: Boolean(source) })
    if (!sourceGate.ok || !source) throw new CheckError(sourceGate.status, sourceGate.code)
    const before = await this.embeddedHead(intent.binding)
    this.assertOwnerHead(before, owner, intent)
    const snapshot = await within(source.snapshot(owner.revisionID, intent.binding), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot, { regularFilesOnly: false })
    const verifiedGate = backend.workspaceChecksVerifiedSnapshotGate({ verified, binding: intent.binding, commit: intent.commitOID, tree: before.tree })
    if (!verifiedGate.ok) throw new CheckError(verifiedGate.status, verifiedGate.code)
    const afterSnapshot = await this.embeddedHead(intent.binding)
    this.assertHeadFence(before, afterSnapshot)
    const key = await this.checkpointKey()
    const { sourceReceipt, currentHead } = await this.saveEmbeddedSnapshot(intent, verified, key)
    this.assertHeadFence(afterSnapshot, currentHead)
    return this.exported(intent, sourceReceipt)
  }
  private assertOwnerHead(head: { revisionID: string; commit: string; tree: string }, owner: WorkspaceCheckTurnOwner, intent: WorkspaceCheckIntent): void {
    const gate = backend.workspaceChecksOwnerHeadGate({ head, owner, intent })
    if (!gate.ok) throw new CheckError(gate.status, gate.code)
  }
  private async createEmbedded(request: WorkspaceCheckRequest, owner: WorkspaceCheckTurnOwner, source: EmbeddedWorkspaceCheckSource): Promise<WorkspaceCheckIntent> {
    const state = await this.options.store.get()
    const bindingResult = backend.workspaceChecksEligibleBinding({
      workspaceRepository: state.workspaceRepository ?? null,
      bindingID: request.expectedBindingID,
    })
    if (!bindingResult.ok || !bindingResult.binding) throw new CheckError(bindingResult.status, bindingResult.code)
    const binding = bindingResult.binding as WorkspaceCheckIntent["binding"]
    await this.assertActiveTurn(owner, binding)
    const [initialHead, snapshot] = await Promise.all([this.embeddedHead(binding), within(source.snapshot(owner.revisionID, binding), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)])
    const headGate = backend.workspaceChecksEmbeddedHeadGate({ head: initialHead, owner, request })
    if (!headGate.ok) throw new CheckError(headGate.status, headGate.code)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot, { regularFilesOnly: false })
    const verifiedGate = backend.workspaceChecksVerifiedSnapshotGate({ verified, binding, commit: request.commitOID, tree: initialHead.tree })
    if (!verifiedGate.ok) throw new CheckError(verifiedGate.status, verifiedGate.code)
    const fencedHead = await this.embeddedHead(binding)
    this.assertHeadFence(initialHead, fencedHead)
    const key = await this.options.checkpoints.cryptoKey()
    const keyGate = backend.workspaceChecksCryptoKeyGate({ present: Boolean(key) })
    if (!keyGate.ok || !key) throw new CheckError(keyGate.status, keyGate.code)
    const intent = await this.persistEmbeddedIntent(request, owner, binding)
    const { sourceReceipt, currentHead } = await this.saveEmbeddedSnapshot(intent, verified, key)
    this.assertHeadFence(fencedHead, currentHead)
    return this.exported(intent, sourceReceipt)
  }
  private async persistEmbeddedIntent(request: WorkspaceCheckRequest, owner: WorkspaceCheckTurnOwner, binding: WorkspaceCheckIntent["binding"]): Promise<WorkspaceCheckIntent> {
    const requested = backend.workspaceChecksRequestedIntent({ request, binding, createdAt: Date.now() })
    if (requested.kind === "invalid" || !requested.intent) throw new WorkspaceCheckValidationError()
    const intent = requested.intent as WorkspaceCheckIntent
    await this.options.storage.transaction(async txn => {
      const existingIntent = await txn.get<unknown>(this.key(request.requestID))
      let existingOwnerPresent = false
      if (existingIntent === undefined) existingOwnerPresent = await txn.get<unknown>(this.ownerKey(request.requestID)) !== undefined
      const gate = backend.workspaceChecksPersistIntentGate({
        existingIntentPresent: existingIntent !== undefined,
        existingOwnerPresent,
      })
      if (!gate.ok) throw new CheckError(gate.status, gate.code)
      const limit = backend.workspaceChecksIntentLimit({ size: (await txn.list({ prefix: ROW_PREFIX, limit: MAX_INTENTS + 1 })).size })
      if (!limit.ok) throw new CheckError(limit.status, limit.code)
      await txn.put(this.key(request.requestID), intent)
      await txn.put(this.ownerKey(request.requestID), owner)
    })
    return intent
  }
  private async saveEmbeddedSnapshot(intent: WorkspaceCheckIntent, verified: VerifiedWorkspaceCheckSnapshot, key: CryptoKey): Promise<{
    sourceReceipt: WorkspaceCheckSnapshotIdentity; currentHead: { revisionID: string; commit: string; tree: string }
  }> {
    const { body, bytes } = streamWorkspaceCheckSnapshot(verified)
    const response = new Response(body, { headers: { [WORKSPACE_CHECK_BYTES_HEADER]: String(bytes),
      [WORKSPACE_CHECK_DIGEST_HEADER]: verified.snapshotSHA256, [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT } })
    return this.storeStream(intent, response, key).then(sourceReceipt =>
      this.embeddedHead(intent.binding).then(currentHead => ({ sourceReceipt, currentHead })))
  }
  private async embeddedHead(binding: WorkspaceCheckIntent["binding"]): Promise<{ revisionID: string; commit: string; tree: string }> {
    const embeddedSource = this.options.embeddedSource
    const sourceGate = backend.workspaceChecksHeadSourceGate({ present: Boolean(embeddedSource) })
    if (!sourceGate.ok || !embeddedSource) throw new CheckError(sourceGate.status, sourceGate.code)
    const head = await within(embeddedSource.head(binding), CONSTANTS.headTimeoutMs)
    const shape = backend.workspaceChecksHeadShape({ value: head ?? null })
    if (!shape.ok) throw new CheckError(shape.status, shape.code)
    return { revisionID: shape.revisionID, commit: shape.commit, tree: shape.tree }
  }
  private async sourceMetadata(intent: WorkspaceCheckIntent, digest: string, extra: Record<string, string> = {}) {
    return backend.workspaceChecksSourceMetadata({
      requestID: intent.requestID,
      requestSHA256: await workspaceCheckRequestSHA256(intent),
      digest,
      extra,
      keyId: (await this.options.checkpoints.keyId()) ?? null,
    })
  }
  private async storeLegacy(intent: WorkspaceCheckIntent, response: Response, key: CryptoKey, observer?: WorkspaceCheckSourceObserver) {
    let source: VerifiedWorkspaceCheckSnapshot
    try { source = await verifyWorkspaceCheckSnapshot(await readJSON(response.body, LEGACY_SOURCE_BYTES), { regularFilesOnly: false }) }
    catch (error) {
      if (error instanceof CheckError) throw error
      throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
    }
    this.matchSource(intent, source)
    observer?.identity?.(source)
    await observer?.legacy(source)
    const [ciphertext, customMetadata] = await Promise.all([
      encryptBytes(new TextEncoder().encode(source.canonicalJSON), key), this.sourceMetadata(intent, source.snapshotSHA256),
    ])
    try { await this.options.bucket.put(this.sourceKey(intent.requestID), ciphertext, { customMetadata }) }
    catch { return this.recoverUpload(intent, source.snapshotSHA256, observer) }
    return source
  }
  private async storeStream(intent: WorkspaceCheckIntent, response: Response, key: CryptoKey, observer?: WorkspaceCheckSourceObserver) {
    const { bytes, digest, body } = uploadDescriptor(response)
    let source: WorkspaceCheckSnapshotIdentity | undefined
    const verified = verifyWorkspaceCheckStream(bytes, value => {
      this.verifyStreamValue(intent, value, digest, observer)
      source = value
    }, observer?.stream, observer?.object)
    const customMetadata = await this.sourceMetadata(intent, digest, { sourceFormat: WORKSPACE_CHECK_STREAM_FORMAT, sourceBytes: String(bytes) })
    const fixed = this.options.fixedLengthStream(encryptedLength(bytes))
    const abort = new AbortController()
    // A completed export must not keep the object alive until the upload deadline.
    const timer = setTimeout(() => abort.abort(), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)
    try {
      const piping = body.pipeThrough(verified).pipeThrough(encryptTransform(key)).pipeTo(fixed.writable, { signal: abort.signal })
      const storing = this.options.bucket.put(this.sourceKey(intent.requestID), fixed.readable, { customMetadata, onlyIf: { etagDoesNotMatch: "*" } })
        .then(result => { if (!result) throw new Error("source already exists") })
      await Promise.all([piping, storing])
      if (!source) throw new Error("source verification incomplete")
      return source as WorkspaceCheckSnapshotIdentity
    } catch {
      abort.abort()
      return this.recoverUpload(intent, digest, observer)
    } finally { clearTimeout(timer) }
  }
  private async recoverUpload(intent: WorkspaceCheckIntent, digest: string, observer?: WorkspaceCheckSourceObserver) {
    const acknowledged = await this.storedSource(intent, observer)
    const gate = backend.workspaceChecksRecoverUploadGate({ acknowledged: acknowledged ?? null, digest })
    if (!gate.ok || !acknowledged) throw new CheckError(gate.status, gate.code)
    return acknowledged
  }
  async freshness(intent: WorkspaceCheckIntent): Promise<Response> {
    let decision
    try {
      const owner = await this.ownerFor(intent.requestID)
      if (owner) return await this.embeddedFreshness(intent, owner)
      const state = await this.options.store.get()
      const kind = bindingDecision(state, intent.binding)
      if (kind === "invalid") {
        decision = backend.workspaceChecksFreshnessStatus({ intent, bindingMatches: null, head: null })
      } else if (kind === "mismatch") {
        decision = backend.workspaceChecksFreshnessStatus({ intent, bindingMatches: false, head: null })
      } else {
        const { commit, tree } = await this.options.useWarmRuntime(() => this.readHead(intent.binding, { target: intent.target }))
        decision = backend.workspaceChecksFreshnessStatus({ intent, bindingMatches: true, head: { commit, tree } })
      }
    } catch { /* Missing/cold/unverifiable runtime is unknown, never fresh. */
      decision = backend.workspaceChecksFreshnessStatus({ intent, bindingMatches: null, head: null })
    }
    return freshnessResponse(intent, decision.status, decision.observedCommitOID, decision.observedTreeOID)
  }
  private async embeddedFreshness(intent: WorkspaceCheckIntent, owner: WorkspaceCheckTurnOwner): Promise<Response> {
    let decision
    try {
      const state = await this.options.store.get()
      const kind = bindingDecision(state, intent.binding)
      if (kind === "invalid") {
        decision = backend.workspaceChecksEmbeddedFreshnessStatus({ intent, bindingMatches: null, ownerRevision: owner.revisionID, head: null })
      } else if (kind === "mismatch") {
        decision = backend.workspaceChecksEmbeddedFreshnessStatus({ intent, bindingMatches: false, ownerRevision: owner.revisionID, head: null })
      } else if (this.options.embeddedSource) {
        const head = await this.embeddedHead(intent.binding)
        decision = backend.workspaceChecksEmbeddedFreshnessStatus({ intent, bindingMatches: true, ownerRevision: owner.revisionID, head })
      } else {
        decision = backend.workspaceChecksEmbeddedFreshnessStatus({ intent, bindingMatches: true, ownerRevision: owner.revisionID, head: null })
      }
    } catch { /* Missing source authority remains unknown, never fresh. */
      decision = backend.workspaceChecksEmbeddedFreshnessStatus({ intent, bindingMatches: null, ownerRevision: owner.revisionID, head: null })
    }
    return freshnessResponse(intent, decision.status, decision.observedCommitOID, decision.observedTreeOID)
  }
  private async readHead(binding: WorkspaceCheckIntent["binding"], options: CheckReadOptions = {}): Promise<{ commit: string; tree: string }> {
    const { signal = AbortSignal.timeout(CONSTANTS.headTimeoutMs), target } = options
    const { path, body } = checkHeadRequest(binding, options)
    const response = await within(this.options.control().fetch(`http://container${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal, redirect: "manual",
    }), CONSTANTS.headTimeoutMs)
    if (!response.ok) { cancel(response.body); throw new CheckError(409, "WORKSPACE_CHECK_HEAD_UNAVAILABLE") }
    return checkedHead(await readJSON(response.body, 16 * 1024, CONSTANTS.headTimeoutMs), binding, target)
  }

  /** Read-only Review can observe Stow without a VM. Publication and ancestry
   * checks still require the warm checkout through reviewHead. */
  async reviewSourceHead(binding: WorkspaceCheckIntent["binding"]): Promise<{ commit: string; tree: string; observedAt: number; revisionID?: string } | null> {
    if (!this.options.embeddedSource) return this.reviewHead(binding)
    try {
      const { commit, tree, revisionID } = await this.embeddedHead(binding)
      return { commit, tree, revisionID, observedAt: Date.now() }
    } catch { return null }
  }

  /** Sample committed metadata from a warm checkout for review without creating a check. */
  async reviewHead(binding: WorkspaceCheckIntent["binding"], ancestor?: string): Promise<{ commit: string; tree: string; observedAt: number } | null> {
    if (!this.options.isWarm()) return null
    const signal = AbortSignal.timeout(CONSTANTS.headTimeoutMs)
    try {
      const head = await within(this.options.useWarmRuntime(() => {
        signal.throwIfAborted()
        return this.readHead(binding, { signal, ancestor })
      }), CONSTANTS.headTimeoutMs)
      return { ...head, observedAt: Date.now() }
    } catch { return null }
  }
  reviewPatch(binding: WorkspaceCheckIntent["binding"], revision: WorkspacePatchRevision): Promise<Uint8Array> {
    return this.reviewRevisionBytes(binding, revision, {
      path: "/workspace/review/patch", type: "application/octet-stream", limit: WORKSPACE_PATCH_MAX_BYTES,
    })
  }
  async reviewChanges(binding: WorkspaceCheckIntent["binding"], revision: WorkspacePatchRevision): Promise<WorkspaceReviewChanges> {
    const bytes = await this.reviewRevisionBytes(binding, revision, {
      path: WORKSPACE_REVIEW_CHANGES_PATH, type: "application/json", limit: WORKSPACE_CHANGE_BYTES,
    })
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
    return parseWorkspaceReviewChanges(value, revision)
  }
  private async reviewRevisionBytes(binding: WorkspaceCheckIntent["binding"], revision: WorkspacePatchRevision,
    { path, type, limit }: { path: string; type: string; limit: number }): Promise<Uint8Array> {
    const warmGate = backend.workspaceChecksReviewWarmGate({ value: this.options.isWarm() })
    if (!warmGate.ok) throw new Error(warmGate.message)
    const signal = AbortSignal.timeout(CONSTANTS.reviewTimeoutMs)
    return within(this.options.useWarmRuntime(async () => {
      signal.throwIfAborted()
      const payload = backend.workspaceChecksReviewPayload({ binding, revision }).body
      const response = await this.options.control().fetch(`http://container${path}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: payload, signal, redirect: "manual",
      })
      const evidence = backend.workspaceChecksReviewEvidence({
        status: response.status,
        contentType: response.headers.get("content-type"),
        expectedType: type,
      })
      if (evidence.kind === "ok") return response.body ? readWorkspaceCheckBytes(response.body, limit) : new Uint8Array(0)
      if (evidence.cancel) cancel(response.body)
      if (evidence.kind === "refused") throw new WorkspacePatchExportError(evidence.status === 409 ? 409 : 413)
      throw new Error(evidence.message)
    }))
  }
  async currentBindingMatches(binding: WorkspaceCheckIntent["binding"]): Promise<boolean> {
    return bindingDecision(await this.options.store.get(), binding) === "match"
  }
  /** Selects committed metadata from an already warm, idle, bound checkout. */
  async currentHead(target?: WorkspaceCheckRequest["target"]): Promise<{ binding: WorkspaceCheckIntent["binding"]; commit: string; tree: string }> {
    return this.options.admission(async () => {
      const state = await this.options.store.get()
      const binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
      await this.eligible(binding.bindingID)
      const warmGate = backend.workspaceChecksWarmGate({ value: this.options.isWarm() })
      if (!warmGate.ok) throw new CheckError(warmGate.status, warmGate.code)
      return this.options.usage(() => this.options.useWarmRuntime(async () => {
        const head = await this.readHead(binding, { target })
        return { binding, commit: head.commit, tree: head.tree }
      }))
    })
  }
  async fetch(request: Request): Promise<Response> {
    try { return await this.routeRequest(request) } catch (error) {
      const kind = error instanceof CheckError ? "check"
        : error instanceof WorkspaceCheckValidationError || error instanceof SyntaxError ? "invalid" : "unavailable"
      const plan = backend.workspaceChecksErrorReply({
        kind, code: error instanceof CheckError ? error.code : "", status: error instanceof CheckError ? error.status : 0,
      })
      return reply({ error: plan.error, code: plan.code }, plan.status)
    }
  }
  private async routeRequest(request: Request): Promise<Response> {
    const segments = new URL(request.url).pathname.split("/").filter(Boolean)
    if (segments.length === 2) {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
      if (!request.body) throw new WorkspaceCheckValidationError()
      return this.create(publicCheckRequest(await readJSON(request.body, 16 * 1024)))
    }
    const id = segments[2], operation = segments[3]
    if (!id || !CHECK_UUID.test(id)) throw new CheckError(400, "INVALID_WORKSPACE_CHECK")
    if (segments.length > 4 || (operation !== undefined && operation !== "source" && operation !== "freshness")) throw new CheckError(404, "WORKSPACE_CHECK_NOT_FOUND")
    return this.readCheck(request, id, operation)
  }
  private async readCheck(request: Request, id: string, operation?: "source" | "freshness"): Promise<Response> {
    if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } })
    const intent = await this.get(id)
    const action = backend.workspaceChecksGetAction({ intent: intent ?? null, operation: operation ?? null })
    if (action.kind === "error") throw new CheckError(action.status, action.code)
    if (!intent) throw new CheckError(404, "WORKSPACE_CHECK_NOT_FOUND")
    if (action.kind === "reply") return reply(action.body)
    if (action.kind === "freshness") return this.freshness(intent)
    return this.options.admission(() => this.sourceResponse(id))
  }
  private async sourceResponse(id: string): Promise<Response> {
    const retained = await this.get(id)
    const retainedGate = backend.workspaceChecksSourceRetained({ value: retained ?? null })
    if (!retainedGate.ok) throw new CheckError(retainedGate.status, retainedGate.code)
    const selected = retained as WorkspaceCheckIntent
    const source = await this.storedSource(selected)
    const sourceGate = backend.workspaceChecksSourceAvailableGate({ present: source !== undefined })
    if (!sourceGate.ok) throw new CheckError(sourceGate.status, sourceGate.code)
    const found = source as StoredCheckSource
    const headers = { "content-type": "application/json", "cache-control": "no-store" }
    if ("canonicalJSON" in found) return new Response(found.canonicalJSON, { headers })
    const object = await this.options.bucket.get(this.sourceKey(id), { onlyIf: { etagMatches: found.etag } })
    const objectGate = backend.workspaceChecksSourceAvailableGate({ present: Boolean(object && "body" in object) })
    if (!objectGate.ok || !object || !("body" in object)) throw new CheckError(objectGate.status, objectGate.code)
    const clear = await this.options.checkpoints.decryptBody(object.body, true, object.customMetadata)
    return new Response(clear, { headers })
  }
  /** Called only by the existing guarded hard reset/delete lifecycle. */
  async clear(): Promise<void> {
    const [intents, owners] = await Promise.all([this.options.storage.list({ prefix: ROW_PREFIX }), this.options.storage.list({ prefix: OWNER_PREFIX })])
    await Promise.all([...intents.keys(), ...owners.keys()].map(key => this.options.storage.delete(key)))
    await Promise.all([this.offlineSetupReports.clear(), this.projectSetupReports.clear(), this.githubCI.clear()])
  }
}
