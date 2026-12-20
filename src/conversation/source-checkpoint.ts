import { archiveMetadata } from "../archive-metadata"
import { encryptBytes } from "../archive-crypto"
import { readBoundedResponseBytes } from "../http-json"
import type { ContainerPort } from "../opencode"
import type { ConversationState, ConversationStore } from "../state"
import { parseWorkspacePatch, workspacePatchFilename } from "../workspace-patch"
import { parseWorkspaceRepositoryReceipt, sameWorkspaceRepositorySelection } from "../workspace-repository"
import { SOURCE_PATCH_LIMIT, WORKSPACE_SOURCE_CHECKPOINT, parseSourceRestoreFailure, sourceCheckpointSHA256,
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

const noStore = { "cache-control": "no-store" }
const downloadPath = `${WORKSPACE_SOURCE_CHECKPOINT}/patch`

function sourceCheckpointError(error: SourceCheckpointError, status: number, extra: object = {}): Response {
  return Response.json({ error, ...extra }, { status, headers: noStore })
}

export type SourceCheckpointReadCode = Extract<SourceRestoreFailureCode, `checkpoint_${string}`>

/** A read failure keeps its own cause instead of collapsing into "unavailable". */
const DOWNLOAD_ERROR = {
  checkpoint_invalid: "source_checkpoint_corrupt",
  checkpoint_corrupt: "source_checkpoint_corrupt",
  checkpoint_missing: "source_checkpoint_missing",
  checkpoint_unavailable: "source_checkpoint_unavailable",
} satisfies Record<SourceCheckpointReadCode, SourceCheckpointError>

/** A bounded reason the saved source checkpoint cannot be handed to a restore. */
export class SourceCheckpointReadError extends Error {
  constructor(readonly code: SourceCheckpointReadCode) {
    super(code)
    this.name = "SourceCheckpointReadError"
  }
}

export function isSourceCheckpointPath(path: string): boolean {
  return path === WORKSPACE_SOURCE_CHECKPOINT || path === downloadPath
}

function matchingSource(state: ConversationState): StoredSourceCheckpoint | undefined {
  const source = state.sourceCheckpoint
  const binding = state.workspaceRepository
  return source && binding?.status === "bound" && source.bindingID === binding.bindingID && source.base === binding.baseCommit ? source : undefined
}

function sameSourceBinding(value: unknown, expected: ReturnType<typeof parseWorkspaceRepositoryReceipt>): boolean {
  try {
    const current = parseWorkspaceRepositoryReceipt(value)
    return current.bindingID === expected.bindingID && current.baseCommit === expected.baseCommit &&
      sameWorkspaceRepositorySelection(current, expected)
  } catch { return false }
}

function publicSource({ key: _key, encrypted: _encrypted, ...receipt }: StoredSourceCheckpoint): SourceCheckpointReceipt {
  return receipt
}

function activityAfterCapture(stored: StoredSourceCheckpoint | undefined, turns: ConversationState["turns"]): boolean | null {
  if (!stored) return null
  return Boolean(turns?.some(turn => (turn.startedAt ?? 0) > stored.capturedAt || (turn.finishedAt ?? 0) > stored.capturedAt))
}

export function sourceCheckpointStatus(state: ConversationState): SourceCheckpointStatus {
  const stored = matchingSource(state)
  const restore = parseSourceRestoreFailure(state.sourceRestoreFailure)
  return {
    source: stored ? publicSource(stored) : null,
    workspaceCheckpointAt: state.checkpointManifest?.createdAt ?? null,
    checkpointPending: state.checkpointPending === true,
    activityAfterCapture: activityAfterCapture(stored, state.turns),
    sourceFailure: state.sourceCheckpointFailure ?? null,
    sourceRestoreFailure: restore?.reason ?? null,
    sourceRestoreFailureRecord: restore ?? null,
    workspaceFailure: state.workspaceCheckpointFailure ?? null,
  }
}

class SourceCaptureSizeLimit extends Error {}

export function checkpointFailure(phase: CheckpointFailure["phase"], error: unknown): CheckpointFailure {
  const message = error instanceof Error ? error.message : ""
  const name = error instanceof Error ? error.name : ""
  const reason = error instanceof SourceCaptureSizeLimit ? "size_limit"
    : name === "StorageQuotaRefusedError" || /quota exceeded: storage/i.test(message) ? "quota"
    : /timeout|timed out|deadline/i.test(message) ? "timeout" : "unavailable"
  return { at: Date.now(), phase, reason }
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
  quota?: QuotaStoragePort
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
    if (previous.workspaceRepository?.status !== "bound") return { saved: false }
    try {
      const binding = parseWorkspaceRepositoryReceipt(previous.workspaceRepository)
      const bytes = await this.readRuntimePatch(binding, await control())
      return { saved: await this.publish(binding, bytes, matchingSource(previous)) }
    } catch (error) {
      await this.ports.store.patch({ sourceCheckpointFailure: checkpointFailure("source", error) })
      return { saved: false, ...(error instanceof SourceQuotaRefusedError ? { refusal: error.refusal } : {}) }
    }
  }

  private async readRuntimePatch(binding: ReturnType<typeof parseWorkspaceRepositoryReceipt>, control: ContainerPort): Promise<Uint8Array<ArrayBuffer>> {
    const response = await control.fetch(`http://container${WORKSPACE_SOURCE_CHECKPOINT}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceRepository: binding }),
      signal: AbortSignal.timeout(30_000), redirect: "manual",
    })
    if (response.status === 413) throw new SourceCaptureSizeLimit()
    if (response.status === 504) throw new Error("Source capture timed out.")
    if (!response.ok) throw new Error("The runtime cannot capture source.")
    return new Uint8Array(await readBoundedResponseBytes(response, SOURCE_PATCH_LIMIT, 5_000))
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
    if (revision.base !== binding.baseCommit) throw new Error("Captured source has a different base.")
    const capturedAt = Date.now()
    const [sha256, cryptoKey, keyId] = await Promise.all([sourceCheckpointSHA256(bytes), this.sourceKey(retained), this.ports.keyId()])
    const key = this.ports.prefix() + (retained ? "source-turn-" : "source-") + crypto.randomUUID() + ".patch"
    const encrypted = Boolean(cryptoKey)
    const encoded = cryptoKey ? new Uint8Array(await encryptBytes(bytes, cryptoKey)) : bytes
    const source = { ...revision, bindingID: binding.bindingID, capturedAt, sha256, bytes: bytes.byteLength, key, encrypted }
    const handle = await this.reservePublish(key, encoded.byteLength)
    const metadata = { customMetadata: archiveMetadata({ encrypted: encrypted ? "1" : "0" }, keyId) }
    try {
      await this.ports.bucket.put(key, encoded, metadata)
      await this.verifiedBytes(source)
      if (retained) {
        const current = await this.ports.store.get()
        if (!sameSourceBinding(current.workspaceRepository, binding)) throw new Error("The binding changed.")
      } else {
        // Each capture has a unique object key. Check the previous winner inside the serialized mutation.
        await this.ports.store.patch({ sourceCheckpointFailure: undefined, sourceCheckpoint: source },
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
    if (!outcome.saved) return sourceCheckpointError("source_checkpoint_unavailable", 409, sourceCheckpointStatus(await this.ports.store.get()))
    return undefined
  }

  async request(request: Request, captureWarm: () => Promise<boolean | SourceCaptureResult>): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === downloadPath) return this.download(url.searchParams.get("sha256"))
    if (request.method === "POST" && url.pathname === WORKSPACE_SOURCE_CHECKPOINT) {
      const failure = await this.captureFailure(captureWarm)
      if (failure) return failure
    }
    if ((request.method !== "GET" && request.method !== "POST") || url.pathname !== WORKSPACE_SOURCE_CHECKPOINT) {
      return new Response(null, { status: 405, headers: { ...noStore, allow: url.pathname === downloadPath ? "GET" : "GET, POST" } })
    }
    return Response.json(sourceCheckpointStatus(await this.ports.store.get()), { headers: noStore })
  }

  private async download(sha256: string | null): Promise<Response> {
    const source = matchingSource(await this.ports.store.get())
    if (!source) return sourceCheckpointError("source_checkpoint_missing", 404)
    if (sha256 && sha256 !== source.sha256) return sourceCheckpointError("source_checkpoint_changed", 409)
    try {
      const bytes = await this.verifiedBytes(source)
      if (matchingSource(await this.ports.store.get())?.key !== source.key) return sourceCheckpointError("source_checkpoint_changed", 409)
      return new Response(bytes, { headers: { ...noStore, "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
        "x-aboiteau-source-sha256": source.sha256, "content-disposition": `attachment; filename="${workspacePatchFilename(source.commit)}"` } })
    } catch (error) {
      const code = error instanceof SourceCheckpointReadError ? DOWNLOAD_ERROR[error.code] : "source_checkpoint_unavailable"
      return sourceCheckpointError(code, code === "source_checkpoint_missing" ? 404 : 503)
    }
  }

  /**
   * Verified plaintext bytes of the current matching source checkpoint, or
   * null. The caller reconciles Git-owned entries from this patch after the
   * Stow (regular-file) side of a restore has been laid down.
   */
  async restorable(): Promise<{ source: SourceCheckpointReceipt; bytes: Uint8Array<ArrayBuffer> } | null> {
    const source = matchingSource(await this.ports.store.get())
    if (!source) return null
    const bytes = await this.verifiedBytes(source)
    // A newer publication may have won while the archive was being read.
    if (matchingSource(await this.ports.store.get())?.key !== source.key) throw new SourceCheckpointReadError("checkpoint_unavailable")
    return { source: publicSource(source), bytes }
  }

  private assertSourceKey(source: StoredSourceCheckpoint): void {
    if (!source.key.startsWith(`${this.ports.prefix()}source-`) || (!source.encrypted && !this.ports.allowsPlaintext())) {
      throw new SourceCheckpointReadError("checkpoint_invalid")
    }
  }

  private async readPlaintext(source: StoredSourceCheckpoint, body: ReadableStream,
    metadata?: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
    try {
      const clear = await this.ports.decrypt(body, source.encrypted, metadata)
      return new Uint8Array(await readBoundedResponseBytes(new Response(clear), SOURCE_PATCH_LIMIT, 5_000))
    } catch {
      throw new SourceCheckpointReadError("checkpoint_unavailable")
    }
  }

  private async verifiedBytes(source: StoredSourceCheckpoint): Promise<Uint8Array<ArrayBuffer>> {
    this.assertSourceKey(source)
    const object = await this.ports.bucket.get(source.key)
    if (!object) throw new SourceCheckpointReadError("checkpoint_missing")
    if (object.customMetadata?.encrypted !== (source.encrypted ? "1" : "0")) {
      throw new SourceCheckpointReadError("checkpoint_corrupt")
    }
    const bytes = await this.readPlaintext(source, object.body, object.customMetadata)
    if (bytes.byteLength !== source.bytes || await sourceCheckpointSHA256(bytes) !== source.sha256) {
      throw new SourceCheckpointReadError("checkpoint_corrupt")
    }
    return bytes
  }
}
