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
import { boundWorkspaceTransaction, type WorkspaceOwnershipTurn } from "./standalone-workspace-ownership"

export const CHECKPOINT_RECEIPT_KEY = "standalone:workspace-checkpoint:v1"
const MAX_BYTES = 2 * 1024 * 1024 // #465 logical set (1 MiB), base64, JSON and ABO1 framing
type Archive = Pick<ArchiveRepository, "put" | "get" | "head">
type Receipt = { checkpoint: WorkspaceCheckpoint; key: string; version: string; size: number }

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

interface Capture {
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

async function verifyStored(archive: Archive, receipt: Receipt, key: CryptoKey) {
  const head = await archive.head(receipt.key)
  if (head?.key !== receipt.key || head.size !== receipt.size) throw new Error("Archive head mismatch")
  const object = await archive.get(receipt.key)
  if (!object) throw new Error("Archive object missing")
  if (object.key !== receipt.key || object.size !== receipt.size || object.version !== receipt.version) {
    await object.body.cancel()
    throw new Error("Archive object mismatch")
  }
  const data = await readBoundedResponseBytes(new Response(object.body), receipt.size, 5000)
  if (data.length !== receipt.size || digest(data) !== receipt.version) throw new Error("Archive bytes differ")
  const restored = await decryptBytes(data, key)
  await verifyWorkspaceSnapshot(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(restored)), receipt.checkpoint)
}

function requireAuthorization(key: CryptoKey, current: () => boolean) {
  if (!current() || key.extractable || key.algorithm.name !== "AES-GCM" ||
    !("length" in key.algorithm) || key.algorithm.length !== 256) throw new Error("Checkpoint authorization unavailable")
}

/** Offline workspace-only publication. Hold the scoped SQLite writer fence across
 * the bounded local copy; an interrupted copy can orphan only a fresh archive key. */
export async function writeStandaloneCheckpoint(input: Capture): Promise<Receipt> {
  const { handle, archive, source, key, current } = input
  const { workspaceID, revisionID, sha256 } = input.checkpoint
  const checkpoint = { workspaceID, revisionID, sha256 }
  const turn = { ...input.turn }
  const fence = { ...input.fence }
  const bound = boundWorkspaceTransaction(handle, fence)
  return bound(turn, String(fence.generation), current, async tx => {
    requireAuthorization(key, current)
    await requireQuiet(tx, turn.sessionID)
    const prior = await tx.get<Receipt>(CHECKPOINT_RECEIPT_KEY)
    if (prior !== undefined && prior.checkpoint.workspaceID !== workspaceID) throw new Error("Workspace identity mismatch")
    if ((await readWorkspaceHead(source)).revisionID !== revisionID) throw new Error("Workspace head changed")
    const snapshot = await exportWorkspaceObjects(source, revisionID, workspaceID)
    await verifyWorkspaceSnapshot(snapshot, checkpoint)
    const data = await encryptBytes(new TextEncoder().encode(JSON.stringify(snapshot)), key)
    if (data.length > MAX_BYTES || !current()) throw new Error("Checkpoint capture refused")
    const receipt = { checkpoint, key: `workspace/${workspaceID}/${crypto.randomUUID()}`, size: data.length, version: digest(data) }
    await archive.put(receipt.key, data)
    await verifyStored(archive, receipt, key)
    if ((await readWorkspaceHead(source)).revisionID !== revisionID) throw new Error("Workspace head changed")
    await tx.put(CHECKPOINT_RECEIPT_KEY, receipt)
    return receipt
  })
}