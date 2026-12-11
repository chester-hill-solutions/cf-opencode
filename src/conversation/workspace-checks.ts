import { createHash } from "node:crypto"
import type { ContainerPort } from "../opencode"
import type { ConversationState, ConversationStore } from "../state"
import type { TurnRecord } from "../turns"
import type { ConversationCheckpoints } from "./checkpoints"
import { archiveMetadata } from "../archive-metadata"
import { encryptBytes, encryptedLength, encryptTransform } from "../archive-crypto"
import {
  parseWorkspaceCheckIntent, parseWorkspaceCheckRequest, sameWorkspaceCheckRequest, workspaceCheckRequestSHA256,
  WorkspaceCheckValidationError, type WorkspaceCheckIntent, type WorkspaceCheckRequest,
} from "../workspace-check"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import { verifyWorkspaceCheckSnapshot, workspaceCheckObjectOID, WORKSPACE_BASE_CHECK_HEAD_PATH, WORKSPACE_BASE_CHECK_SNAPSHOT_PATH,
  WORKSPACE_CHECK_SNAPSHOT_LIMITS, type VerifiedWorkspaceCheckSnapshot, type WorkspaceCheckSnapshot, type WorkspaceCheckSnapshotIdentity } from "../workspace-check-snapshot"
import { streamWorkspaceCheckSnapshot, verifyWorkspaceCheckStream, WORKSPACE_CHECK_BYTES_HEADER, WORKSPACE_CHECK_DIGEST_HEADER, WORKSPACE_CHECK_EXPORT_TIMEOUT_MS, WORKSPACE_CHECK_FORMAT_HEADER, WORKSPACE_CHECK_STREAM_FORMAT } from "../workspace-check-stream"
import { WORKSPACE_OFFLINE_SETUP_LOCKFILE, WORKSPACE_OFFLINE_SETUP_MANIFEST } from "../workspace-offline-setup"
import { workspaceOfflineSetupInputs } from "../workspace-offline-setup"
import type { WorkspaceOfflineSetupRecord, WorkspaceOfflineSetupReport } from "../workspace-offline-setup-report"
import { WorkspaceOfflineSetupReportStore } from "./workspace-offline-setup-report-store"
import { isWorkspaceProjectSetupArgv, type WorkspaceProjectSetupApproval } from "../workspace-project-setup-report"
import { projectSetupSourceObserver, type WorkspaceCheckSourceObserver } from "./workspace-project-setup-source"
import { WorkspaceProjectSetupReportStore } from "./workspace-project-setup-report-store"
import { WORKSPACE_PATCH_MAX_BYTES, type WorkspacePatchRevision } from "../workspace-patch"
import { parseWorkspaceReviewChanges, WORKSPACE_CHANGE_BYTES, WORKSPACE_REVIEW_CHANGES_PATH, type WorkspaceReviewChanges } from "../workspace-review-changes"

const ROW_PREFIX = "workspaceCheck:"
const OWNER_PREFIX = "workspaceCheckOwner:"
const MAX_INTENTS = 10
const LEGACY_SOURCE_BYTES = 8 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SHA256 = /^[0-9a-f]{64}$/
type StoredCheckSource = WorkspaceCheckSnapshotIdentity & ({ canonicalJSON: string } | { etag: string })
type VerifiedStreamTree = { files: { path: string; mode: "100644" | "100755"; oid: string }[]; symlinks: { path: string; target: string }[] }
type ProjectSetupAdmission = { approval: WorkspaceProjectSetupApproval; stillApproved: () => boolean }
type OfflineSetupSource = { intent: WorkspaceCheckIntent; identity: WorkspaceCheckSnapshotIdentity; manifestSHA256: string; lockfileSHA256: string }
const offlineSetupEncoder = new TextEncoder()
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex")

function streamSetupInput(tree: VerifiedStreamTree, path: string, expectedOID: string): void {
  const matches = tree.files.filter(file => file.path === path)
  if (tree.symlinks.length || matches.length !== 1 || matches[0]?.mode !== "100644" || matches[0]?.oid !== expectedOID) {
    throw new Error("offline setup input object differs")
  }
}

export interface WorkspaceCheckTurnOwner {
  turnID: string
  sessionID: string
  operationID: string
  revisionID: string
}

export interface EmbeddedWorkspaceCheckSource {
  snapshot(revisionID: string, binding: WorkspaceCheckIntent["binding"]): Promise<WorkspaceCheckSnapshot>
  head(binding: WorkspaceCheckIntent["binding"]): Promise<{ revisionID: string; commit: string; tree: string }>
}

function matchingWorkspaceBinding(state: ConversationState, binding: WorkspaceCheckIntent["binding"]): boolean {
  try { return JSON.stringify(parseWorkspaceRepositoryReceipt(state.workspaceRepository)) === JSON.stringify(binding) }
  catch { return false }
}

function activeTurnMatches(state: ConversationState, turn: TurnRecord | undefined, owner: WorkspaceCheckTurnOwner): boolean {
  return state.turnID === owner.turnID && state.sessionID === owner.sessionID && state.phase === "running" &&
    turn?.sessionID === owner.sessionID && (turn?.state === "dispatched" || turn?.state === "running")
}

