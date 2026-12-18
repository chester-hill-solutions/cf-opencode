// Private, single-owner loopback rehearsal. Only the host has the Stow client.
import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { startNativeWorkspaceStore } from "./native-service.mjs"
import {
  applyWorkspaceEdits, digest, jsonBytes, normalizedEdits, readWorkspaceHead, readWorkspaceRevision,
  reconcileWorkspaceEdit, REVISION_PREFIX, WRITER_UUID,
} from "./workspace.mjs"

function key(operationID) {
  if (typeof operationID !== "string" || !operationID.trim()) throw new Error("Missing objective operation")
  return "objective-edit:v1:" + operationID
}

function snapshot(files) {
  return normalizedEdits(files.map(({ path, mode, data }) => {
    if (!(data instanceof Uint8Array) || (mode !== 0o644 && mode !== 0o755)) throw new Error("Invalid objective file")
    return { path, executable: mode === 0o755, data }
  }), { allowEmpty: true }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

async function fingerprint(files) {
  const rows = await Promise.all(files.map(async ({ path, executable, data }) => [path, executable, await digest(data)]))
  return digest(jsonBytes(rows))
}

export async function openObjectiveStow(root) {
  const directory = join(root, "objective-owner")
  const created = await mkdir(directory, { mode: 0o700, recursive: true })
  if (created) await provisionStandaloneWorkspaceLedger(directory)
  return openStore(directory)
}

// A missing ledger must fail recovery, never provision an empty replacement.
export async function openObjectiveReader(root) {
  const { lookup, read, head, writes, close } = await openStore(join(root, "objective-owner"))
  return { lookup, read, head, writes, close }
}

async function openStore(directory) {
  let ledger = await openStandaloneWorkspaceLedger(directory)
  let generation = 0, priorWrites = 0
  const start = () => startNativeWorkspaceStore({
    cacheRoot: import.meta.dir, dataDir: join(directory, "data"), cacheDir: join(directory, "cache"), generation: ++generation,
  })
  let service = await start().catch(async error => { await ledger.close(); throw error })

  async function read(revisionID) {
    const { parentRevision, files } = await readWorkspaceRevision(service.objects, revisionID)
    return { revisionID, parentRevision, files: files.map(({ path, mode, data }) => ({ path, mode, data })) }
  }

  async function head() {
    return (await readWorkspaceHead(service.objects)).revisionID
  }

  // Commit the identity before the first PUT. An existing intent is never
  // permission to dispatch again, even if the prior reply was lost.
  async function edit(operationID, parentRevision, files, receiptCurrent) {
    const id = key(operationID)
    const input = snapshot(files)
    const inputSHA256 = await fingerprint(input)
    const parent = await read(parentRevision)
    const paths = new Set(input.map(file => file.path))
    const removed = parent.files.filter(file => !paths.has(file.path)).map(({ path }) => ({ path, delete: true }))
    const proposed = { operationID, parentRevision, revisionID: randomUUID(), inputSHA256, status: "unknown" }
    const existing = await ledger.transaction(async tx => {
      const saved = await tx.get(id)
      if (saved === undefined) await tx.put(id, proposed)
      return saved
    })
    if (existing !== undefined) {
      if (existing.operationID !== operationID || existing.parentRevision !== parentRevision || existing.inputSHA256 !== inputSHA256) {
        throw new Error("Objective operation reused with different input")
      }
      return read(existing.revisionID)
    }
    const result = await applyWorkspaceEdits(service.objects, parentRevision, [...input, ...removed], proposed.revisionID)
    if (result.status === "committed" || result.status === "conflict") {
      // Retirement here rolls back the terminal receipt, never the earlier intent or Stow PUT.
      await ledger.transaction(tx => tx.put(id, { ...proposed, status: result.status }), receiptCurrent)
    }
    return read(proposed.revisionID)
  }

  async function lookup(operationID, { withholdRevision } = {}) {
    const saved = await ledger.transaction(tx => tx.get(key(operationID)))
    if (!saved || saved.operationID !== operationID || !WRITER_UUID.test(saved.revisionID) || !WRITER_UUID.test(saved.parentRevision)) {
      throw new Error("Missing or invalid objective intent")
    }
    const { revisionID, parentRevision } = saved
    const identity = { operationID, parentRevision, revisionID }
    const unknown = { ...identity, status: "unknown" }
    // A test can drop one ancestry response, never supply an alternate result.
    const objects = service.objects
    const api = withholdRevision ? { ...objects, get(name) {
      if (name === REVISION_PREFIX + withholdRevision) throw new Error("Withheld ancestry")
      return objects.get(name)
    } } : objects
    const { status } = await reconcileWorkspaceEdit(api, identity)
    if (status !== "committed" && status !== "conflict") return unknown
    if (saved.status !== "unknown" && saved.status !== status) return unknown
    try {
      const revision = await read(revisionID)
      if (await fingerprint(snapshot(revision.files)) !== saved.inputSHA256) return unknown
    } catch { return unknown }
    return { ...identity, status }
  }

  return {
    read, head, edit, lookup,
    async seed(files) {
      const result = await service.api("workspace-create", { files: snapshot(files) })
      if (result.status !== "committed") throw new Error("Objective seed did not commit")
      return read(result.revisionID)
    },
    async advance() {
      // A distinct committed revision with the very same tree.
      const parent = await read(await head())
      const later = await edit(randomUUID(), parent.revisionID, parent.files)
      if (await head() !== later.revisionID) throw new Error("Objective HEAD did not advance")
      return later.revisionID
    },
    async writes() { return priorWrites + service.api.writeCount() },
    async restart() {
      priorWrites += service.api.writeCount()
      await service.crash("objective acknowledgement lost")
      await ledger.close()
      ledger = await openStandaloneWorkspaceLedger(directory)
      service = await start()
    },
    async close() {
      try { await service.stop() } finally { await ledger.close() }
    },
  }
}
