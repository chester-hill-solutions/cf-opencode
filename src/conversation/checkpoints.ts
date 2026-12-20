import { archiveKeyRing, configuredMasters, selectArchiveKey } from "./archive-keys"
import { archiveMetadata } from "../archive-metadata"
import { archiveKeyId } from "../vault"
import { plaintextArchivesAllowed, type ArchivePolicyEnv } from "../archive-policy"
import {
  decryptTransform,
  encryptBytes,
  encryptTransform,
  encryptedLength,
} from "../archive-crypto"
import type { ContainerPort } from "../opencode"
import { withRetries } from "../retry"
import { traceId, withSpan } from "../telemetry"
import { emitConversationTelemetry, type ConversationTelemetryInput } from "./telemetry"
import { ConversationStore, type CheckpointManifest, type ConversationState } from "../state"
import { checkpointFailure, ConversationSourceCheckpoint, type SourceCaptureResult } from "./source-checkpoint"
import type { CheckpointFailure } from "../workspace-source-checkpoint"
import type { QuotaRefusal } from "../tenancy-quota-contract"
import type { QuotaStorageHandle, QuotaStoragePort } from "./quota-types"
import { nextArchiveCursor, type ArchiveObject, type ArchiveObjectInfo, type ArchiveRepository } from "./archive-repository"
export { isSourceCheckpointPath } from "./source-checkpoint"

/** Named storage-quota refusal; thrown before any R2 put commits. */
export class StorageQuotaRefusedError extends Error {
  constructor(readonly refusal: QuotaRefusal) {
    super(refusal.error)
    this.name = "StorageQuotaRefusedError"
  }
}

const CHECKPOINT_RETRY_MS = 30_000
const CHECKPOINT_RETRY_LIMIT = 3
const CHECKPOINT_KEEP = 5
/** Archiving a large bound workspace legitimately takes minutes. */
const CHECKPOINT_ARCHIVE_TIMEOUT_MS = 600_000

export interface CheckpointRetryPort {
  schedule(at: number, reason: string): Promise<void>
  cancel(): Promise<void>
}

export interface ConversationCheckpointsOptions {
  conversationID: string
  workspaceID: string
  store: ConversationStore
  storage: DurableObjectStorage
  bucket: ArchiveRepository
  archiveEnv: ArchivePolicyEnv
  quota?: QuotaStoragePort
  getControl(): Promise<ContainerPort>
  withRuntimeUse?<T>(task: () => Promise<T>): Promise<T>
  retry: CheckpointRetryPort
  count(name: string): Promise<void>
  deliverError(message: string): Promise<unknown>
}

export interface RestorableCheckpoint {
  workspace: ArchiveObject
  state: ArchiveObject | null
  split: boolean
}

type MarkArchivePhase = (phase: CheckpointFailure["phase"]) => void
type ArchiveKeys = { workspace: string; state: string }

/** Owns checkpoint archive crypto, publication ordering, retries, and pruning. */
export class ConversationCheckpoints {
  private checkpointTail: Promise<void> = Promise.resolve()
  readonly source: ConversationSourceCheckpoint

  constructor(private readonly options: ConversationCheckpointsOptions) {
    this.source = new ConversationSourceCheckpoint({
      store: options.store, bucket: options.bucket, prefix: () => this.prefix(), control: () => options.getControl(),
      quota: options.quota,
      archiveKey: () => this.cryptoKey(), keyId: () => this.keyId(),
      decrypt: (body, encrypted, metadata) => this.decryptBody(body, encrypted, metadata),
      allowsPlaintext: () => plaintextArchivesAllowed(options.archiveEnv),
    })
  }

  async captureSourceWhenQuiescent(control: () => Promise<ContainerPort>): Promise<SourceCaptureResult> {
    const state = await this.options.store.get()
    if (state.turnID || state.budgetReservation || state.phase === "running" || state.phase === "admitting") return { saved: false }
    return this.source.captureResult(control)
  }

  private emitTelemetry(input: Omit<ConversationTelemetryInput, "conversationID">): void {
    emitConversationTelemetry({ ...input, conversationID: this.options.conversationID }, undefined, traceId)
  }

  private prefix(): string {
    return `workspaces/${this.options.conversationID}/`
  }

  private assertOwnedKey(key: string): void {
    if (!key.startsWith(this.prefix())) {
      throw new Error("checkpoint object does not belong to this conversation")
    }
  }

