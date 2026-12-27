import { archiveKeyRing, configuredMasters, selectArchiveKey } from "./archive-keys"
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
import { checkpointsBackend as backend } from "../blood/api-checkpoints"
import type { CheckpointsEffectJson } from "../blood/api-checkpoints"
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
    if (!backend.checkpointsSourceQuiescent({ state })) return { saved: false }
    return this.source.captureResult(control)
  }

  private emitTelemetry(input: Omit<ConversationTelemetryInput, "conversationID">): void {
    emitConversationTelemetry({ ...input, conversationID: this.options.conversationID }, undefined, traceId)
  }

  private emitCheckpointTelemetry(input: Omit<ConversationTelemetryInput, "conversationID">): void {
    if (input.event === "checkpoint.saved") this.emitTelemetry({ ...input, event: "checkpoint.saved" })
    else if (input.event === "checkpoint.skipped") this.emitTelemetry({ ...input, event: "checkpoint.skipped" })
    else if (input.event === "checkpoint.failed") this.emitTelemetry({ ...input, event: "checkpoint.failed" })
    else if (input.event === "checkpoint.retry") this.emitTelemetry({ ...input, event: "checkpoint.retry" })
    else if (input.event === "checkpoint.recovered") this.emitTelemetry({ ...input, event: "checkpoint.recovered" })
    else if (input.event === "checkpoint.abandoned") this.emitTelemetry({ ...input, event: "checkpoint.abandoned" })
  }

  private prefix(): string {
    return backend.checkpointsPrefix({ conversationID: this.options.conversationID }).prefix
  }

  private async applyEffects(effects: CheckpointsEffectJson[]): Promise<void> {
    const effect = effects[0]
    if (!effect) return
    if (effect.kind === "patch") await this.options.store.patch(effect.patch)
    else if (effect.kind === "retry-cancel") await this.options.retry.cancel()
    else if (effect.kind === "telemetry") this.emitCheckpointTelemetry(effect.input)
    else if (effect.kind === "count") void this.options.count(effect.name)
    else await this.options.deliverError(effect.message).catch(() => {})
    await this.applyEffects(effects.slice(1))
  }

  private assertOwnedKey(key: string): void {
    if (!key.startsWith(this.prefix())) {
      throw new Error("checkpoint object does not belong to this conversation")
    }
  }

  async latest(): Promise<RestorableCheckpoint | null> {
    const state = await this.options.store.get()
    const mode = backend.checkpointsLatestMode({ state })
    if (mode.kind === "manifest" && state.checkpointManifest) return this.readManifest(state.checkpointManifest)
    if (mode.kind === "recorded") {
      this.assertOwnedKey(mode.recordedKey)
      const recorded = await this.options.bucket.get(mode.recordedKey)
      if (!recorded) {
        const failure = backend.checkpointsLatestRecorded({ key: mode.recordedKey, present: false })
        throw new Error(failure.error)
      }
      return { workspace: recorded, state: null, split: false }
    }
    return null
  }

  private async readManifest(manifest: CheckpointManifest): Promise<RestorableCheckpoint> {
    this.assertOwnedKey(manifest.workspace.key)
    if (manifest.state) this.assertOwnedKey(manifest.state.key)
    const workspace = await this.options.bucket.get(manifest.workspace.key)
    if (!workspace) {
      const failure = backend.checkpointsLatestMissing({ kind: "workspace", key: manifest.workspace.key, present: false })
      this.emitTelemetry({ event: "checkpoint.manifest.missing", reasonCode: failure.reasonCode })
      throw new Error(failure.error)
    }
    const stateObject = manifest.state ? await this.options.bucket.get(manifest.state.key) : null
    if (manifest.state && !stateObject) {
      const failure = backend.checkpointsLatestMissing({ kind: "state", key: manifest.state.key, present: false })
      this.emitTelemetry({ event: "checkpoint.manifest.missing", reasonCode: failure.reasonCode })
      throw new Error(failure.error)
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
    const start = backend.checkpointsSplitVerifyStart({
      manifest,
      prefix: this.prefix(),
      requireEncrypted,
      masterPresent: Boolean(this.options.archiveEnv.VAULT_MASTER_KEY),
      allowPlaintext: this.options.archiveEnv.ALLOW_PLAINTEXT_ARCHIVES ?? "",
    })
    if (!start.ok) throw new Error(start.error)
    for (const part of start.parts) {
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
    // Validate the complete inventory before deleting objects or releasing quota.
    for (const object of await this.objects()) {
      await Promise.all([
        this.options.bucket.delete(object.key),
        this.options.quota?.release(object.key),
      ])
    }
    const { legacyKey } = backend.checkpointsPrefix({ conversationID: this.options.conversationID })
    await this.options.bucket.delete(legacyKey)
    await this.options.quota?.release(legacyKey)
  }

  async cryptoKey(): Promise<CryptoKey | undefined> {
    const env = this.options.archiveEnv
    const configured = configuredMasters(env).length > 0
    const gate = backend.checkpointsCryptoKeyGate({
      configured,
      masterPresent: Boolean(env.VAULT_MASTER_KEY),
      allowPlaintext: env.ALLOW_PLAINTEXT_ARCHIVES ?? "",
    })
    if (gate.action === "none") return undefined
    if (gate.action === "error") throw new Error(gate.error)
    return (await archiveKeyRing(env, this.options.workspaceID)).active.key
  }

  /** Identity of the key new archives are sealed with, for rotation. */
  async keyId(): Promise<string | undefined> {
    const master = this.options.archiveEnv.VAULT_MASTER_KEY
    return master ? archiveKeyId(master, this.options.workspaceID) : undefined
  }

  async decryptBody(body: ReadableStream, encrypted: boolean, metadata?: { keyId?: string }): Promise<ReadableStream> {
    if (!backend.checkpointsDecryptGate({ encrypted })) return body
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
    const mismatch = backend.checkpointsSplitObject({
      present: true, size: object.size, metadataEncrypted: object.customMetadata?.encrypted ?? null,
      expectedSize: part.size, encrypted: part.encrypted,
    })
    if (object.key !== part.key || !mismatch.ok) throw new Error("split checkpoint object does not match its manifest")
    const clear = await this.decryptBody(object.body, part.encrypted, object.customMetadata)
    let bytes = 0
    await clear.pipeTo(new WritableStream<Uint8Array>({
      write(chunk) {
        const step = backend.checkpointsSplitChunk({ bytes, chunkBytes: chunk.byteLength })
        if (step.tooLarge) throw new Error(step.error)
        bytes = step.bytes
      },
    }))
    const end = backend.checkpointsSplitEnd({ bytes })
    if (!end.ok) throw new Error(end.error)
    if (!part.encrypted && bytes !== part.size) throw new Error("split checkpoint archive is truncated")
  }

  private validatePart(part: CheckpointManifest["workspace"]): void {
    if (!part.key.startsWith(this.prefix()) || !Number.isSafeInteger(part.size) || part.size <= 0 ||
      typeof part.encrypted !== "boolean") throw new Error("split checkpoint metadata is invalid")
  }

  async retry(): Promise<boolean> {
    const state = await this.options.store.get()
    const gate = backend.checkpointsRetryGate({ state })
    if (gate.action === "noop") return false
    if (gate.action === "abandon") {
      const plan = backend.checkpointsRetryAbandon({ attempts: gate.attempts })
      await this.applyEffects(plan.effects)
      return plan.result
    }
    const saved = await this.capture()
    const result = backend.checkpointsRetryResult({ attempts: gate.attempts, saved })
    await this.applyEffects(result.effects)
    return result.result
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
    const plan = backend.checkpointsPrunePlan({
      prefix: this.prefix(),
      keys: objects.map((object) => object.key),
      state,
    })
    for (const key of plan.deleteKeys) {
      await Promise.all([this.options.bucket.delete(key), this.options.quota?.release(key)])
    }
    if (plan.count) this.emitTelemetry({ event: "checkpoint.pruned", count: plan.count })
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
    const body = response.body
    if (!body) {
      const gate = backend.checkpointsUploadGate({ hasBody: false, encrypted: Boolean(cryptoKey), contentLength: null })
      throw new Error(gate.error)
    }
    const gate = backend.checkpointsUploadGate({
      hasBody: true,
      encrypted: Boolean(cryptoKey),
      contentLength: response.headers.get("content-length"),
    })
    if (!gate.ok) throw new Error(gate.error)
    const encrypted = Boolean(cryptoKey)
    const metadata = { customMetadata: backend.checkpointsArchiveMetadata({ encrypted, keyId }).customMetadata }
    const length = gate.fixedLength
    const { bytes, handle } = cryptoKey
      ? await this.putEncryptedPart({ key, response, body, cryptoKey, length, metadata })
      : await this.putPlainPart({ key, response, body, length, metadata })
    const stored = await this.options.bucket.head(key)
    try { await this.verifyUpload(key, stored, bytes) } catch (error) {
      await this.revertUpload(key, handle)
      throw error
    }
    return bytes
  }

  private async verifyUpload(key: string, stored: { size: number } | null, bytes: number): Promise<void> {
    const check = backend.checkpointsUploadHead({
      present: Boolean(stored),
      storedSize: stored?.size ?? 0,
      bytes,
    })
    if (check.action === "delete-throw") await this.options.bucket.delete(key)
    if (check.action !== "ok") throw new Error(check.error)
  }

  private async requirePart(part: { key: string } | undefined, kind: "workspace" | "state"): Promise<void> {
    const lookup = backend.checkpointsRequirePartLookup({ kind, partKey: part ? part.key : null })
    if (!lookup.needHead) return
    const head = await this.options.bucket.head(lookup.key)
    const miss = backend.checkpointsRequirePartMiss({ kind, headPresent: Boolean(head) })
    if (miss.ok) return
    this.emitTelemetry({ event: "checkpoint.missing", reasonCode: miss.reasonCode })
    await this.options.store.patch(miss.patch)
    throw new Error(miss.error)
  }

  private async captureLegacyWorkspace(response: Response, state: ConversationState, key: string, cryptoKey?: CryptoKey): Promise<number | undefined> {
    const gate = backend.checkpointsLegacyResponse({
      status: response.status,
      ok: response.ok,
      checkpointKey: state.checkpointKey ?? null,
    })
    if (gate.action === "skip") {
      await this.requirePart(gate.existingKey !== null ? { key: gate.existingKey } : undefined, "workspace")
      return undefined
    }
    if (gate.action === "error") throw new Error(gate.error)
    const bytes = await this.uploadPart(key, response, cryptoKey, await this.keyId())
    const fingerprint = response.headers.get("x-workspace-fingerprint")
    await this.options.store.patch(backend.checkpointsLegacyPatch({
      bytes, key, encrypted: Boolean(cryptoKey), fingerprint,
    }))
    await this.prune()
    return bytes
  }

  private async captureStatePart(
    response: Response,
    manifest: CheckpointManifest | undefined,
    key: string,
    cryptoKey?: CryptoKey,
  ): Promise<{ part?: CheckpointManifest["state"]; fingerprint?: string; uploaded: boolean }> {
    const plan = backend.checkpointsStatePart({
      status: response.status,
      ok: response.ok,
      stateHeader: response.headers.get("x-state-fingerprint"),
      manifestStateFingerprint: manifest?.stateFingerprint ?? null,
      manifestStatePresent: Boolean(manifest?.state),
    })
    if (plan.action === "skipped-no-archive") {
      await this.options.store.patch(plan.patch)
      throw new Error(plan.error)
    }
    const fingerprint = plan.fingerprint ?? undefined
    if (plan.action === "existing") {
      const part = manifest?.state as CheckpointManifest["state"]
      await this.requirePart(part, "state")
      return { part, fingerprint, uploaded: false }
    }
    if (plan.action === "absent") return { uploaded: false }
    if (plan.action === "error") throw new Error(plan.error)
    const size = await this.uploadPart(key, response, cryptoKey, await this.keyId())
    return { part: { key, size, encrypted: Boolean(cryptoKey) }, fingerprint, uploaded: true }
  }

  private async captureArchive(keys: ArchiveKeys, markPhase: MarkArchivePhase, cryptoKey?: CryptoKey): Promise<number | undefined> {
    markPhase("prepare")
    const [state, control] = await Promise.all([this.options.store.get(), this.options.getControl()])
    const plan = backend.checkpointsArchivePlan({
      encrypted: Boolean(cryptoKey),
      checkpointEncrypted: state.checkpointEncrypted ?? null,
      workspaceFingerprint: state.checkpointFingerprint ?? null,
      stateFingerprint: state.checkpointStateFingerprint ?? null,
    })
    markPhase("workspace")
    const response = await requestArchive(control, plan.workspaceRequest)
    if (backend.checkpointsArchiveMode({ header: response.headers.get("x-aboiteau-checkpoint") }).mode === "legacy") {
      return this.captureLegacyWorkspace(response, state, keys.workspace, cryptoKey)
    }

    const manifest = state.checkpointManifest
    const workspacePart = await this.captureWorkspacePart(response, manifest?.workspace, keys.workspace, cryptoKey)
    markPhase("state")
    const stateResponse = await requestArchive(control, plan.stateRequest)
    const { part: statePart, fingerprint: stateFingerprint, uploaded: uploadedState } = await this.captureStatePart(stateResponse, manifest, keys.state, cryptoKey)
    markPhase("publish")
    if (backend.checkpointsArchiveSkipped({ workspaceStatus: response.status, uploadedState })) return undefined

    return this.publishSplitArchive({
      workspace: workspacePart,
      state: statePart,
      workspaceHeader: response.headers.get("x-workspace-fingerprint"),
      manifestFingerprint: manifest?.fingerprint,
      stateFingerprint,
    }, Boolean(cryptoKey))
  }

  private async publishSplitArchive(
    parts: {
      workspace: CheckpointManifest["workspace"]
      state?: CheckpointManifest["state"]
      workspaceHeader: string | null
      manifestFingerprint?: string
      stateFingerprint?: string
    },
    encrypted: boolean,
  ): Promise<number> {
    const plan = backend.checkpointsPublishSplit({
      workspaceKey: parts.workspace.key,
      workspaceSize: parts.workspace.size,
      workspaceEncrypted: parts.workspace.encrypted,
      statePresent: Boolean(parts.state),
      stateKey: parts.state?.key ?? "",
      stateSize: parts.state?.size ?? 0,
      stateEncrypted: Boolean(parts.state?.encrypted),
      encrypted,
      now: Date.now(),
      workspaceHeader: parts.workspaceHeader,
      manifestFingerprint: parts.manifestFingerprint ?? null,
      stateFingerprint: parts.stateFingerprint ?? null,
    })
    await this.options.store.patch(plan.patch)
    await this.prune()
    return plan.bytes
  }

  private async captureWorkspacePart(
    response: Response,
    current: CheckpointManifest["workspace"] | undefined,
    key: string,
    cryptoKey?: CryptoKey,
  ) {
    const plan = backend.checkpointsWorkspacePart({
      status: response.status,
      ok: response.ok,
      currentPresent: Boolean(current),
    })
    if (plan.action === "no-current") {
      await this.options.store.patch(plan.patch)
      throw new Error(plan.error)
    }
    if (plan.action === "reuse") {
      await this.requirePart(current, "workspace")
      return current as CheckpointManifest["workspace"]
    }
    if (plan.action === "error") throw new Error(plan.error)
    const size = await this.uploadPart(key, response, cryptoKey, await this.keyId())
    return { key, size, encrypted: Boolean(cryptoKey) }
  }

  private async captureLocked(): Promise<boolean> {
    return withSpan("conversation.checkpoint", async (span) => {
      const startedAt = Date.now()
      const prefix = this.prefix()
      const keys = backend.checkpointsArchiveKeys({ prefix, startedAt })
      let phase: CheckpointFailure["phase"] = "prepare"
      const markPhase: MarkArchivePhase = (next) => { phase = next }
      this.emitTelemetry({ event: "checkpoint.started" })
      try {
        const cryptoKey = await this.cryptoKey()
        const bytes = await withRetries(() => this.captureArchive(keys, markPhase, cryptoKey), {
          attempts: 3, delayMs: 1000, shouldRetry: error => !(error instanceof StorageQuotaRefusedError),
        })
        const plan = backend.checkpointsCaptureSuccessPlan({ bytes: bytes ?? null })
        if (plan.spanBytes !== null) span.setAttribute("checkpoint.bytes", plan.spanBytes)
        await this.applyEffects(plan.effects)
        this.emitCheckpointTelemetry(backend.checkpointsCaptureSuccessTelemetry({
          bytes: bytes ?? null,
          startedAt,
          now: Date.now(),
        }))
        return plan.result
      } catch (err) {
        span.setAttribute("checkpoint.failed", true)
        const intro = backend.checkpointsCaptureFailureIntro()
        void this.options.count(intro.count)
        this.emitCheckpointTelemetry(backend.checkpointsCaptureFailureTelemetry({ startedAt, now: Date.now() }))
        const timing = backend.checkpointsRetryTiming({ now: Date.now() })
        await this.options.storage.transaction(async () => {
          const failure = checkpointFailure(phase, err)
          const patch = failure.reason === "quota"
            ? { checkpointPending: true, checkpointRetryAt: timing.at, workspaceCheckpointFailure: failure }
            : backend.checkpointsCaptureFailurePatch({ retryAt: timing.at, failure: { ...failure, reason: failure.reason } })
          await this.options.store.patch(patch)
          await this.options.retry.schedule(timing.at, timing.reason)
        })
        return false
      }
    })
  }
}

function requestArchive(control: ContainerPort, request: { url: string; timeoutMs: number }): Promise<Response> {
  return control.fetch(request.url, {
    signal: AbortSignal.timeout(request.timeoutMs),
  })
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
