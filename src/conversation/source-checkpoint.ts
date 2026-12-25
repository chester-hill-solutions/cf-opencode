import { backend } from "../blood/backend"
import { encryptBytes } from "../archive-crypto"
import { readBoundedResponseBytes } from "../http-json"
import type { ContainerPort } from "../opencode"
import type { ConversationState, ConversationStore } from "../state"
import { parseWorkspacePatch } from "../workspace-patch"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import { parseSourceRestoreFailure, sourceCheckpointSHA256,
  type CheckpointFailure, type SourceCheckpointError, type SourceCheckpointReceipt, type SourceCheckpointStatus,
  type SourceRestoreFailureCode, type StoredSourceCheckpoint } from "../workspace-source-checkpoint"

const sourceConstants = backend.sourceCheckpointConstants()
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
  return backend.isSourceCheckpointPath(path)
}

function matchingSource(state: ConversationState): StoredSourceCheckpoint | undefined {
  const matched = backend.sourceCheckpointMatching<StoredSourceCheckpoint>({ state })
  return matched.matched ? matched.source ?? undefined : undefined
}

export function sourceCheckpointStatus(state: ConversationState): SourceCheckpointStatus {
  return backend.sourceCheckpointStatus<SourceCheckpointStatus>({
    state,
    restore: parseSourceRestoreFailure(state.sourceRestoreFailure) ?? null,
  })
}

class SourceCaptureSizeLimit extends Error {}