  async latest(): Promise<RestorableCheckpoint | null> {
    const state = await this.options.store.get()
    const manifest = state.checkpointManifest
    if (manifest?.workspace) {
      return this.readManifest(manifest)
    }
    if (state.checkpointKey) {
      this.assertOwnedKey(state.checkpointKey)
      const recorded = await this.options.bucket.get(state.checkpointKey)
      if (!recorded) throw new Error(`recorded checkpoint is missing: ${state.checkpointKey}`)
      return { workspace: recorded, state: null, split: false }
    }
    return null
  }

  private async readManifest(manifest: CheckpointManifest): Promise<RestorableCheckpoint> {
    this.assertOwnedKey(manifest.workspace.key)
    if (manifest.state) this.assertOwnedKey(manifest.state.key)
    const workspace = await this.options.bucket.get(manifest.workspace.key)
    if (!workspace) {
      this.emitTelemetry({ event: "checkpoint.manifest.missing", reasonCode: "workspace_archive_missing" })
      throw new Error(`checkpoint manifest workspace is missing: ${manifest.workspace.key}`)
    }
    const stateObject = manifest.state ? await this.options.bucket.get(manifest.state.key) : null
    if (manifest.state && !stateObject) {
      this.emitTelemetry({ event: "checkpoint.manifest.missing", reasonCode: "state_archive_missing" })
      throw new Error(`checkpoint manifest state is missing: ${manifest.state.key}`)
    }
    if (!manifest.state || !stateObject) return { workspace, state: null, split: true }
    if (manifest.workspace.key === manifest.state.key) throw new Error("split checkpoint is incomplete")
    const [verifiedWorkspace, verifiedState] = await Promise.all([
      this.reopenVerified(manifest.workspace, workspace),
      this.reopenVerified(manifest.state, stateObject),
    ])
    return { workspace: verifiedWorkspace, state: verifiedState, split: true }
  }

  /** Validate both portable archives without buffering their plaintext in memory. */
  async verifySplitArchive(manifest: CheckpointManifest, requireEncrypted = false): Promise<void> {
    if (!manifest.state || manifest.workspace.key === manifest.state.key) throw new Error("split checkpoint is incomplete")
    for (const part of [manifest.workspace, manifest.state]) {
      this.validatePart(part)
      if (!part.encrypted && (requireEncrypted || !plaintextArchivesAllowed(this.options.archiveEnv))) {
        throw new Error("plaintext checkpoint archives are disabled")
      }
      const object = await this.options.bucket.get(part.key)
      if (!object) throw new Error("split checkpoint object does not match its manifest")
      await this.verifyPart(part, object)
    }
  }

  async objects(): Promise<ArchiveObjectInfo[]> {
    const objects: ArchiveObjectInfo[] = []
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    do {
      const page = await this.options.bucket.list({ prefix: this.prefix(), cursor })
      objects.push(...page.objects)
      cursor = nextArchiveCursor(page, seenCursors)
    } while (cursor)
    return objects
  }
  async deleteAll(): Promise<void> {
    const prefix = this.prefix()
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    do {
      const page = await this.options.bucket.list({ prefix, cursor })
      cursor = nextArchiveCursor(page, seenCursors)
      for (const object of page.objects) {
        await Promise.all([
          this.options.bucket.delete(object.key),
          this.options.quota?.release(object.key),
        ])
      }
    } while (cursor)
    const legacyKey = `workspaces/${this.options.conversationID}.tar.gz`
    await this.options.bucket.delete(legacyKey)
    await this.options.quota?.release(legacyKey)
  }

  async cryptoKey(): Promise<CryptoKey | undefined> {
    const env = this.options.archiveEnv
    if (configuredMasters(env).length === 0) {
      if (plaintextArchivesAllowed(env)) return undefined
      throw new Error(
        "VAULT_MASTER_KEY is required to encrypt checkpoints; set it or explicitly allow plaintext archives",
      )
    }
    return (await archiveKeyRing(env, this.options.workspaceID)).active.key
  }

  /** Identity of the key new archives are sealed with, for rotation. */
  async keyId(): Promise<string | undefined> {
    const master = this.options.archiveEnv.VAULT_MASTER_KEY
    return master ? archiveKeyId(master, this.options.workspaceID) : undefined
  }

