import { sourceCheckpointBackend } from "../blood/api-source-checkpoint"
import { checkpointsBackend } from "../blood/api-checkpoints"
import { encryptBytes } from "../archive-crypto"
import { readBoundedResponseBytes } from "../http-json"
import type { ContainerPort } from "../opencode"
import type { ConversationState, ConversationStore } from "../state"
import { parseWorkspacePatch } from "../workspace-patch"
import { parseWorkspaceRepositoryReceipt, sameWorkspaceRepositorySelection } from "../workspace-repository"
import { WORKSPACE_SOURCE_CHECKPOINT, parseSourceRestoreFailure, sourceCheckpointSHA256,
  type CheckpointFailure, type SourceCheckpointError, type SourceCheckpointReceipt, type SourceCheckpointStatus,
  type SourceRestoreFailureCode, type StoredSourceCheckpoint } from "../workspace-source-checkpoint"

import { quotaRefusalResponse, type QuotaRefusal } from "../tenancy-quota-contract"
import type { QuotaStorageHandle, QuotaStoragePort } from "./quota-types"

export interface SourceCaptureResult {
  saved: boolean
  refusal?: QuotaRefusal
}

class SourceQuotaRefusedError extends Error {
  constructor(readonly refusal: QuotaRefusal) {
    super(refusal.error)
    this.name = "SourceQuotaRefusedError"
  }
}

const sourceConstants = sourceCheckpointBackend.sourceCheckpointConstants()
const downloadPath = `${WORKSPACE_SOURCE_CHECKPOINT}/patch`
const noStore = { "cache-control": sourceConstants.cacheControl }

function sourceCheckpointError(error: SourceCheckpointError, status: number, extra: object = {}): Response {
  return Response.json({ error, ...extra }, { status, headers: noStore })
}

export type SourceCheckpointReadCode = Extract<SourceRestoreFailureCode, `checkpoint_${string}`>

/** A bounded reason the saved source checkpoint cannot be handed to a restore. */
export class SourceCheckpointReadError extends Error {
  constructor(readonly code: SourceCheckpointReadCode) {
    super(code)
    this.name = "SourceCheckpointReadError"
  }
}

export function isSourceCheckpointPath(path: string): boolean {
  return sourceCheckpointBackend.isSourceCheckpointPath(path)
}

function matchingSource(state: ConversationState): StoredSourceCheckpoint | undefined {
  const matched = sourceCheckpointBackend.sourceCheckpointMatching<StoredSourceCheckpoint>({ state })
  return matched.matched ? matched.source ?? undefined : undefined
}

function sameSourceBinding(value: unknown, expected: ReturnType<typeof parseWorkspaceRepositoryReceipt>): boolean {
  try {
    const current = parseWorkspaceRepositoryReceipt(value)
    return current.bindingID === expected.bindingID && current.baseCommit === expected.baseCommit &&
      sameWorkspaceRepositorySelection(current, expected)
  } catch { return false }
}

export function sourceCheckpointStatus(state: ConversationState): SourceCheckpointStatus {
  return sourceCheckpointBackend.sourceCheckpointStatus<SourceCheckpointStatus>({
    state,
    restore: parseSourceRestoreFailure(state.sourceRestoreFailure) ?? null,
  })
}

class SourceCaptureSizeLimit extends Error {}

export function checkpointFailure(phase: CheckpointFailure["phase"], error: unknown): CheckpointFailure {
  if (error instanceof Error && (error.name === "StorageQuotaRefusedError" || /quota exceeded: storage/i.test(error.message))) {
    return { at: Date.now(), phase, reason: "quota" }
  }
  return sourceCheckpointBackend.sourceCheckpointFailure({
    phase,
    message: error instanceof Error ? String(error.message) : "",
    sizeLimit: error instanceof SourceCaptureSizeLimit,
    now: Date.now(),
  }) as CheckpointFailure
}

type SourcePorts = {
  store: Pick<ConversationStore, "get" | "patch">
  bucket: {
    put(key: string, bytes: Uint8Array<ArrayBuffer>, options: { customMetadata: Record<string, string> }): Promise<unknown>
    get(key: string): Promise<{ body: ReadableStream; customMetadata?: Record<string, string> } | null>
    delete(key: string): Promise<void>
  }
  quota?: QuotaStoragePort
  prefix(): string
  control(): Promise<ContainerPort>
  archiveKey(): Promise<CryptoKey | undefined>
  keyId(): Promise<string | undefined>
  decrypt(body: ReadableStream, encrypted: boolean, metadata?: { keyId?: string }): Promise<ReadableStream>
  allowsPlaintext(): boolean
}