export function checkpointFailure(phase: CheckpointFailure["phase"], error: unknown): CheckpointFailure {
  return backend.sourceCheckpointFailure({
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
    const run = this.tail.then(() => this.captureCurrent(control))
    this.tail = run.catch(() => undefined)
    return run
  }

  private async captureCurrent(control: SourcePorts["control"]): Promise<boolean> {
    const previous = await this.ports.store.get()
    if (!backend.sourceCheckpointBindingBound({ state: previous })) return false
    try {
      const binding = parseWorkspaceRepositoryReceipt(previous.workspaceRepository)
      const bytes = await this.readRuntimePatch(binding, await control())
      return await this.publish(binding, bytes, matchingSource(previous))
    } catch (error) {
      await this.ports.store.patch(backend.sourceCheckpointCaptureFailurePatch(checkpointFailure("source", error)))
      return false
    }
  }

  private async readRuntimePatch(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, control: ContainerPort): Promise<Uint8Array<ArrayBuffer>> {
    const request = backend.sourceCheckpointCaptureRequest({ workspaceRepository: binding })
    const response = await control.fetch(request.url, {
      method: request.method, headers: { "content-type": request.contentType }, body: request.body,
      signal: AbortSignal.timeout(request.timeoutMs), redirect: request.redirect,
    })
    const decision = backend.sourceCheckpointCaptureResponse({ status: response.status, ok: response.ok })
    if (decision.action === "size-limit") throw new SourceCaptureSizeLimit()
    if (decision.action === "timeout" || decision.action === "error") throw new Error(decision.error)
    return new Uint8Array(await readBoundedResponseBytes(response, sourceConstants.patchLimit, sourceConstants.readTimeoutMs))
  }

  private async publish(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, bytes: Uint8Array<ArrayBuffer>, old?: StoredSourceCheckpoint) {
    const { revision } = parseWorkspacePatch(bytes, binding.repository)
    const baseGate = backend.sourceCheckpointBaseGate({ revisionBase: revision.base, bindingBase: binding.baseCommit })
    if (!baseGate.ok) throw new Error(baseGate.error)
    const capturedAt = Date.now()
    const [sha256, cryptoKey, keyId] = await Promise.all([sourceCheckpointSHA256(bytes), this.ports.archiveKey(), this.ports.keyId()])
    const key = backend.sourceCheckpointPatchKey({ prefix: this.ports.prefix(), id: crypto.randomUUID() }).key
    const encrypted = Boolean(cryptoKey)
    const encoded = cryptoKey ? new Uint8Array(await encryptBytes(bytes, cryptoKey)) : bytes
    const source = backend.sourceCheckpointSourceRecord<StoredSourceCheckpoint>({
      base: revision.base, commit: revision.commit, tree: revision.tree,
      bindingID: binding.bindingID, capturedAt, sha256, bytes: bytes.byteLength, key, encrypted,
    })
    try {
      await this.ports.bucket.put(key, encoded, {
        customMetadata: backend.checkpointsArchiveMetadata({ encrypted, keyId }).customMetadata,
      })
      const [, current] = await Promise.all([this.verifiedBytes(source), this.ports.store.get()])
      const bindingGate = backend.sourceCheckpointBindingGate({ state: current, bindingID: binding.bindingID })
      if (!bindingGate.ok) throw new Error(bindingGate.error)
      await this.ports.store.patch(backend.sourceCheckpointPublishedPatch(source))
    } catch (error) {
      await this.ports.bucket.delete(key).catch(() => undefined)
      throw error
    }
    if (old) await this.ports.bucket.delete(old.key).catch(() => undefined)
    return true
  }

  async request(request: Request, captureWarm: () => Promise<boolean>): Promise<Response> {
    const url = new URL(request.url)
    const route = backend.sourceCheckpointRoute({ method: request.method, pathname: url.pathname })
    if (route.action === "download") return this.download(url.searchParams.get("sha256"))
    if (route.action === "method") {
      return new Response(null, { status: route.status, headers: { "cache-control": route.cacheControl, allow: route.allow } })
    }
    if (route.action === "capture") {
      const warm = await captureWarm().catch(() => false)
      const gate = backend.sourceCheckpointCaptureGate({ warm })
      if (!gate.ok) return sourceCheckpointError(gate.error, gate.status, sourceCheckpointStatus(await this.ports.store.get()))
    }
    return Response.json(sourceCheckpointStatus(await this.ports.store.get()), { headers: { "cache-control": route.cacheControl } })
  }

  private async download(sha256: string | null): Promise<Response> {
    const state = await this.ports.store.get()
    const plan = backend.sourceCheckpointDownloadPlan<StoredSourceCheckpoint>({ state, sha256 })
    if (plan.action === "error") return sourceCheckpointError(plan.error, plan.status)
    const source = plan.source
    try {
      const bytes = await this.verifiedBytes(source)
      return await this.deliverDownload(source, bytes)
    } catch (error) {
      const mapped = backend.sourceCheckpointDownloadError(error instanceof SourceCheckpointReadError ? error.code : null)
      if (mapped.error === null) return Response.json({}, { status: mapped.status, headers: noStore })
      return sourceCheckpointError(mapped.error, mapped.status)
    }
  }

  private async deliverDownload(source: StoredSourceCheckpoint, bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
    const current = await this.ports.store.get()
    const recheck = backend.sourceCheckpointDownloadRecheck({ state: current, key: source.key })
    if (!recheck.ok) return sourceCheckpointError(recheck.error, recheck.status)
    const headers = backend.sourceCheckpointDownloadHeaders({ sha256: source.sha256, commit: source.commit })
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
    const receipt = backend.sourceCheckpointPublicSource<SourceCheckpointReceipt>(source)
    return { source: receipt, bytes: await this.verifiedBytes(source) }
  }

  private assertSourceKey(source: StoredSourceCheckpoint): void {
    const prefix = this.ports.prefix()
    let gate = backend.sourceCheckpointKeyGate({
      key: source.key, encrypted: source.encrypted, prefix, allowsPlaintext: null,
    })
    if (gate.action === "needsPlaintext") {
      gate = backend.sourceCheckpointKeyGate({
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
      throw new SourceCheckpointReadError(backend.sourceCheckpointReadFailure().key)
    }
  }

  private async verifiedBytes(source: StoredSourceCheckpoint): Promise<Uint8Array<ArrayBuffer>> {
    this.assertSourceKey(source)
    const object = await this.ports.bucket.get(source.key)
    if (!object) {
      const gate = backend.sourceCheckpointObjectGate({ present: false, metadataEncrypted: null, encrypted: source.encrypted })
      if (!gate.ok) throw new SourceCheckpointReadError(gate.code)
      throw new SourceCheckpointReadError(backend.sourceCheckpointReadFailure().key)
    }
    const metadataGate = backend.sourceCheckpointObjectGate({
      present: true, metadataEncrypted: object.customMetadata?.encrypted ?? null, encrypted: source.encrypted,
    })
    if (!metadataGate.ok) throw new SourceCheckpointReadError(metadataGate.code)
    const bytes = await this.readPlaintext(source, object.body, object.customMetadata)
    const lengthGate = backend.sourceCheckpointLengthGate({ expected: source.bytes, actual: bytes.byteLength })
    if (!lengthGate.ok) throw new SourceCheckpointReadError(lengthGate.error)
    const digest = await sourceCheckpointSHA256(bytes)
    const digestGate = backend.sourceCheckpointDigestGate({ expected: source.sha256, actual: digest })
    if (!digestGate.ok) throw new SourceCheckpointReadError(digestGate.error)
    return bytes
  }
}