function activeTurnReserved(state: ConversationState, turn: TurnRecord | undefined, owner: WorkspaceCheckTurnOwner): boolean {
  return state.budgetReservation?.reservationID === owner.operationID && state.budgetReservation.dispatched === true &&
    turn?.reservationID === owner.operationID
}

function activeTurnSafe(state: ConversationState, turn: TurnRecord | undefined): boolean {
  return !turn?.cancellation?.requested && !state.lifecycleJobsSealed && !state.checkpointPending && Object.keys(state.pending).length === 0
}

/** Check the recorded owner and repository before a native check claims work or applies its result. */
export function matchesWorkspaceCheckTurnOwner(state: ConversationState, owner: WorkspaceCheckTurnOwner,
  binding: WorkspaceCheckIntent["binding"]): boolean {
  const turn = state.turns?.find(item => item.id === owner.turnID)
  return activeTurnMatches(state, turn, owner) && activeTurnReserved(state, turn, owner) && activeTurnSafe(state, turn) &&
    matchingWorkspaceBinding(state, binding)
}

function isOID(value: unknown): value is string {
  return typeof value === "string" && OID.test(value)
}

export class CheckError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

export class WorkspacePatchExportError extends Error {
  constructor(readonly status: 409 | 413) { super("Workspace patch export refused.") }
}

interface WorkspaceChecksOptions {
  id: string
  storage: DurableObjectStorage
  store: ConversationStore
  bucket: R2Bucket
  checkpoints: Pick<ConversationCheckpoints, "cryptoKey" | "decryptBody" | "keyId">
  admission<T>(operation: () => Promise<T>): Promise<T>
  usage<T>(operation: () => Promise<T>): Promise<T>
  isWarm(): boolean
  useWarmRuntime<T>(operation: () => Promise<T>): Promise<T>
  control(): ContainerPort
  blocked(): Promise<boolean>
  embeddedBlocked?(): Promise<boolean>
  embeddedSource?: EmbeddedWorkspaceCheckSource
}

type CheckReadOptions = { signal?: AbortSignal; ancestor?: string; target?: WorkspaceCheckRequest["target"] }

function checkedHead(value: unknown, binding: WorkspaceCheckIntent["binding"]): { commit: string; tree: string } {
  const body = value as Record<string, unknown>
  if (JSON.stringify(parseWorkspaceRepositoryReceipt(body.workspaceRepository)) !== JSON.stringify(binding) || body.mode !== "committed_only" ||
    body.worktreeChanges !== "unverified" || !isOID(body.commit) || !isOID(body.tree) ||
    body.commit.length !== body.tree.length) throw new CheckError(409, "WORKSPACE_CHECK_HEAD_UNAVAILABLE")
  return { commit: body.commit, tree: body.tree }
}

function snapshotRequest(intent: WorkspaceCheckIntent) {
  const binding = { workspaceRepository: intent.binding }
  if (intent.target === "bound_base") return { path: WORKSPACE_BASE_CHECK_SNAPSHOT_PATH, body: binding }
  return { path: "/workspace/checks/snapshot", body: { ...binding, commit: intent.commitOID } }
}

function publicCheckRequest(value: unknown): WorkspaceCheckRequest {
  const request = parseWorkspaceCheckRequest(value)
  if (request.target === "bound_base") throw new CheckError(403, "WORKSPACE_CHECK_BASE_OPERATOR_REQUIRED")
  return request
}

function freshnessResponse(intent: WorkspaceCheckIntent, status: "current" | "stale" | "unknown", observedCommitOID: string | null, observedTreeOID: string | null): Response {
  return reply({ requestID: intent.requestID, expectedBindingID: intent.expectedBindingID, commitOID: intent.commitOID,
    observedCommitOID, observedTreeOID, status, mode: "committed_only", checksNotRun: true, worktreeChanges: "unverified",
    ...(intent.target ? { target: intent.target } : {}) })
}

function reply(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } })
}

function cancel(stream: ReadableStream<Uint8Array> | null): void { try { void stream?.cancel().catch(() => {}) } catch {} }

async function within<T>(operation: Promise<T>, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CheckError(503, "WORKSPACE_CHECK_SOURCE_TIMEOUT")), timeoutMs)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

/** Total body deadline; tests may lower, never raise, the production limit. */
export async function readWorkspaceCheckBytes(stream: ReadableStream<Uint8Array> | null, limit: number, timeoutMs = 30_000): Promise<Uint8Array> {
  if (!stream) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CheckError(503, "WORKSPACE_CHECK_SOURCE_TIMEOUT")), Math.min(timeoutMs, 30_000))
  })
  // The same deadline is shared by every read, so trickled bytes cannot renew it.
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), deadline])
      if (part.done) break
      size += part.value.byteLength
      if (size > limit) throw new CheckError(413, "WORKSPACE_CHECK_SIZE_LIMIT")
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

function uploadDescriptor(response: Response) {
  const body = response.body, bytes = Number(response.headers.get(WORKSPACE_CHECK_BYTES_HEADER)), digest = response.headers.get(WORKSPACE_CHECK_DIGEST_HEADER)
  if (!body || !digest || !SHA256.test(digest) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes) {
    cancel(body)
    throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
  }
  return { bytes, digest, body }
}

