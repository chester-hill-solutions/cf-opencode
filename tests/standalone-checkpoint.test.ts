import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { decryptBytes } from "../src/archive-crypto"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import {
  openStandaloneWorkspaceOwnership,
} from "../scripts/standalone-workspace-ownership"
import {
  readWorkspaceCheckpoint, restoreWorkspaceObjects,
} from "../bench/hybrid/storage/backup.mjs"
import { createWorkspace, applyWorkspaceEdits, readWorkspaceFile, type WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"
import {
  CHECKPOINT_RECEIPT_KEY, standaloneCheckpointArchive, writeStandaloneCheckpoint,
} from "../scripts/standalone-checkpoint"

const encoder = new TextEncoder()

function workspaceObjects(path: string): WorkspaceObjectAPI & { close(): void; create(): Promise<void>; list(): Promise<{ keys: string[]; truncated: false }> } {
  const db = new Database(path)
  const create = () => db.run("CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, data BLOB NOT NULL, etag TEXT NOT NULL, contentType TEXT)")
  create()
  let next = 0
  return {
    close() { db.close() },
    async create() { create() },
    async list() {
      const rows = db.query<{ key: string }, []>("SELECT key FROM objects").all()
      return { keys: rows.map(row => row.key), truncated: false }
    },
    async get(key) {
      const value = db.query("SELECT data, etag, contentType FROM objects WHERE key = ?").get(key) as { data: Uint8Array; etag: string; contentType: string | null } | null
      if (!value) throw Object.assign(new Error("not found"), { status: 404 })
      const data = new Uint8Array(value.data)
      return { data, etag: value.etag, contentType: value.contentType ?? undefined }
    },
    async put(key, data, putOptions = {}) {
      const previous = db.query("SELECT etag FROM objects WHERE key = ?").get(key) as { etag: string } | null
      if ((putOptions.ifNoneMatch === "*" && previous) ||
        (putOptions.ifMatch !== undefined && previous?.etag !== putOptions.ifMatch)) {
        throw Object.assign(new Error("precondition failed"), { status: 412 })
      }
      db.query("INSERT OR REPLACE INTO objects VALUES (?, ?, ?, ?)").run(key, data, "etag-" + ++next, putOptions.contentType ?? null)
    },
  }
}

async function key(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
}

type Capture = Parameters<typeof writeStandaloneCheckpoint>[0]
const turn = { sessionID: "session-a", turnID: "turn-a", operationID: "operation-a" }
const idle = { phase: "idle", sessionID: turn.sessionID }
const file = { path: "bin/run", data: encoder.encode("retained\n"), executable: true }

async function fixture(run: (input: Capture, reopen: () => Promise<Capture>, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "standalone-checkpoint-"))
  const directory = join(root, "state")
  const archiveDirectory = join(root, "archive")
  const source = workspaceObjects(join(root, "objects.sqlite"))
  const workspaceID = crypto.randomUUID()
  const handles: Capture["handle"][] = []
  try {
    for (const path of [directory, archiveDirectory]) {
      await mkdir(path, { mode: 0o700 })
      await provisionStandaloneConversationStorage(path)
    }
    const created = await createWorkspace(source, [file], crypto.randomUUID())
    if (created.status !== "committed") throw new Error("workspace did not commit")
    const checkpoint = await readWorkspaceCheckpoint(source, workspaceID)
    const cryptoKey = await key()
    async function reopen() {
      for (const db of handles.splice(0)) await db.close()
      const handle = await openStandaloneConversationStorage(directory, "conversation-checkpoint")
      handles.push(handle)
      const store = await openStandaloneConversationStorage(archiveDirectory, "private-archive")
      handles.push(store)
      return { handle, fence: handle.fence, turn, source, checkpoint, key: cryptoKey,
        archive: standaloneCheckpointArchive(store), current: () => true }
    }
    const input = await reopen()
    const owner = await openStandaloneWorkspaceOwnership(input.handle)
    await owner.bindTurn(turn)
    await input.handle.storage.put("state", idle)
    await run(input, reopen, root)
  } finally {
    source.close()
    for (const db of handles) await db.close()
    await rm(root, { recursive: true, force: true })
  }
}

