import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { verifySessionOwner } from "../../src/conversation/session-owner"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage,
} from "../../scripts/standalone-conversation-storage"
import {
  openStandaloneWorkspaceOwnership,
} from "../../scripts/standalone-workspace-ownership"
import {
  readWorkspaceCheckpoint,
} from "../../bench/hybrid/storage/backup.mjs"
import { createWorkspace, type WorkspaceObjectAPI } from "../../runtime/stow/workspace.mjs"
import {
  standaloneCheckpointArchive, type Capture,
} from "../../scripts/standalone-checkpoint"

const encoder = new TextEncoder()

export function workspaceObjects(path: string): WorkspaceObjectAPI & { close(): void; create(): Promise<void>; list(): Promise<{ keys: string[]; truncated: false }> } {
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

export const turn = { sessionID: "session-a", turnID: "turn-a", operationID: "operation-a" }
export const idle = { phase: "idle", sessionID: turn.sessionID }
export const file = { path: "bin/run", data: encoder.encode("retained\n"), executable: true }

export async function fixture(run: (input: Capture, reopen: () => Promise<Capture>, root: string) => Promise<void>) {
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
    await verifySessionOwner(input.handle, true)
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
