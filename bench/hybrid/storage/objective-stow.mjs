// Private, single-owner loopback rehearsal. Only the host has the Stow client.
import { openStandaloneWorkspaceOwnership } from "../../../scripts/standalone-workspace-ownership.ts"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { exportWorkspaceObjects, readWorkspaceCheckpoint } from "./backup.mjs"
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

const STORE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function ownerRecord(storeID) {
  if (typeof storeID !== "string" || !STORE_UUID.test(storeID)) throw new Error("Invalid objective store identity")
  return JSON.stringify({ schemaVersion: 1, storeID }) + "\n"
}

// The owner marker names the controller's store. A renamed or swapped
// directory fails closed before the ledger is opened.
export async function verifyObjectiveStoreOwner(root, storeID) {
  const expected = ownerRecord(storeID)
  let observed
  try { observed = await readFile(join(root, "objective-owner", "owner.json"), "utf8") }
  catch { throw new Error("Objective store owner missing") }
  if (observed !== expected) throw new Error("Objective store owner mismatch")
}

export async function openObjectiveStow(root, storeID) {
  const directory = join(root, "objective-owner")
  const created = await mkdir(directory, { mode: 0o700, recursive: true })
  if (created) await provisionStandaloneWorkspaceLedger(directory)
  if (storeID !== undefined) {
    const expected = ownerRecord(storeID)
    try { await writeFile(join(directory, "owner.json"), expected, { flag: "wx", mode: 0o600 }) }
    catch (error) {
      if (error?.code !== "EEXIST") throw error
      await verifyObjectiveStoreOwner(root, storeID)
    }
  }
  return openStore(directory)
}

// A missing ledger must fail recovery, never provision an empty replacement.
export async function openObjectiveReader(root, storeID) {
  const directory = join(root, "objective-owner")
  if (storeID !== undefined) await verifyObjectiveStoreOwner(root, storeID)
  const { lookup, read, head, writes, close } = await openStore(directory)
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
  async function edit(operationID, parentRevision, files, receiptCurrent, bound) {
    const origin = ledger
    const transaction = bound ? bound.effect : run => origin.transaction(run)
    const id = key(operationID)
    const input = snapshot(files)
    const inputSHA256 = await fingerprint(input)
    const parent = await read(parentRevision)
    const paths = new Set(input.map(file => file.path))
    const removed = parent.files.filter(file => !paths.has(file.path)).map(({ path }) => ({ path, delete: true }))
    const proposed = { operationID, parentRevision, revisionID: randomUUID(), inputSHA256, status: "unknown" }
    const existing = await transaction(async tx => {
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
    const publish = () => applyWorkspaceEdits(service.objects, parentRevision, [...input, ...removed], proposed.revisionID)
    // Intent and external publication must stay separate commits. Recheck
    // ownership after the intent, holding the fence across the Stow write.
    const result = await (bound ? bound.publish(publish) : publish())
    if (result.status === "committed" || result.status === "conflict") {
      // Retirement here rolls back the terminal receipt, never the earlier intent or Stow PUT.
      await origin.transaction(tx => tx.put(id, { ...proposed, status: result.status }), receiptCurrent, origin.fence)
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
    async bindEdit(identity) {
      const turn = Object.freeze({ ...identity })
      const owner = await openStandaloneWorkspaceOwnership(ledger)
      const { generation } = await owner.bindTurn(turn)
      let publications = 0
      const effect = run => owner.effect(run, turn)
      const publish = run => effect(() => {
        publications++
        return run()
      })
      return {
        operationID: turn.operationID, generation, publications: () => publications,
        edit: (parent, input, current) => edit(turn.operationID, parent, input, current, { effect, publish }),
      }
    },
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
    async backup(workspaceID) {
      const checkpoint = await readWorkspaceCheckpoint(service.objects, workspaceID)
      const snapshot = await exportWorkspaceObjects(service.objects, checkpoint.revisionID, workspaceID)
      return { checkpoint, snapshot }
    },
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