test("standalone checkpoint preserves the verified workspace across interruption and SQLite reopen", () =>
  fixture(async (input, reopen, root) => {
    const receipt = await writeStandaloneCheckpoint(input)
    const { source, archive, checkpoint, handle } = input
    expect(receipt.checkpoint).toEqual(checkpoint)
    const revision = crypto.randomUUID()
    await applyWorkspaceEdits(source, checkpoint.revisionID, [{ path: file.path, data: "changed" }], revision)
    const next = { ...input, checkpoint: await readWorkspaceCheckpoint(source, checkpoint.workspaceID) }
    expect(next.checkpoint.revisionID).toBe(revision)
    await expect(writeStandaloneCheckpoint(input)).rejects.toThrow("head changed")
    await expect(writeStandaloneCheckpoint({ ...next, archive: { ...archive, async put(...args) {
      await archive.put(...args)
      throw new Error("lost archive acknowledgement")
    } } })).rejects.toThrow("lost archive acknowledgement")
    await expect(writeStandaloneCheckpoint({ ...next, archive: { ...archive, async get(name) {
      const object = await archive.get(name)
      if (!object) throw new Error("missing archive")
      const bytes = new Uint8Array(await new Response(object.body).arrayBuffer())
      bytes[0] = 0
      return { ...object, body: new Blob([bytes]).stream() }
    } } })).rejects.toThrow("bytes differ")
    let active = true
    await expect(writeStandaloneCheckpoint({ ...next, current: () => active, archive: { ...archive, async get(name) {
      const stored = await archive.get(name)
      active = false
      return stored
    } } })).rejects.toThrow()
    expect(active).toBe(false)
    expect(await handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)

    const fresh = await reopen()
    expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)
    const stored = await fresh.archive.get(receipt.key)
    if (!stored) throw new Error("missing prior archive")
    expect(stored.version).toBe(receipt.version)
    const ciphertext = new Uint8Array(await new Response(stored.body).arrayBuffer())
    expect(ciphertext.length).toBe(receipt.size)
    const snapshot = JSON.parse(new TextDecoder().decode(await decryptBytes(ciphertext, fresh.key)))
    const restored = workspaceObjects(join(root, "restore.sqlite"))
    try {
      await restoreWorkspaceObjects(restored, snapshot, checkpoint)
      expect(await readWorkspaceCheckpoint(restored, checkpoint.workspaceID)).toEqual(checkpoint)
      expect(await readWorkspaceFile(restored, checkpoint.revisionID, file.path)).toMatchObject(file)
    } finally { restored.close() }
    const owner = await openStandaloneWorkspaceOwnership(fresh.handle)
    await owner.bindTurn(turn)
    await expect(writeStandaloneCheckpoint({ ...fresh, checkpoint: next.checkpoint, fence: input.fence })).rejects.toThrow()
    expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)
    const saved = await writeStandaloneCheckpoint({ ...fresh, checkpoint: next.checkpoint })
    expect(saved.checkpoint.revisionID).toBe(revision)
    expect(saved.key).not.toBe(receipt.key)
  }))

test("standalone checkpoint refuses stale binding, active work and unverified sources before upload", () =>
  fixture(async input => {
    let writes = 0
    const capture = { ...input, archive: { ...input.archive, async put() { writes++ } } }
    const { handle, fence } = input
    await expect(writeStandaloneCheckpoint({ ...capture, fence: { ...fence, ownerNonce: "retired" } })).rejects.toThrow()
    await expect(writeStandaloneCheckpoint({ ...capture, turn: { ...turn, operationID: "different" } })).rejects.toThrow()
    await expect(writeStandaloneCheckpoint({ ...capture, checkpoint: { ...input.checkpoint, sha256: "0".repeat(64) } })).rejects.toThrow()
    for (const busy of [{ phase: "running" }, { turnID: "active" }, { budgetReservation: { dispatched: true } }]) {
      await handle.storage.put("state", { ...idle, ...busy })
      await expect(writeStandaloneCheckpoint(capture)).rejects.toThrow("not idle")
    }
    await handle.storage.put("state", idle)
    const owner = await openStandaloneWorkspaceOwnership(handle)
    await owner.ledger.transaction(tx => tx.put("workspace-tool:v1:pending", { result: { status: "unknown" } }))
    await expect(writeStandaloneCheckpoint(capture)).rejects.toThrow("pending work")
    expect(writes).toBe(0)
    expect(await handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toBeUndefined()
  }))