/** Owns only the bounded Git source part. A slow full archive does not serialize this route. */
export class ConversationSourceCheckpoint {
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly ports: SourcePorts) {}

  capture(control = this.ports.control): Promise<boolean> {
    return this.captureResult(control).then((result) => result.saved)
  }

  captureResult(control = this.ports.control): Promise<SourceCaptureResult> {
    const run = this.tail.then(() => this.captureCurrent(control))
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async captureCurrent(control: SourcePorts["control"]): Promise<SourceCaptureResult> {
    const previous = await this.ports.store.get()
    if (!sourceCheckpointBackend.sourceCheckpointBindingBound({ state: previous })) return { saved: false }
    try {
      const binding = parseWorkspaceRepositoryReceipt(previous.workspaceRepository)
      const bytes = await this.readRuntimePatch(binding, await control())
      return { saved: await this.publish(binding, bytes, matchingSource(previous)) }
    } catch (error) {
      await this.ports.store.patch(sourceCheckpointBackend.sourceCheckpointCaptureFailurePatch(checkpointFailure("source", error)))
      return { saved: false, ...(error instanceof SourceQuotaRefusedError ? { refusal: error.refusal } : {}) }
    }
  }

  private async readRuntimePatch(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, control: ContainerPort): Promise<Uint8Array<ArrayBuffer>> {
    const request = sourceCheckpointBackend.sourceCheckpointCaptureRequest({ workspaceRepository: binding })
    const response = await control.fetch(request.url, {
      method: request.method, headers: { "content-type": request.contentType }, body: request.body,
      signal: AbortSignal.timeout(request.timeoutMs), redirect: request.redirect,
    })
    const decision = sourceCheckpointBackend.sourceCheckpointCaptureResponse({ status: response.status, ok: response.ok })
    if (decision.action === "size-limit") throw new SourceCaptureSizeLimit()
    if (decision.action === "timeout" || decision.action === "error") throw new Error(decision.error)
    return new Uint8Array(await readBoundedResponseBytes(response, sourceConstants.patchLimit, sourceConstants.readTimeoutMs))
  }

  private async reservePublish(key: string, bytes: number): Promise<QuotaStorageHandle | undefined> {
    const quota = this.ports.quota
    if (!quota) return undefined
    const reservation = await quota.reserve(key, bytes)
    if (reservation.kind === "skipped") return undefined
    if (reservation.kind === "refused") throw new SourceQuotaRefusedError(reservation.refusal)
    if (reservation.kind === "unavailable") throw new Error("storage quota authority unavailable: " + reservation.reason)
    return reservation.handle
  }

  private async sourceKey(retained: boolean) {
    const cryptoKey = await this.ports.archiveKey()
    if (retained && !cryptoKey) throw new SourceCheckpointReadError("checkpoint_invalid")
    return cryptoKey
  }

  private async storeSource(
    binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>,
    bytes: Uint8Array<ArrayBuffer>,
    retained: boolean,
    expectedKey?: string,
  ): Promise<StoredSourceCheckpoint> {
    const { revision } = parseWorkspacePatch(bytes, binding.repository)
    const baseGate = sourceCheckpointBackend.sourceCheckpointBaseGate({ revisionBase: revision.base, bindingBase: binding.baseCommit })
    if (!baseGate.ok) throw new Error(baseGate.error)
    const capturedAt = Date.now()
    const [sha256, cryptoKey, keyId] = await Promise.all([sourceCheckpointSHA256(bytes), this.sourceKey(retained), this.ports.keyId()])
    const key = sourceCheckpointBackend.sourceCheckpointPatchKey({ prefix: this.ports.prefix(), id: (retained ? "turn-" : "") + crypto.randomUUID() }).key
    const encrypted = Boolean(cryptoKey)
    const encoded = cryptoKey ? new Uint8Array(await encryptBytes(bytes, cryptoKey)) : bytes
    const source = sourceCheckpointBackend.sourceCheckpointSourceRecord<StoredSourceCheckpoint>({
      base: revision.base, commit: revision.commit, tree: revision.tree,
      bindingID: binding.bindingID, capturedAt, sha256, bytes: bytes.byteLength, key, encrypted,
    })
    const handle = await this.reservePublish(key, encoded.byteLength)
    const metadata = { customMetadata: checkpointsBackend.checkpointsArchiveMetadata({ encrypted, keyId }).customMetadata }
    try {
      await this.ports.bucket.put(key, encoded, metadata)
      await this.verifiedBytes(source)
      if (retained) {
        const current = await this.ports.store.get()
        if (!sameSourceBinding(current.workspaceRepository, binding)) throw new Error("The binding changed.")
      } else {
        // Each capture has a unique object key. Check the previous winner inside the serialized mutation.
        await this.ports.store.patch(sourceCheckpointBackend.sourceCheckpointPublishedPatch(source),
          current => sameSourceBinding(current.workspaceRepository, binding) && matchingSource(current)?.key === expectedKey)
      }
      return source
    } catch (error) {
      await this.ports.bucket.delete(key).catch(() => undefined)
      await this.ports.quota?.revert(key, handle).catch(() => undefined)
      throw error
    }
  }

  /** A unique object per attempt keeps a losing writer from deleting the winner. */
  retain(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, bytes: Uint8Array<ArrayBuffer>) {
    return this.storeSource(binding, bytes, true)
  }

  async readRetained(source: StoredSourceCheckpoint) {
    if (!source.encrypted || !source.key.startsWith(this.ports.prefix() + "source-turn-")) {
      throw new SourceCheckpointReadError("checkpoint_invalid")
    }
    return this.verifiedBytes(source)
  }

  async discardRetained(key: string) {
    if (!key.startsWith(this.ports.prefix() + "source-turn-")) throw new SourceCheckpointReadError("checkpoint_invalid")
    await this.ports.bucket.delete(key)
    await this.ports.quota?.release(key)
  }

  private async publish(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, bytes: Uint8Array<ArrayBuffer>, old?: StoredSourceCheckpoint) {
    await this.storeSource(binding, bytes, false, old?.key)
    if (old) {
      await this.ports.bucket.delete(old.key).catch(() => undefined)
      await this.ports.quota?.release(old.key).catch(() => undefined)
    }
    return true
  }

  private async captureFailure(captureWarm: () => Promise<boolean | SourceCaptureResult>): Promise<Response | undefined> {
    const outcome: SourceCaptureResult = await captureWarm().then(
      (value): SourceCaptureResult => typeof value === "boolean" ? { saved: value } : value,
      (): SourceCaptureResult => ({ saved: false }),
    )
    if (outcome.refusal) return quotaRefusalResponse(outcome.refusal)
    const gate = sourceCheckpointBackend.sourceCheckpointCaptureGate({ warm: outcome.saved })
    if (!gate.ok) return sourceCheckpointError(gate.error, gate.status, sourceCheckpointStatus(await this.ports.store.get()))
    return undefined
  }

  async request(request: Request, captureWarm: () => Promise<boolean | SourceCaptureResult>): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === downloadPath) return this.download(url.searchParams.get("sha256"))
    const route = sourceCheckpointBackend.sourceCheckpointRoute({ method: request.method, pathname: url.pathname })
    if (route.action === "method") {
      return new Response(null, { status: route.status, headers: { "cache-control": route.cacheControl, allow: route.allow } })
    }
    if (route.action === "capture") {
      const failure = await this.captureFailure(captureWarm)
      if (failure) return failure
    }
    return Response.json(sourceCheckpointStatus(await this.ports.store.get()), { headers: { "cache-control": route.cacheControl } })
  }

  private async download(sha256: string | null): Promise<Response> {
    const state = await this.ports.store.get()
    const plan = sourceCheckpointBackend.sourceCheckpointDownloadPlan<StoredSourceCheckpoint>({ state, sha256 })
    if (plan.action === "error") return sourceCheckpointError(plan.error, plan.status)
    const source = plan.source
    try {
      const bytes = await this.verifiedBytes(source)
      return await this.deliverDownload(source, bytes)
    } catch (error) {
      const mapped = sourceCheckpointBackend.sourceCheckpointDownloadError(error instanceof SourceCheckpointReadError ? error.code : null)
      if (mapped.error === null) return Response.json({}, { status: mapped.status, headers: noStore })
      return sourceCheckpointError(mapped.error, mapped.status)
    }
  }

  private async deliverDownload(source: StoredSourceCheckpoint, bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
    const current = await this.ports.store.get()
    const recheck = sourceCheckpointBackend.sourceCheckpointDownloadRecheck({ state: current, key: source.key })
    if (!recheck.ok) return sourceCheckpointError(recheck.error, recheck.status)
    const headers = sourceCheckpointBackend.sourceCheckpointDownloadHeaders({ sha256: source.sha256, commit: source.commit })
    return new Response(bytes, { headers: {
      "cache-control": headers.cacheControl,
      "content-type": headers.contentType,
      "x-content-type-options": headers.nosniff,
      "x-aboiteau-source-sha256": headers.sourceSha256,
      "content-disposition": headers.contentDisposition,
    } })
  }

  /**
   * Verified plaintext bytes of the current matching source checkpoint, or
   * null. The caller reconciles Git-owned entries from this patch after the
   * Stow (regular-file) side of a restore has been laid down.
   */
  async restorable(): Promise<{ source: SourceCheckpointReceipt; bytes: Uint8Array<ArrayBuffer> } | null> {
    const source = matchingSource(await this.ports.store.get())
    if (!source) return null
    const receipt = sourceCheckpointBackend.sourceCheckpointPublicSource<SourceCheckpointReceipt>(source)
    const bytes = await this.verifiedBytes(source)
    // A newer publication may have won while the archive was being read.
    if (matchingSource(await this.ports.store.get())?.key !== source.key) throw new SourceCheckpointReadError("checkpoint_unavailable")
    return { source: receipt, bytes }
  }

  private assertSourceKey(source: StoredSourceCheckpoint): void {
    const prefix = this.ports.prefix()
    let gate = sourceCheckpointBackend.sourceCheckpointKeyGate({
      key: source.key, encrypted: source.encrypted, prefix, allowsPlaintext: null,
    })
    if (gate.action === "needsPlaintext") {
      gate = sourceCheckpointBackend.sourceCheckpointKeyGate({
        key: source.key, encrypted: source.encrypted, prefix, allowsPlaintext: this.ports.allowsPlaintext(),
      })
    }
    if (gate.action === "invalid") throw new SourceCheckpointReadError(gate.code)
  }

  private async readPlaintext(source: StoredSourceCheckpoint, body: ReadableStream,
    metadata?: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
    try {
      const clear = await this.ports.decrypt(body, source.encrypted, metadata)
      return new Uint8Array(await readBoundedResponseBytes(new Response(clear), sourceConstants.patchLimit, sourceConstants.readTimeoutMs))
    } catch {
      throw new SourceCheckpointReadError(sourceCheckpointBackend.sourceCheckpointReadFailure().key)
    }
  }

  private async verifiedBytes(source: StoredSourceCheckpoint): Promise<Uint8Array<ArrayBuffer>> {
    this.assertSourceKey(source)
    const object = await this.ports.bucket.get(source.key)
    if (!object) {
      const gate = sourceCheckpointBackend.sourceCheckpointObjectGate({ present: false, metadataEncrypted: null, encrypted: source.encrypted })
      if (!gate.ok) throw new SourceCheckpointReadError(gate.code)
      throw new SourceCheckpointReadError(sourceCheckpointBackend.sourceCheckpointReadFailure().key)
    }
    const metadataGate = sourceCheckpointBackend.sourceCheckpointObjectGate({
      present: true, metadataEncrypted: object.customMetadata?.encrypted ?? null, encrypted: source.encrypted,
    })
    if (!metadataGate.ok) throw new SourceCheckpointReadError(metadataGate.code)
    const bytes = await this.readPlaintext(source, object.body, object.customMetadata)
    const lengthGate = sourceCheckpointBackend.sourceCheckpointLengthGate({ expected: source.bytes, actual: bytes.byteLength })
    if (!lengthGate.ok) throw new SourceCheckpointReadError(lengthGate.error)
    const digest = await sourceCheckpointSHA256(bytes)
    const digestGate = sourceCheckpointBackend.sourceCheckpointDigestGate({ expected: source.sha256, actual: digest })
    if (!digestGate.ok) throw new SourceCheckpointReadError(digestGate.error)
    return bytes
  }
}
