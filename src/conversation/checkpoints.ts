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
import { checkpointFailure, ConversationSourceCheckpoint } from "./source-checkpoint"
import type { CheckpointFailure } from "../workspace-source-checkpoint"
import { backend } from "../blood/backend"
import type { CheckpointsEffectJson } from "../blood/api-checkpoints"
export { isSourceCheckpointPath } from "./source-checkpoint"

export interface CheckpointRetryPort {
  schedule(at: number, reason: string): Promise<void>
  cancel(): Promise<void>
}

export interface ConversationCheckpointsOptions {
  conversationID: string
  workspaceID: string
  store: ConversationStore
  storage: DurableObjectStorage
  bucket: R2Bucket
  archiveEnv: ArchivePolicyEnv
  getControl(): Promise<ContainerPort>
  withRuntimeUse?<T>(task: () => Promise<T>): Promise<T>
  retry: CheckpointRetryPort
  count(name: string): Promise<void>
  deliverError(message: string): Promise<unknown>
}

export interface RestorableCheckpoint {
  workspace: R2ObjectBody
  state: R2ObjectBody | null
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
      archiveKey: () => this.cryptoKey(), keyId: () => this.keyId(),
      decrypt: (body, encrypted, metadata) => this.decryptBody(body, encrypted, metadata),
      allowsPlaintext: () => plaintextArchivesAllowed(options.archiveEnv),
    })
  }

  async captureSourceWhenQuiescent(control: () => Promise<ContainerPort>): Promise<boolean> {
    const state = await this.options.store.get()
    if (!backend.checkpointsSourceQuiescent({ state })) return false
    return this.source.capture(control)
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

  async latest(): Promise<RestorableCheckpoint | null> {
    const state = await this.options.store.get()
    const mode = backend.checkpointsLatestMode({ state })
    if (mode.kind === "manifest") {
      const workspaceKey = mode.workspaceKey ?? ""
      const workspace = await this.options.bucket.get(workspaceKey)
      if (!workspace) {
        const failure = backend.checkpointsLatestMissing({ kind: "workspace", key: workspaceKey, present: false })
        this.emitTelemetry({ event: "checkpoint.manifest.missing", reasonCode: failure.reasonCode })
        throw new Error(failure.error)
      }
      const stateObject = mode.stateKey !== null ? await this.options.bucket.get(mode.stateKey) : null
      if (mode.stateKey !== null && !stateObject) {
        const failure = backend.checkpointsLatestMissing({ kind: "state", key: mode.stateKey, present: false })
        this.emitTelemetry({ event: "checkpoint.manifest.missing", reasonCode: failure.reasonCode })
        throw new Error(failure.error)
      }
      return { workspace, state: stateObject, split: true }
    }
    const objects = await this.objects()
    if (mode.kind === "recorded") {
      const recorded = await this.options.bucket.get(mode.recordedKey)
      if (!recorded) {
        const failure = backend.checkpointsLatestRecorded({ key: mode.recordedKey, present: false })
        throw new Error(failure.error)
      }
      return { workspace: recorded, state: null, split: false }
    }
    const selection = backend.checkpointsLegacySelection({
      conversationID: this.options.conversationID,
      prefix: this.prefix(),
      keys: objects.map((object) => object.key),
    })
    const legacy = await this.options.bucket.get(selection.key)
    return legacy ? { workspace: legacy, state: null, split: false } : null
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
      if (!object) {
        const mismatch = backend.checkpointsSplitObject({
          present: false, size: 0, metadataEncrypted: null, expectedSize: part.size, encrypted: part.encrypted,
        })
        throw new Error(mismatch.error)
      }
      const mismatch = backend.checkpointsSplitObject({
        present: true,
        size: object.size,
        metadataEncrypted: object.customMetadata?.encrypted ?? null,
        expectedSize: part.size,
        encrypted: part.encrypted,
      })
      if (!mismatch.ok) throw new Error(mismatch.error)
      const clear = await this.decryptBody(object.body, part.encrypted, object.customMetadata)
      const reader = clear.getReader()
      let bytes = 0
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          const step = backend.checkpointsSplitChunk({ bytes, chunkBytes: chunk.value.byteLength })
          if (step.tooLarge) throw new Error(step.error)
          bytes = step.bytes
        }
      } finally {
        reader.releaseLock()
      }
      const end = backend.checkpointsSplitEnd({ bytes })
      if (!end.ok) throw new Error(end.error)
    }
  }

  async objects(): Promise<R2Object[]> {
    const objects: R2Object[] = []
    let cursor: string | undefined
    do {
      const page = await this.options.bucket.list({ prefix: this.prefix(), cursor })
      objects.push(...page.objects)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return objects
  }

  async deleteAll(): Promise<void> {
    const { prefix, legacyKey } = backend.checkpointsPrefix({ conversationID: this.options.conversationID })
    let cursor: string | undefined
    do {
      const page = await this.options.bucket.list({ prefix, cursor })
      for (const object of page.objects) await this.options.bucket.delete(object.key)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    await this.options.bucket.delete(legacyKey)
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
    const objects = await this.objects()
    const state = await this.options.store.get()
    const plan = backend.checkpointsPrunePlan({
      prefix: this.prefix(),
      keys: objects.map((object) => object.key),
      state,
    })
    for (const key of plan.deleteKeys) await this.options.bucket.delete(key)
    if (plan.count) this.emitTelemetry({ event: "checkpoint.pruned", count: plan.count })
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
    let bytes: number
    if (cryptoKey) {
      if (gate.mode === "encrypted-stream") {
        const sealed = body.pipeThrough(encryptTransform(cryptoKey))
        const cipherLength = encryptedLength(length)
        const fixed = new FixedLengthStream(cipherLength)
        const piping = sealed.pipeTo(fixed.writable)
        await Promise.all([this.options.bucket.put(key, fixed.readable, metadata), piping])
        bytes = cipherLength
      } else {
        const plain = new Uint8Array(await response.arrayBuffer())
        const sealed = await encryptBytes(plain, cryptoKey)
        await this.options.bucket.put(key, sealed, metadata)
        bytes = sealed.byteLength
      }
    } else if (gate.mode === "plain-stream") {
      const counted = countedStream(body)
      const fixed = new FixedLengthStream(length)
      const piping = counted.stream.pipeTo(fixed.writable)
      await Promise.all([this.options.bucket.put(key, fixed.readable, metadata), piping])
      bytes = counted.bytes()
    } else {
      const buffer = await response.arrayBuffer()
      await this.options.bucket.put(key, buffer, metadata)
      bytes = buffer.byteLength
    }
    const stored = await this.options.bucket.head(key)
    await this.verifyUpload(key, stored, bytes)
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
        const bytes = await withRetries(() => this.captureArchive(keys, markPhase, cryptoKey), { attempts: 3, delayMs: 1000 })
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
        span.recordException(err as Error)
        const intro = backend.checkpointsCaptureFailureIntro()
        void this.options.count(intro.count)
        this.emitCheckpointTelemetry(backend.checkpointsCaptureFailureTelemetry({ startedAt, now: Date.now() }))
        const timing = backend.checkpointsRetryTiming({ now: Date.now() })
        await this.options.storage.transaction(async () => {
          await this.options.store.patch(backend.checkpointsCaptureFailurePatch({
            retryAt: timing.at,
            failure: checkpointFailure(phase, err),
          }))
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
