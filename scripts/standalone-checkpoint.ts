import { requireUnretiredScope } from "./standalone-disposable-fence"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { decryptBytes, encryptBytes } from "../src/archive-crypto"
import type { ArchiveRepository } from "../src/conversation/archive-repository"
import type { ConversationState } from "../src/conversation-state"
import { readBoundedResponseBytes } from "../src/http-json"
import { readWorkspaceHead, type WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import {
  exportWorkspaceObjects, verifyWorkspaceSnapshot, type WorkspaceCheckpoint,
} from "../bench/hybrid/storage/backup.mjs"
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import { PODMAN_CREATE_INTENT } from "./standalone-native-lifecycle"
import type { StandaloneLedgerFence } from "./standalone-workspace-ledger"
import { requirePendingIndex, WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX } from "./standalone-workspace-lifecycle"
import { assertWorkspaceBinding, boundWorkspaceTransaction, type WorkspaceOwnershipTurn } from "./standalone-workspace-ownership"
import { conversationScopeHash, STANDALONE_WAKE_TOKEN_PATTERN } from "./standalone-session-wake-index"

export const CHECKPOINT_RECEIPT_KEY = "standalone:workspace-checkpoint:v1"
const MAX_BYTES = 2 * 1024 * 1024 // #465 logical set (1 MiB), base64, JSON and ABO1 framing
type Archive = Pick<ArchiveRepository, "put" | "get" | "head">
export type Receipt = { checkpoint: WorkspaceCheckpoint; key: string; version: string; size: number }

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Dedicated private archive ledger, never the source workspace or conversation DB.
 * The writer supplies counted ciphertext. Objects are immutable, including on replay. */
export function standaloneCheckpointArchive(storage: StandaloneConversationStorage): Archive {
  async function read(key: string) {
    const value = await storage.storage.get<string>("archive:" + key)
    if (value === undefined) return null
    if (typeof value !== "string" || value.length > 4 * Math.ceil(MAX_BYTES / 3)) throw new Error("Invalid archive object")
    return Buffer.from(value, "base64")
  }
  return {
    async put(key, value) {
      if (!(value instanceof Uint8Array) || !value.length || value.length > MAX_BYTES) throw new Error("Invalid archive size")
      const encoded = Buffer.from(value).toString("base64")
      await storage.transaction(async tx => {
        if (await tx.get("archive:" + key) !== undefined) throw new Error("Archive object already exists")
        await tx.put("archive:" + key, encoded)
      })
    },
    async head(key) {
      const data = await read(key)
      return data && { key, size: data.length }
    },
    async get(key) {
      const data = await read(key)
      return data && { key, size: data.length, version: digest(data), body: new Blob([data]).stream() }
    },
  }
}

export interface Capture {
  handle: StandaloneConversationStorage
  fence: StandaloneLedgerFence
  turn: WorkspaceOwnershipTurn
  current(): boolean
  /** Host-selected source and independently retained pin, never supplied by the archive. */
  source: WorkspaceObjectAPI
  checkpoint: WorkspaceCheckpoint
  archive: Archive
  key: CryptoKey
}

function idle(state: ConversationState | undefined, sessionID: string) {
  return state && state.sessionID === sessionID && state.phase === "idle" && !state.turnID &&
    !state.admissionID && !state.turnRetry && !state.budgetReservation && !state.queue?.length && !state.lifecycleJobsSealed
}

export async function requireQuiet(tx: StandaloneConversationTransaction, sessionID: string) {
  await requireUnretiredScope(tx)
  const state = await tx.get<ConversationState>("state")
  if (!idle(state, sessionID)) throw new Error("Workspace is not idle")
  await requirePendingIndex(tx)
  if (await tx.get("lifecycleJobsSealed") || await tx.get(PODMAN_CREATE_INTENT)) throw new Error("Workspace is blocked")
  // This first offline path deliberately excludes native writer histories.
  for (const prefix of [WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX, "nativeWriterHost:v1:", "sessionJob:"]) {
    if ((await tx.list({ prefix, limit: 1 })).size) throw new Error("Workspace has pending work")
  }
  return state
}

function validSize(size: number) {
  return Number.isSafeInteger(size) && size > 0 && size <= MAX_BYTES
}

async function readVerified(archive: Archive, objectKey: string, checkpoint: WorkspaceCheckpoint, key: CryptoKey): Promise<Receipt | undefined> {
  const head = await archive.head(objectKey)
  if (!head) return undefined
  if (head.key !== objectKey || !validSize(head.size)) {
    throw new Error("Archive head mismatch")
  }
  const object = await archive.get(objectKey)
  if (!object) throw new Error("Archive object missing")
  if (object.key !== objectKey || object.size !== head.size) {
    await object.body.cancel()
    throw new Error("Archive object mismatch")
  }
  const data = await readBoundedResponseBytes(new Response(object.body), head.size, 5000)
  if (data.length !== head.size || digest(data) !== object.version) throw new Error("Archive bytes differ")
  const version = object.version
  const restored = await decryptBytes(data, key)
  await verifyWorkspaceSnapshot(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(restored)), checkpoint)
  return { checkpoint, key: objectKey, size: data.length, version }
}