  async decryptBody(body: ReadableStream, encrypted: boolean, metadata?: { keyId?: string }): Promise<ReadableStream> {
    if (!encrypted) return body
    const ring = await archiveKeyRing(this.options.archiveEnv, this.options.workspaceID)
    return body.pipeThrough(decryptTransform(selectArchiveKey(ring, metadata?.keyId).key))
  }

  // Drain and authenticate before replacing either part. Reopen the same
  // immutable version instead of teeing an unbounded archive in memory.
  private async reopenVerified(part: CheckpointManifest["workspace"], object: ArchiveObject) {
    this.validatePart(part)
    if (!part.encrypted && !plaintextArchivesAllowed(this.options.archiveEnv)) {
      throw new Error("plaintext checkpoint archives are disabled")
    }
    await this.verifyPart(part, object)
    const reopened = await this.options.bucket.get(part.key)
    if (!object.version || reopened?.version !== object.version || reopened.key !== part.key) {
      throw new Error("checkpoint archive changed after verification")
    }
    return reopened
  }

  private async verifyPart(part: CheckpointManifest["workspace"], object: ArchiveObject): Promise<void> {
    if (object.key !== part.key || object.size !== part.size || object.customMetadata?.encrypted !== (part.encrypted ? "1" : "0")) {
      throw new Error("split checkpoint object does not match its manifest")
    }
    const clear = await this.decryptBody(object.body, part.encrypted, object.customMetadata)
    let bytes = 0
    await clear.pipeTo(new WritableStream<Uint8Array>({
      write(chunk) {
        bytes += chunk.byteLength
        if (!Number.isSafeInteger(bytes)) throw new Error("split checkpoint archive is too large")
      },
    }))
    if (bytes === 0) throw new Error("split checkpoint archive is empty")
    if (!part.encrypted && bytes !== part.size) throw new Error("split checkpoint archive is truncated")
  }

  private validatePart(part: CheckpointManifest["workspace"]): void {
    if (!part.key.startsWith(this.prefix()) || !Number.isSafeInteger(part.size) || part.size <= 0 ||
      typeof part.encrypted !== "boolean") throw new Error("split checkpoint metadata is invalid")
  }

  async retry(): Promise<boolean> {
    const state = await this.options.store.get()
    if (!state.checkpointPending) return false
    if ((state.phase ?? "idle") !== "idle") return false
    const attempts = state.checkpointAttempts ?? 0
    if (attempts >= CHECKPOINT_RETRY_LIMIT) {
      await this.options.store.patch({ checkpointPending: undefined, checkpointAttempts: undefined, checkpointRetryAt: undefined })
      await this.options.retry.cancel()
      this.emitTelemetry({ event: "checkpoint.abandoned", attempt: attempts, result: "blocked", reasonCode: "retry_limit" })
      await this.options.deliverError("workspace checkpoint failed repeatedly; recent changes may not be recoverable").catch(() => {})
      return false
    }
    const saved = await this.capture()
    if (saved) {
      await this.options.store.patch({ checkpointPending: undefined, checkpointAttempts: undefined, checkpointRetryAt: undefined })
      await this.options.retry.cancel()
      this.emitTelemetry({ event: "checkpoint.recovered", attempt: attempts, result: "succeeded" })
      return false
    }
    await this.options.store.patch({ checkpointAttempts: attempts + 1 })
    this.emitTelemetry({ event: "checkpoint.retry", attempt: attempts + 1, reasonCode: "retry_scheduled" })
    return false
  }

  capture(): Promise<boolean> {
    const capture = () => this.captureOwned()
    return this.options.withRuntimeUse ? this.options.withRuntimeUse(capture) : capture()
  }