/** Immutable export intents only. This module never executes or accepts check results. */
export class ConversationWorkspaceChecks {
  private readonly offlineSetupReports: WorkspaceOfflineSetupReportStore
  readonly projectSetupReports: WorkspaceProjectSetupReportStore
  constructor(private readonly options: WorkspaceChecksOptions) {
    this.offlineSetupReports = new WorkspaceOfflineSetupReportStore(options.storage, options.store, options.admission, id => this.get(id))
    this.projectSetupReports = new WorkspaceProjectSetupReportStore({ storage: options.storage, store: options.store, admission: options.admission, getIntent: id => this.get(id) })
  }

  get warm(): boolean { return this.options.isWarm() }

  private key(id: string): string { return `${ROW_PREFIX}${id}` }
  private ownerKey(id: string): string { return `${OWNER_PREFIX}${id}` }
  private sourceKey(id: string): string { return `workspaces/${this.options.id}/checks/${id}.json` }

  private parseOwner(value: unknown): WorkspaceCheckTurnOwner {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    const owner = value as Record<string, unknown>
    const keys = ["turnID", "sessionID", "operationID", "revisionID"]
    if (Object.keys(owner).length !== keys.length || keys.some(key => !Object.hasOwn(owner, key))) {
      throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    }
    if (!this.validOwnerIdentity(owner) || !this.validOwnerGrant(owner)) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    return { turnID: owner.turnID as string, sessionID: owner.sessionID as string,
      operationID: owner.operationID as string, revisionID: owner.revisionID as string }
  }

  private validOwnerIdentity(owner: Record<string, unknown>): boolean {
    return typeof owner.turnID === "string" && owner.turnID.startsWith("turn_") && UUID.test(owner.turnID.slice(5)) &&
      typeof owner.sessionID === "string" && owner.sessionID.length > 0 && owner.sessionID.length <= 256
  }

  private validOwnerGrant(owner: Record<string, unknown>): boolean {
    return typeof owner.operationID === "string" && UUID.test(owner.operationID) &&
      typeof owner.revisionID === "string" && UUID.test(owner.revisionID)
  }

  private sameOwner(left: WorkspaceCheckTurnOwner, right: WorkspaceCheckTurnOwner): boolean {
    return left.turnID === right.turnID && left.sessionID === right.sessionID &&
      left.operationID === right.operationID && left.revisionID === right.revisionID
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
    if (owner && !await this.get(requestID)) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    return owner
  }