export function requireCheckpointAuthorization(key: CryptoKey, current: () => boolean) {
  if (!current() || key.extractable || key.algorithm.name !== "AES-GCM" ||
    !("length" in key.algorithm) || key.algorithm.length !== 256) throw new Error("Checkpoint authorization unavailable")
}

/** A retry uses one immutable archive key. A failed PUT response is not proof of absence. */
type CaptureMode = "fresh" | "retry" | "reconcile"
async function captureObject(input: Capture, objectKey: string, mode: CaptureMode) {
  const { archive, key, checkpoint } = input
  if (mode !== "fresh") {
    const existing = await readVerified(archive, objectKey, checkpoint, key)
    if (existing) return existing
    if (mode === "reconcile") throw new Error("Checkpoint attempts exhausted")
  }
  return upload(input, objectKey, mode)
}

async function upload(input: Capture, objectKey: string, mode: CaptureMode) {
  const { archive, source, key, current, checkpoint } = input
  const snapshot = await exportWorkspaceObjects(source, checkpoint.revisionID, checkpoint.workspaceID)
  await verifyWorkspaceSnapshot(snapshot, checkpoint)
  const data = await encryptBytes(new TextEncoder().encode(JSON.stringify(snapshot)), key)
  if (data.length > MAX_BYTES || !current()) throw new Error("Checkpoint capture refused")
  const expected = digest(data)
  try { await archive.put(objectKey, data) }
  catch (error) {
    if (mode === "fresh") throw error
    const existing = await readVerified(archive, objectKey, checkpoint, key)
    if (!existing) throw error
    return existing
  }
  const stored = await readVerified(archive, objectKey, checkpoint, key)
  if (stored?.version !== expected) throw new Error("Archive bytes differ")
  return stored
}

async function publish(tx: StandaloneConversationTransaction, input: Capture, suffix: string, mode: CaptureMode) {
  const { source, key, current, checkpoint } = input
  requireCheckpointAuthorization(key, current)
  await requireQuiet(tx, input.turn.sessionID)
  const prior = await tx.get<Receipt>(CHECKPOINT_RECEIPT_KEY)
  if (prior !== undefined && prior.checkpoint.workspaceID !== checkpoint.workspaceID) throw new Error("Workspace identity mismatch")
  if ((await readWorkspaceHead(source)).revisionID !== checkpoint.revisionID) throw new Error("Workspace head changed")
  const receipt = await captureObject(input, `workspace/${checkpoint.workspaceID}/${suffix}`, mode)
  if (!current() || (await readWorkspaceHead(source)).revisionID !== checkpoint.revisionID) throw new Error("Workspace head changed")
  await tx.put(CHECKPOINT_RECEIPT_KEY, receipt)
  return receipt
}

/** The caller owns the scoped wake transaction; receipt and acknowledgement commit together. */
export async function writeStandaloneCheckpointInTransaction(
  tx: StandaloneConversationTransaction, input: Capture, request: { operationID: string; conversationID: string; mode: "retry" | "reconcile" },
): Promise<Receipt> {
  const { operationID, conversationID, mode } = request
  if (!STANDALONE_WAKE_TOKEN_PATTERN.test(operationID)) throw new TypeError("Invalid checkpoint request")
  await assertWorkspaceBinding(tx, input.fence, input.turn)
  return publish(tx, input, `${conversationScopeHash(conversationID)}/${operationID}`, mode)
}

/** Offline workspace-only publication, independent of the retry queue. */
export function writeStandaloneCheckpoint(input: Capture): Promise<Receipt> {
  const { handle, current } = input
  const turn = { ...input.turn }
  const fence = { ...input.fence }
  const { workspaceID, revisionID, sha256 } = input.checkpoint
  const capture = { ...input, turn, fence, checkpoint: { workspaceID, revisionID, sha256 } }
  return boundWorkspaceTransaction(handle, fence)(turn, String(fence.generation), current,
    tx => publish(tx, capture, crypto.randomUUID(), "fresh"))
}