  /** Capture while the caller already owns runtime access, preserving the checkpoint publication fence. */
  async captureOwned(): Promise<boolean> {
    const previous = this.checkpointTail
    let release!: () => void
    this.checkpointTail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      await this.source.capture().catch(() => false)
      return await this.captureLocked()
    } finally {
      release()
    }
  }
  private async prune(): Promise<void> {
    const [objects, state] = await Promise.all([this.objects(), this.options.store.get()])
    const manifest = state.checkpointManifest
    const active = new Set([
      state.checkpointKey,
      manifest?.workspace.key,
      manifest?.state?.key,
    ].filter((key): key is string => Boolean(key)))
    const workspaceKeys: string[] = []
    const stateKeys: string[] = []
    for (const { key } of objects) {
      const basename = key.slice(this.prefix().length)
      if (/^workspace-\d+\.tar\.gz$/.test(basename)) workspaceKeys.push(key)
      else if (/^state-\d+\.tar\.gz$/.test(basename)) stateKeys.push(key)
    }
    workspaceKeys.sort()
    stateKeys.sort()
    const keep = (keys: string[]) => new Set([
      ...keys.slice(Math.max(0, keys.length - CHECKPOINT_KEEP)),
      ...keys.filter((key) => active.has(key)),
    ])
    const retained = new Set([...keep(workspaceKeys), ...keep(stateKeys)])
    const stale = [...workspaceKeys, ...stateKeys].filter((key) => !retained.has(key))
    for (const key of stale) {
      await Promise.all([this.options.bucket.delete(key), this.options.quota?.release(key)])
    }
    if (stale.length) this.emitTelemetry({ event: "checkpoint.pruned", count: stale.length })
  }

  private async reserveUpload(key: string, bytes: number): Promise<QuotaStorageHandle | undefined> {
    const quota = this.options.quota
    if (!quota) return undefined
    const result = await quota.reserve(key, bytes)
    if (result.kind === "skipped") return undefined
    if (result.kind === "refused") throw new StorageQuotaRefusedError(result.refusal)
    if (result.kind === "unavailable") throw new Error(`storage quota authority unavailable: ${result.reason}`)
    return result.handle
  }

  private async revertUpload(key: string, handle: QuotaStorageHandle | undefined): Promise<void> {
    await this.options.quota?.revert(key, handle).catch(() => undefined)
  }
  private async putEncryptedPart(input: {
    key: string; response: Response; body: ReadableStream; cryptoKey: CryptoKey; length: number; metadata: R2PutOptions
  }): Promise<{ bytes: number; handle: QuotaStorageHandle | undefined }> {
    const { key, response, body, cryptoKey, length, metadata } = input
    if (Number.isFinite(length) && length > 0) {
      const bytes = encryptedLength(length)
      const handle = await this.reserveUpload(key, bytes)
      try {
        const sealed = body.pipeThrough(encryptTransform(cryptoKey))
        const fixed = new FixedLengthStream(bytes)
        const piping = sealed.pipeTo(fixed.writable)
        await Promise.all([this.options.bucket.put(key, fixed.readable, metadata), piping])
      } catch (error) { await this.revertUpload(key, handle); throw error }
      return { bytes, handle }
    }
    const plain = new Uint8Array(await response.arrayBuffer())
    const sealed = await encryptBytes(plain, cryptoKey)
    const handle = await this.reserveUpload(key, sealed.byteLength)
    try { await this.options.bucket.put(key, sealed, metadata) } catch (error) {
      await this.revertUpload(key, handle); throw error
    }
    return { bytes: sealed.byteLength, handle }
  }

  private async putPlainPart(input: {
    key: string; response: Response; body: ReadableStream; length: number; metadata: R2PutOptions
  }): Promise<{ bytes: number; handle: QuotaStorageHandle | undefined }> {
    const { key, response, body, length, metadata } = input
    if (Number.isFinite(length) && length > 0) {
      const handle = await this.reserveUpload(key, length)
      try {
        const counted = countedStream(body)
        const fixed = new FixedLengthStream(length)
        const piping = counted.stream.pipeTo(fixed.writable)
        await Promise.all([this.options.bucket.put(key, fixed.readable, metadata), piping])
        return { bytes: counted.bytes(), handle }
      } catch (error) { await this.revertUpload(key, handle); throw error }
    }
    const buffer = await response.arrayBuffer()
    const handle = await this.reserveUpload(key, buffer.byteLength)
    try { await this.options.bucket.put(key, buffer, metadata) } catch (error) {
      await this.revertUpload(key, handle); throw error
    }
    return { bytes: buffer.byteLength, handle }
  }

  private async uploadPart(
    key: string,
    response: Response,
    cryptoKey: CryptoKey | undefined,
    keyId?: string,
  ): Promise<number> {
    if (!response.body) throw new Error("checkpoint part has no body")
    const encrypted = Boolean(cryptoKey)
    const length = Number(response.headers.get("content-length"))
    const metadata = { customMetadata: archiveMetadata({ encrypted: encrypted ? "1" : "0" }, keyId) }
    const { bytes, handle } = cryptoKey
      ? await this.putEncryptedPart({ key, response, body: response.body, cryptoKey, length, metadata })
      : await this.putPlainPart({ key, response, body: response.body, length, metadata })
    const stored = await this.options.bucket.head(key)
    if (!stored) {
      await this.revertUpload(key, handle)
      throw new Error("checkpoint upload disappeared")
    }
    if (stored.size !== bytes) {
      await this.options.bucket.delete(key)
      await this.revertUpload(key, handle)
      throw new Error(`checkpoint size mismatch: ${stored.size} != ${bytes}`)
    }
    return bytes
  }

  private async requirePart(part: { key: string } | undefined, kind: "workspace" | "state"): Promise<void> {
    if (!part) return
    const head = await this.options.bucket.head(part.key)
    if (head) return
    this.emitTelemetry({
      event: "checkpoint.missing",
      reasonCode: kind === "workspace" ? "workspace_archive_missing" : "state_archive_missing",
    })
    await this.options.store.patch(
      kind === "workspace"
        ? { checkpointFingerprint: undefined, checkpointKey: undefined }
        : { checkpointStateFingerprint: undefined },
    )
    throw new Error("checkpoint was skipped but the archive is missing")
  }

  private async captureLegacyWorkspace(response: Response, state: ConversationState, key: string, cryptoKey?: CryptoKey): Promise<number | undefined> {
    if (response.status === 204) {
      await this.requirePart(state.checkpointKey ? { key: state.checkpointKey } : undefined, "workspace")
      return undefined
    }
    if (!response.ok) throw archiveResponseError("workspace", response)
    const bytes = await this.uploadPart(key, response, cryptoKey, await this.keyId())
    const fingerprint = response.headers.get("x-workspace-fingerprint")
    await this.options.store.patch({ checkpointSize: bytes, checkpointKey: key, checkpointManifest: undefined,
      checkpointEncrypted: Boolean(cryptoKey), ...(fingerprint ? { checkpointFingerprint: fingerprint } : {}) })
    await this.prune()
    return bytes
  }

  private async captureStatePart(response: Response, manifest: CheckpointManifest | undefined, key: string, cryptoKey?: CryptoKey) {
    const fingerprint = response.headers.get("x-state-fingerprint") ?? manifest?.stateFingerprint
    if (response.status === 204) {
      if (!manifest?.state) {
        await this.options.store.patch({ checkpointStateFingerprint: undefined })
        throw new Error("state checkpoint was skipped but no archive exists")
      }
      await this.requirePart(manifest.state, "state")
      return { part: manifest.state, fingerprint, uploaded: false }
    }
    if (response.status === 404) return { uploaded: false }
    if (!response.ok) throw archiveResponseError("state", response)
    const size = await this.uploadPart(key, response, cryptoKey, await this.keyId())
    return { part: { key, size, encrypted: Boolean(cryptoKey) }, fingerprint, uploaded: true }
  }

  private async captureArchive(keys: ArchiveKeys, markPhase: MarkArchivePhase, cryptoKey?: CryptoKey): Promise<number | undefined> {
    markPhase("prepare")
    const [state, control] = await Promise.all([this.options.store.get(), this.options.getControl()])
    const matching = state.checkpointEncrypted === Boolean(cryptoKey)
    markPhase("workspace")
    const response = await requestArchive(control, "workspace", matching ? state.checkpointFingerprint : undefined)
    if (response.headers.get("x-aboiteau-checkpoint") !== "split") {
      return this.captureLegacyWorkspace(response, state, keys.workspace, cryptoKey)
    }

    const manifest = state.checkpointManifest
    const workspacePart = await this.captureWorkspacePart(response, manifest?.workspace, keys.workspace, cryptoKey)
    markPhase("state")
    const stateResponse = await requestArchive(control, "state", matching ? state.checkpointStateFingerprint : undefined)
    const { part: statePart, fingerprint: stateFingerprint, uploaded: uploadedState } = await this.captureStatePart(stateResponse, manifest, keys.state, cryptoKey)
    markPhase("publish")
    if (response.status === 204 && !uploadedState) return undefined

    const fingerprint = response.headers.get("x-workspace-fingerprint") ?? manifest?.fingerprint
    return this.publishSplitArchive({ workspace: workspacePart, state: statePart, fingerprint, stateFingerprint }, Boolean(cryptoKey))
  }

  private async publishSplitArchive(parts: Omit<CheckpointManifest, "createdAt">, encrypted: boolean): Promise<number> {
    const { workspace, state, fingerprint, stateFingerprint } = parts
    const manifest: CheckpointManifest = { workspace, createdAt: Date.now(), ...(state ? { state } : {}),
      ...(fingerprint ? { fingerprint } : {}), ...(stateFingerprint ? { stateFingerprint } : {}) }
    const bytes = workspace.size + (state?.size ?? 0)
    await this.options.store.patch({ checkpointManifest: manifest, checkpointKey: workspace.key, checkpointSize: bytes, checkpointEncrypted: encrypted,
      ...(fingerprint ? { checkpointFingerprint: fingerprint } : {}), ...(stateFingerprint ? { checkpointStateFingerprint: stateFingerprint } : {}) })
    await this.prune()
    return bytes
  }

  private async captureWorkspacePart(response: Response, current: CheckpointManifest["workspace"] | undefined, key: string, cryptoKey?: CryptoKey) {
    if (response.status === 204) {
      if (!current) {
        await this.options.store.patch({ checkpointFingerprint: undefined })
        throw new Error("checkpoint was skipped but no manifest exists")
      }
      await this.requirePart(current, "workspace")
      return current
    }
    if (!response.ok) throw archiveResponseError("workspace", response)
    const size = await this.uploadPart(key, response, cryptoKey, await this.keyId())
    return { key, size, encrypted: Boolean(cryptoKey) }
  }

  private async captureLocked(): Promise<boolean> {
    return withSpan("conversation.checkpoint", async (span) => {
      const startedAt = Date.now()
      const prefix = this.prefix()
      const keys = { workspace: `${prefix}workspace-${startedAt}.tar.gz`, state: `${prefix}state-${startedAt}.tar.gz` }
      let phase: CheckpointFailure["phase"] = "prepare"
      const markPhase: MarkArchivePhase = (next) => { phase = next }
      this.emitTelemetry({ event: "checkpoint.started" })
      try {
        const cryptoKey = await this.cryptoKey()
        const bytes = await withRetries(() => this.captureArchive(keys, markPhase, cryptoKey), {
          attempts: 3, delayMs: 1000, shouldRetry: error => !(error instanceof StorageQuotaRefusedError),
        })
        const outcome = bytes === undefined ? "skipped" : "saved"
        if (bytes !== undefined) span.setAttribute("checkpoint.bytes", bytes)
        void this.options.count(`checkpoint.${outcome}`)
        await this.options.store.patch({
          checkpointPending: undefined,
          checkpointAttempts: undefined,
          checkpointRetryAt: undefined,
          workspaceCheckpointFailure: undefined,
        })
        this.emitTelemetry({
          event: outcome === "saved" ? "checkpoint.saved" : "checkpoint.skipped",
          result: outcome === "saved" ? "succeeded" : "skipped",
          durationMs: Date.now() - startedAt,
          ...(bytes === undefined ? {} : { bytes }),
        })
        return true
      } catch (err) {
        span.setAttribute("checkpoint.failed", true)
        void this.options.count("checkpoint.failed")
        this.emitTelemetry({
          event: "checkpoint.failed",
          result: "failed",
          reasonCode: "capture_failed",
          durationMs: Date.now() - startedAt,
        })
        const retryAt = Date.now() + CHECKPOINT_RETRY_MS
        await this.options.storage.transaction(async () => {
          await this.options.store.patch({ checkpointPending: true, checkpointRetryAt: retryAt, workspaceCheckpointFailure: checkpointFailure(phase, err) })
          await this.options.retry.schedule(retryAt, "checkpoint-upload-retry")
        })
        return false
      }
    })
  }
}

function requestArchive(control: ContainerPort, part: "workspace" | "state", since?: string): Promise<Response> {
  return control.fetch(`http://container/checkpoint?part=${part}&since=${encodeURIComponent(since ?? "")}`, {
    signal: AbortSignal.timeout(CHECKPOINT_ARCHIVE_TIMEOUT_MS),
  })
}

function archiveResponseError(part: "workspace" | "state", response: Response): Error {
  return new Error(response.status === 504 ? `${part} checkpoint timed out` : `${part} checkpoint returned ${response.status}`)
}

function countedStream(stream: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>
  bytes: () => number
} {
  let bytes = 0
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      controller.enqueue(chunk)
    },
  })
  return { stream: stream.pipeThrough(transform), bytes: () => bytes }
}