  async assertTurnOwner(owner: WorkspaceCheckTurnOwner, expectedBinding?: WorkspaceCheckIntent["binding"]): Promise<void> {
    const state = await this.options.store.get()
    let binding: WorkspaceCheckIntent["binding"]
    try { binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository) }
    catch { throw new CheckError(409, "WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT") }
    if (expectedBinding && JSON.stringify(binding) !== JSON.stringify(expectedBinding)) throw new CheckError(409, "WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT")
    await this.assertActiveTurn(owner, binding)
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
      if (!intent || intent.status !== "exported" || !intent.source) throw new CheckError(404, "WORKSPACE_CHECK_NOT_FOUND")
      const algorithm = intent.commitOID.length === 40 ? "SHA-1" : "SHA-256"
      const manifestBytes = offlineSetupEncoder.encode(WORKSPACE_OFFLINE_SETUP_MANIFEST)
      const lockfileBytes = offlineSetupEncoder.encode(WORKSPACE_OFFLINE_SETUP_LOCKFILE)
      const [manifestOID, lockfileOID] = await Promise.all([
        workspaceCheckObjectOID("blob", manifestBytes, algorithm), workspaceCheckObjectOID("blob", lockfileBytes, algorithm),
      ])
      let manifestSHA256: string | undefined, lockfileSHA256: string | undefined
      const source = await this.storedSource(intent, {
        async legacy(snapshot) {
          if (snapshot.symlinks.length) throw new Error("offline setup source contains symlinks")
          const inputs = await workspaceOfflineSetupInputs(snapshot)
          manifestSHA256 = inputs.manifestSHA256
          lockfileSHA256 = inputs.lockfileSHA256
        },
        stream(tree) {
          if (tree.symlinks.length) throw new Error("offline setup source contains symlinks")
          streamSetupInput(tree, "package.json", manifestOID)
          streamSetupInput(tree, "bun.lock", lockfileOID)
          manifestSHA256 = sha256(manifestBytes)
          lockfileSHA256 = sha256(lockfileBytes)
        },
      })
      if (!source || !manifestSHA256 || !lockfileSHA256) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
      return { intent, identity: source, manifestSHA256, lockfileSHA256 }
    })
  }

  /** Commit one setup report only after its source was verified outside this lock. */
  async retainOfflineSetupReport(report: WorkspaceOfflineSetupReport, expectedIntent: WorkspaceCheckIntent, reportedAt: number, setupConfigCurrent: () => boolean): Promise<WorkspaceOfflineSetupRecord> {
    return this.offlineSetupReports.retain(report, expectedIntent, reportedAt, setupConfigCurrent)
  }

  listOfflineSetupReports(): Promise<WorkspaceOfflineSetupRecord[]> { return this.offlineSetupReports.list() }

  async verifyProjectSetupSource(intent: WorkspaceCheckIntent, approval: WorkspaceProjectSetupApproval): Promise<void> {
    await this.options.admission(async () => {
      if (!await this.storedSource(intent, projectSetupSourceObserver(approval))) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
    })
  }

  async list(): Promise<WorkspaceCheckIntent[]> {
    const rows = await this.options.storage.list<unknown>({ prefix: ROW_PREFIX, limit: MAX_INTENTS + 1 })
    if (rows.size > MAX_INTENTS) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
    return Array.from(rows, ([key, value]) => {
      const intent = parseWorkspaceCheckIntent(value)
      if (key !== this.key(intent.requestID)) throw new CheckError(503, "WORKSPACE_CHECK_STATE_UNAVAILABLE")
      return intent
    })
  }

  private async eligible(bindingID: string): Promise<WorkspaceCheckIntent["binding"]> {
    const state = await this.options.store.get()
    let binding: WorkspaceCheckIntent["binding"]
    try { binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository) }
    catch { throw new CheckError(409, "WORKSPACE_CHECK_REQUIRES_BOUND_REPOSITORY") }
    if (binding.bindingID !== bindingID) throw new CheckError(409, "WORKSPACE_CHECK_BINDING_CONFLICT")
    if (await this.options.blocked() || (state.phase ?? "idle") !== "idle" || state.budgetReservation ||
      state.queue?.length || Object.keys(state.pending).length || state.checkpointPending || state.lifecycleJobsSealed) {
      throw new CheckError(409, "WORKSPACE_CHECK_WORKSPACE_BUSY")
    }
    return binding
  }

  private matchSource(intent: WorkspaceCheckIntent, source: WorkspaceCheckSnapshotIdentity): void {
    if (JSON.stringify(source.workspaceRepository) !== JSON.stringify(intent.binding) || source.commit !== intent.commitOID ||
      (intent.source && (intent.source.treeOID !== source.tree || intent.source.sourceSHA256 !== source.snapshotSHA256))) {
      throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    }
  }

  private async storedSource(intent: WorkspaceCheckIntent, observer?: WorkspaceCheckSourceObserver): Promise<StoredCheckSource | undefined> {
    const object = await within(this.options.bucket.get(this.sourceKey(intent.requestID)))
    if (!object) return undefined
    const metadata = object.customMetadata
    if (object.size > encryptedLength(WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes) || metadata?.encrypted !== "1" || metadata.kind !== "workspace-check-source" ||
      metadata.requestID !== intent.requestID || metadata.requestSHA256 !== await workspaceCheckRequestSHA256(intent)) {
      cancel(object.body)
      throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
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
    if (digest !== source.snapshotSHA256) throw new Error("source digest mismatch")
    if (observer) await observer.legacy(source)
    return source
  }

  private async readStoredStream(intent: WorkspaceCheckIntent, object: R2Object, body: ReadableStream<Uint8Array>, { metadata, observer }: { metadata: Record<string, string>; observer?: WorkspaceCheckSourceObserver }) {
    const bytes = Number(metadata.sourceBytes)
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > WORKSPACE_CHECK_SNAPSHOT_LIMITS.wireBytes || encryptedLength(bytes) !== object.size) {
      cancel(body)
      throw new Error("source length mismatch")
    }
    let source: WorkspaceCheckSnapshotIdentity | undefined
    const verified = verifyWorkspaceCheckStream(bytes, value => {
      this.matchSource(intent, value)
      observer?.identity?.(value)
      if (metadata.sourceSHA256 !== value.snapshotSHA256) throw new Error("source digest mismatch")
      source = value
    }, observer?.stream, observer?.object)
    await body.pipeThrough(verified).pipeTo(new WritableStream(), { signal: AbortSignal.timeout(WORKSPACE_CHECK_EXPORT_TIMEOUT_MS) })
    if (!source) throw new Error("source verification incomplete")
    return { ...(source as WorkspaceCheckSnapshotIdentity), etag: object.etag }
  }

  private async exported(intent: WorkspaceCheckIntent, source: WorkspaceCheckSnapshotIdentity): Promise<WorkspaceCheckIntent> {
    this.matchSource(intent, source)
    return this.options.storage.transaction(async txn => {
      const current = parseWorkspaceCheckIntent(await txn.get(this.key(intent.requestID)))
      if (!sameWorkspaceCheckRequest(current, intent) || JSON.stringify(current.binding) !== JSON.stringify(intent.binding)) {
        throw new CheckError(409, "WORKSPACE_CHECK_REQUEST_CONFLICT")
      }
      this.matchSource(current, source)
      const next = parseWorkspaceCheckIntent({ ...current, status: "exported", source: { treeOID: source.tree, sourceSHA256: source.snapshotSHA256 } })
      await txn.put(this.key(intent.requestID), next)
      return next
    })
  }

  async create(request: WorkspaceCheckRequest, project?: ProjectSetupAdmission): Promise<Response> {
    if (isWorkspaceProjectSetupArgv(request.argv) !== Boolean(project)) throw new CheckError(409, "PROJECT_SETUP_REQUIRES_TYPED_INTENT")
    const observer = project ? projectSetupSourceObserver(project.approval) : undefined
    return this.options.admission(async () => {
      let intent = await this.get(request.requestID)
      await this.assertNativeOwner(request.requestID)
      await this.requireProjectSetupBinding(request, project, intent)
      const created = !intent
      if (intent && !sameWorkspaceCheckRequest(intent, request)) throw new CheckError(409, "WORKSPACE_CHECK_REQUEST_CONFLICT")
      if (intent?.status === "exported") return reply({ workspaceCheck: intent })
      if (!intent) {
        const binding = await this.eligible(request.expectedBindingID)
        if (!this.options.isWarm()) throw new CheckError(409, "WORKSPACE_CHECK_RUNTIME_NOT_WARM")
        intent = parseWorkspaceCheckIntent({ ...request, schemaVersion: 1, binding, status: "requested", checksNotRun: true, mode: "committed_only",
          createdAt: Date.now(), source: null, worktreeChanges: "unverified" })
        const selected = intent
        await this.options.storage.transaction(async txn => {
          if ((await txn.list({ prefix: ROW_PREFIX, limit: MAX_INTENTS + 1 })).size >= MAX_INTENTS) {
            throw new CheckError(429, "WORKSPACE_CHECK_INTENT_LIMIT")
          }
          await txn.put(this.key(request.requestID), selected)
        })
      }
      const selected = intent
      // A prior put may have succeeded despite losing its acknowledgement. Reuse
      // only the exact authenticated object; never overwrite conflicting bytes.
      const recovered = await this.storedSource(selected, observer)
      if (recovered) return reply({ workspaceCheck: await this.exported(selected, recovered) }, created ? 201 : 200)
      await this.eligible(request.expectedBindingID)
      if (!this.options.isWarm()) throw new CheckError(409, "WORKSPACE_CHECK_RUNTIME_NOT_WARM")
      const key = await this.options.checkpoints.cryptoKey()
      if (!key) throw new CheckError(503, "WORKSPACE_CHECK_ENCRYPTION_REQUIRED")
      const result = await this.options.usage(() => this.options.useWarmRuntime(async () => {
        const current = await this.eligible(request.expectedBindingID)
        if (JSON.stringify(current) !== JSON.stringify(selected.binding)) throw new CheckError(409, "WORKSPACE_CHECK_BINDING_CONFLICT")
        const { path, body } = snapshotRequest(selected)
        const response = await within(this.options.control().fetch(`http://container${path}`, {
          method: "POST", body: JSON.stringify(body),
          headers: { "content-type": "application/json", [WORKSPACE_CHECK_FORMAT_HEADER]: WORKSPACE_CHECK_STREAM_FORMAT },
          signal: AbortSignal.timeout(WORKSPACE_CHECK_EXPORT_TIMEOUT_MS), redirect: "manual",
        }), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)
        if (!response.ok) {
          cancel(response.body)
          throw new CheckError(response.status === 409 ? 409 : 503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
        }
        const source = response.headers.get(WORKSPACE_CHECK_FORMAT_HEADER) === WORKSPACE_CHECK_STREAM_FORMAT
          ? await this.storeStream(selected, response, key, observer)
          : await this.storeLegacy(selected, response, key, observer)
        await this.requireProjectSetupBinding(request, project, selected)
        return this.exported(selected, source)
      }))
      return reply({ workspaceCheck: result }, created ? 201 : 200)
    })
  }

  private async requireProjectSetupBinding(request: WorkspaceCheckRequest, project?: ProjectSetupAdmission, intent?: WorkspaceCheckIntent) {
    if (!project) return
    if (!project.stillApproved()) throw new CheckError(409, "PROJECT_SETUP_APPROVAL_CHANGED")
    const binding = await this.eligible(request.expectedBindingID)
    if (binding.repository !== project.approval.profile.source.repository || (intent && JSON.stringify(binding) !== JSON.stringify(intent.binding))) {
      throw new CheckError(409, "PROJECT_SETUP_BINDING_MISMATCH")
    }
  }

  private async assertNativeOwner(requestID: string): Promise<void> {
    if (await this.ownerFor(requestID)) throw new CheckError(409, "WORKSPACE_CHECK_EMBEDDED_OWNER_CONFLICT")
  }

  /** Export a committed snapshot from the trusted server-selected Stow source. */
  async exportForTurn(requestInput: WorkspaceCheckRequest, ownerInput: WorkspaceCheckTurnOwner,
    authorize?: () => Promise<void>): Promise<WorkspaceCheckIntent> {
    const embeddedSource = this.options.embeddedSource
    if (!embeddedSource) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
    const request = parseWorkspaceCheckRequest(requestInput)
    if (isWorkspaceProjectSetupArgv(request.argv)) throw new CheckError(409, "PROJECT_SETUP_REQUIRES_TYPED_INTENT")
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
    if (!intent || !retainedOwner || !sameWorkspaceCheckRequest(intent, request) || !this.sameOwner(retainedOwner, owner)) {
      throw new CheckError(409, "WORKSPACE_CHECK_REQUEST_CONFLICT")
    }
    await this.assertActiveTurn(owner, intent.binding)
    if (intent.status === "exported") return intent
    const recovered = await this.storedSource(intent)
    if (!recovered) return this.recoverEmbeddedSnapshot(intent, owner)
    const head = await this.embeddedHead(intent.binding)
    this.assertOwnerHead(head, owner, intent)
    return this.exported(intent, recovered)
  }

  private async recoverEmbeddedSnapshot(intent: WorkspaceCheckIntent, owner: WorkspaceCheckTurnOwner): Promise<WorkspaceCheckIntent> {
    const source = this.options.embeddedSource
    if (!source) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
    const before = await this.embeddedHead(intent.binding)
    this.assertOwnerHead(before, owner, intent)
    const snapshot = await within(source.snapshot(owner.revisionID, intent.binding), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot, { regularFilesOnly: false })
    if (JSON.stringify(verified.workspaceRepository) !== JSON.stringify(intent.binding) || verified.commit !== intent.commitOID || verified.tree !== before.tree) {
      throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    }
    const afterSnapshot = await this.embeddedHead(intent.binding)
    if (!this.sameEmbeddedHead(before, afterSnapshot)) throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    const key = await this.options.checkpoints.cryptoKey()
    if (!key) throw new CheckError(503, "WORKSPACE_CHECK_ENCRYPTION_REQUIRED")
    const { sourceReceipt, currentHead } = await this.saveEmbeddedSnapshot(intent, verified, key)
    if (!this.sameEmbeddedHead(afterSnapshot, currentHead)) throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    return this.exported(intent, sourceReceipt)
  }

  private assertOwnerHead(head: { revisionID: string; commit: string; tree: string }, owner: WorkspaceCheckTurnOwner, intent: WorkspaceCheckIntent): void {
    if (head.revisionID !== owner.revisionID || head.commit !== intent.commitOID || (intent.source && head.tree !== intent.source.treeOID)) {
      throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    }
  }

  private async createEmbedded(request: WorkspaceCheckRequest, owner: WorkspaceCheckTurnOwner, source: EmbeddedWorkspaceCheckSource): Promise<WorkspaceCheckIntent> {
    let binding: WorkspaceCheckIntent["binding"]
    try { binding = parseWorkspaceRepositoryReceipt((await this.options.store.get()).workspaceRepository) }
    catch { throw new CheckError(409, "WORKSPACE_CHECK_REQUIRES_BOUND_REPOSITORY") }
    if (binding.bindingID !== request.expectedBindingID) throw new CheckError(409, "WORKSPACE_CHECK_BINDING_CONFLICT")
    await this.assertActiveTurn(owner, binding)
    const [initialHead, snapshot] = await Promise.all([this.embeddedHead(binding), within(source.snapshot(owner.revisionID, binding), WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)])
    this.checkEmbeddedHead(initialHead, owner, request)
    const verified = await verifyWorkspaceCheckSnapshot(snapshot, { regularFilesOnly: false })
    if (JSON.stringify(verified.workspaceRepository) !== JSON.stringify(binding) || verified.commit !== request.commitOID || verified.tree !== initialHead.tree) {
      throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    }
    const fencedHead = await this.embeddedHead(binding)
    if (!this.sameEmbeddedHead(initialHead, fencedHead)) throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    const key = await this.options.checkpoints.cryptoKey()
    if (!key) throw new CheckError(503, "WORKSPACE_CHECK_ENCRYPTION_REQUIRED")
    const intent = await this.persistEmbeddedIntent(request, owner, binding)
    const { sourceReceipt, currentHead } = await this.saveEmbeddedSnapshot(intent, verified, key)
    if (!this.sameEmbeddedHead(fencedHead, currentHead)) throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
    return this.exported(intent, sourceReceipt)
  }

  private checkEmbeddedHead(head: { revisionID: string; commit: string; tree: string }, owner: WorkspaceCheckTurnOwner, request: WorkspaceCheckRequest): void {
    if (head.revisionID !== owner.revisionID || head.commit !== request.commitOID) throw new CheckError(409, "WORKSPACE_CHECK_SOURCE_CONFLICT")
  }

  private async persistEmbeddedIntent(request: WorkspaceCheckRequest, owner: WorkspaceCheckTurnOwner, binding: WorkspaceCheckIntent["binding"]): Promise<WorkspaceCheckIntent> {
    const intent = parseWorkspaceCheckIntent({ ...request, schemaVersion: 1, binding, status: "requested", checksNotRun: true,
      mode: "committed_only", createdAt: Date.now(), source: null, worktreeChanges: "unverified" })
    await this.options.storage.transaction(async txn => {
      if (await txn.get(this.key(request.requestID)) !== undefined || await txn.get(this.ownerKey(request.requestID)) !== undefined) {
        throw new CheckError(409, "WORKSPACE_CHECK_REQUEST_CONFLICT")
      }
      if ((await txn.list({ prefix: ROW_PREFIX, limit: MAX_INTENTS + 1 })).size >= MAX_INTENTS) throw new CheckError(429, "WORKSPACE_CHECK_INTENT_LIMIT")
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
    if (!embeddedSource) throw new CheckError(503, "WORKSPACE_CHECK_HEAD_UNAVAILABLE")
    const head = await within(embeddedSource.head(binding), 10_000)
    if (!head || typeof head.revisionID !== "string" || !UUID.test(head.revisionID) || !isOID(head.commit) || !isOID(head.tree) ||
      head.commit.length !== head.tree.length) throw new CheckError(503, "WORKSPACE_CHECK_HEAD_UNAVAILABLE")
    return head
  }

  private sameEmbeddedHead(left: { revisionID: string; commit: string; tree: string }, right: { revisionID: string; commit: string; tree: string }): boolean {
    return left.revisionID === right.revisionID && left.commit === right.commit && left.tree === right.tree
  }

  private async sourceMetadata(intent: WorkspaceCheckIntent, digest: string, extra: Record<string, string> = {}) {
    return archiveMetadata({ ...extra, encrypted: "1", kind: "workspace-check-source", requestID: intent.requestID,
      requestSHA256: await workspaceCheckRequestSHA256(intent), sourceSHA256: digest }, await this.options.checkpoints.keyId())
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
      this.matchSource(intent, value)
      observer?.identity?.(value)
      if (value.snapshotSHA256 !== digest) throw new Error("source digest mismatch")
      source = value
    }, observer?.stream, observer?.object)
    const customMetadata = await this.sourceMetadata(intent, digest, { sourceFormat: WORKSPACE_CHECK_STREAM_FORMAT, sourceBytes: String(bytes) })
    const fixed = new FixedLengthStream(encryptedLength(bytes))
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(WORKSPACE_CHECK_EXPORT_TIMEOUT_MS)])
    try {
      const piping = body.pipeThrough(verified).pipeThrough(encryptTransform(key)).pipeTo(fixed.writable, { signal })
      const storing = this.options.bucket.put(this.sourceKey(intent.requestID), fixed.readable, { customMetadata, onlyIf: { etagDoesNotMatch: "*" } })
        .then(result => { if (!result) throw new Error("source already exists") })
      await Promise.all([piping, storing])
      if (!source) throw new Error("source verification incomplete")
      return source as WorkspaceCheckSnapshotIdentity
    } catch {
      abort.abort()
      return this.recoverUpload(intent, digest, observer)
    }
  }

  private async recoverUpload(intent: WorkspaceCheckIntent, digest: string, observer?: WorkspaceCheckSourceObserver) {
    const acknowledged = await this.storedSource(intent, observer)
    if (!acknowledged || acknowledged.snapshotSHA256 !== digest) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
    return acknowledged
  }

  async freshness(intent: WorkspaceCheckIntent): Promise<Response> {
    let status: "current" | "stale" | "unknown" = "unknown"
    let observedCommitOID: string | null = null, observedTreeOID: string | null = null
    try {
      const owner = await this.ownerFor(intent.requestID)
      if (owner) return await this.embeddedFreshness(intent, owner)
      const binding = parseWorkspaceRepositoryReceipt((await this.options.store.get()).workspaceRepository)
      if (JSON.stringify(binding) !== JSON.stringify(intent.binding)) status = "stale"
      else {
        const { commit, tree } = await this.options.useWarmRuntime(() => this.readHead(intent.binding, { target: intent.target }))
        observedCommitOID = commit
        observedTreeOID = tree
        status = commit === intent.commitOID && (!intent.source || tree === intent.source.treeOID) ? "current" : "stale"
      }
    } catch { /* Missing/cold/unverifiable runtime is unknown, never fresh. */ }
    return freshnessResponse(intent, status, observedCommitOID, observedTreeOID)
  }

  private async embeddedFreshness(intent: WorkspaceCheckIntent, owner: WorkspaceCheckTurnOwner): Promise<Response> {
    let status: "current" | "stale" | "unknown" = "unknown"
    let observedCommitOID: string | null = null, observedTreeOID: string | null = null
    try {
      const binding = parseWorkspaceRepositoryReceipt((await this.options.store.get()).workspaceRepository)
      if (JSON.stringify(binding) !== JSON.stringify(intent.binding)) status = "stale"
      else if (this.options.embeddedSource) {
        const head = await this.embeddedHead(intent.binding)
        observedCommitOID = head.commit
        observedTreeOID = head.tree
        status = head.revisionID === owner.revisionID && head.commit === intent.commitOID &&
          (!intent.source || head.tree === intent.source.treeOID) ? "current" : "stale"
      }
    } catch { /* Missing source authority remains unknown, never fresh. */ }
    return freshnessResponse(intent, status, observedCommitOID, observedTreeOID)
  }

  private async readHead(binding: WorkspaceCheckIntent["binding"], options: CheckReadOptions = {}): Promise<{ commit: string; tree: string }> {
    const { signal = AbortSignal.timeout(10_000), ancestor, target } = options
    const path = target === "bound_base" ? WORKSPACE_BASE_CHECK_HEAD_PATH : "/workspace/checks/head"
    const response = await within(this.options.control().fetch(`http://container${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceRepository: binding, ancestor }),
      signal, redirect: "manual",
    }), 10_000)
    if (!response.ok) { cancel(response.body); throw new CheckError(409, "WORKSPACE_CHECK_HEAD_UNAVAILABLE") }
    const head = checkedHead(await readJSON(response.body, 16 * 1024, 10_000), binding)
    if (target === "bound_base" && head.commit !== binding.baseCommit) throw new CheckError(409, "WORKSPACE_CHECK_HEAD_UNAVAILABLE")
    return head
  }

  /** Sample committed metadata from a warm checkout for review without creating a check. */
  async reviewHead(binding: WorkspaceCheckIntent["binding"], ancestor?: string): Promise<{ commit: string; tree: string; observedAt: number } | null> {
    if (!this.options.isWarm()) return null
    const signal = AbortSignal.timeout(10_000)
    try {
      const head = await within(this.options.useWarmRuntime(() => {
        signal.throwIfAborted()
        return this.readHead(binding, { signal, ancestor })
      }), 10_000)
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
    if (!this.options.isWarm()) throw new Error("Warm workspace unavailable.")
    const signal = AbortSignal.timeout(30_000)
    return within(this.options.useWarmRuntime(async () => {
      signal.throwIfAborted()
      const response = await this.options.control().fetch(`http://container${path}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceRepository: binding, ...revision }), signal, redirect: "manual",
      })
      if (response.status === 200 && response.headers.get("content-type") === type) {
        return response.body ? readWorkspaceCheckBytes(response.body, limit) : new Uint8Array(0)
      }
      cancel(response.body)
      if (response.status === 409 || response.status === 413) throw new WorkspacePatchExportError(response.status)
      throw new Error("Workspace review evidence unavailable.")
    }))
  }

  async currentBindingMatches(binding: WorkspaceCheckIntent["binding"]): Promise<boolean> {
    return matchingWorkspaceBinding(await this.options.store.get(), binding)
  }

  /** Selects committed metadata from an already warm, idle, bound checkout. */
  async currentHead(target?: WorkspaceCheckRequest["target"]): Promise<{ binding: WorkspaceCheckIntent["binding"]; commit: string }> {
    return this.options.admission(async () => {
      const state = await this.options.store.get()
      const binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository)
      await this.eligible(binding.bindingID)
      if (!this.options.isWarm()) throw new CheckError(409, "WORKSPACE_CHECK_RUNTIME_NOT_WARM")
      return this.options.usage(() => this.options.useWarmRuntime(async () => {
        const head = await this.readHead(binding, { target })
        return { binding, commit: head.commit }
      }))
    })
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const segments = new URL(request.url).pathname.split("/").filter(Boolean)
      const id = segments[2], operation = segments[3]
      if (segments.length === 2) {
        if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
        if (!request.body) throw new WorkspaceCheckValidationError()
        return await this.create(publicCheckRequest(await readJSON(request.body, 16 * 1024)))
      }
      if (!id || !UUID.test(id)) throw new CheckError(400, "INVALID_WORKSPACE_CHECK")
      if (segments.length > 4 || (operation !== undefined && operation !== "source" && operation !== "freshness")) throw new CheckError(404, "WORKSPACE_CHECK_NOT_FOUND")
      if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } })
      const intent = await this.get(id)
      if (!intent) throw new CheckError(404, "WORKSPACE_CHECK_NOT_FOUND")
      if (!operation) return reply({ workspaceCheck: intent })
      if (operation === "freshness") return await this.freshness(intent)
      if (intent.status !== "exported") throw new CheckError(409, "WORKSPACE_CHECK_NOT_EXPORTED")
      return await this.options.admission(async () => {
        const retained = await this.get(id)
        if (!retained || retained.status !== "exported") throw new CheckError(404, "WORKSPACE_CHECK_NOT_FOUND")
        const source = await this.storedSource(retained)
        if (!source) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
        const headers = { "content-type": "application/json", "cache-control": "no-store" }
        if ("canonicalJSON" in source) return new Response(source.canonicalJSON, { headers })
        const object = await this.options.bucket.get(this.sourceKey(id), { onlyIf: { etagMatches: source.etag } })
        if (!object || !("body" in object)) throw new CheckError(503, "WORKSPACE_CHECK_SOURCE_UNAVAILABLE")
        const clear = await this.options.checkpoints.decryptBody(object.body, true, object.customMetadata)
        return new Response(clear, { headers })
      })
    } catch (error) {
      if (error instanceof CheckError) return reply({ error: "Workspace check operation could not be completed.", code: error.code }, error.status)
      if (error instanceof WorkspaceCheckValidationError || error instanceof SyntaxError) return reply({ error: "Workspace check metadata is invalid.", code: "INVALID_WORKSPACE_CHECK" }, 400)
      return reply({ error: "Workspace check data is unavailable or could not be verified.", code: "WORKSPACE_CHECK_UNAVAILABLE" }, 503)
    }
  }

  /** Called only by the existing guarded hard reset/delete lifecycle. */
  async clear(): Promise<void> {
    const [intents, owners] = await Promise.all([this.options.storage.list({ prefix: ROW_PREFIX }), this.options.storage.list({ prefix: OWNER_PREFIX })])
    await Promise.all([...intents.keys(), ...owners.keys()].map(key => this.options.storage.delete(key)))
    await Promise.all([this.offlineSetupReports.clear(), this.projectSetupReports.clear()])
  }
}
