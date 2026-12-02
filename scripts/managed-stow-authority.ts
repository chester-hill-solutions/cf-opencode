import { createHmac } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { WorkspaceObjectAPI } from "../runtime/stow/workspace.mjs"

const MARKER_KEY = "service/authority-v1"
const LOCAL_MARKER = "managed-stow-authority.json"
const PURPOSE = "aboiteau-managed-stow-authority-v1"
const MAX_MARKER_BYTES = 256

function readBounded(fd: number): Uint8Array {
  const buffer = Buffer.allocUnsafe(MAX_MARKER_BYTES + 1)
  let length = 0
  while (length < buffer.length) {
    const count = readSync(fd, buffer, length, buffer.length - length, null)
    if (count === 0) break
    length += count
  }
  if (length > MAX_MARKER_BYTES) throw new Error("Managed Stow local authority confirmation is too large")
  return buffer.subarray(0, length)
}

function identityFor(peerToken: string): string {
  return createHmac("sha256", peerToken).update(PURPOSE).digest("hex")
}

function assertPrivateRoot(root: string): void {
  const stat = lstatSync(root)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Managed Stow authority root is not private")
  }
}

function parseMarker(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_MARKER_BYTES) throw new Error("Managed Stow authority marker is too large")
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }
  catch { throw new Error("Managed Stow authority marker is invalid") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Managed Stow authority marker is invalid")
  const record = parsed as Record<string, unknown>
  if (Object.keys(record).length !== 2 || record.schemaVersion !== 1 ||
    typeof record.identity !== "string" || !/^[a-f0-9]{64}$/.test(record.identity)) {
    throw new Error("Managed Stow authority marker is invalid")
  }
  return record.identity
}

function readLocalIdentity(root: string): string | undefined {
  const path = join(root, LOCAL_MARKER)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > MAX_MARKER_BYTES) {
    throw new Error("Managed Stow local authority confirmation is unsafe")
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("Managed Stow local confirmation changed while being read")
    return parseMarker(readBounded(fd))
  } finally { closeSync(fd) }
}

function persistLocalIdentity(root: string, identity: string): void {
  const path = join(root, LOCAL_MARKER)
  const temporary = join(root, `.managed-stow-authority-${process.pid}-${Date.now()}.tmp`)
  const body = JSON.stringify({ schemaVersion: 1, identity }) + "\n"
  try {
    writeFileSync(temporary, body, { flag: "wx", mode: 0o600 })
    const file = openSync(temporary, "r")
    try { fsyncSync(file) } finally { closeSync(file) }
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const current = readLocalIdentity(root)
      if (current !== identity) throw new Error("Managed Stow local authority confirmation conflicts")
      rmSync(temporary, { force: true })
      return
    }
    renameSync(temporary, path)
    const directory = openSync(root, "r")
    try { fsyncSync(directory) } finally { closeSync(directory) }
  } finally { rmSync(temporary, { force: true }) }
}

function isNotFound(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { status?: unknown }).status === 404
}

function isConditionalConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const value = error as { code?: unknown; status?: unknown }
  return value.code === "precondition_failed" || value.status === 409 || value.status === 412
}

async function readRemoteIdentity(api: WorkspaceObjectAPI): Promise<string | undefined> {
  try { return parseMarker((await api.get(MARKER_KEY)).data) }
  catch (error) {
    if (isNotFound(error)) return undefined
    throw new Error("Could not verify managed Stow authority marker")
  }
}

async function assertHeadAbsent(api: WorkspaceObjectAPI): Promise<void> {
  let present = true
  try { await api.get("workspace/head") }
  catch (error) {
    if (isNotFound(error)) present = false
    else throw new Error("Could not verify managed Stow workspace head")
  }
  if (present) throw new Error("Managed Stow storage already contains a workspace head")
}

async function ensureRemoteMarker(api: WorkspaceObjectAPI, identity: string, localExists: boolean): Promise<void> {
  const existing = await readRemoteIdentity(api)
  if (existing !== undefined) {
    if (existing !== identity) throw new Error("Managed Stow authority marker belongs to a different scope")
    return
  }
  if (localExists) throw new Error("Managed Stow authority marker is missing after local confirmation")
  await assertHeadAbsent(api)
  const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, identity }))
  try {
    await api.put(MARKER_KEY, bytes, { ifNoneMatch: "*", contentType: "application/json" })
  } catch (error) {
    if (!isConditionalConflict(error)) {
      // A lost PUT acknowledgement is resolved only by reading back the exact marker.
      const afterUnknown = await readRemoteIdentity(api)
      if (afterUnknown !== identity) throw new Error("Managed Stow authority marker creation is unknown")
      return
    }
  }
  if (await readRemoteIdentity(api) !== identity) throw new Error("Managed Stow authority marker was not durably created")
}

/** Pair one managed scope with its persistent Stow data before opening any listener. */
export async function verifyManagedStowAuthority(root: string, peerToken: string, api: WorkspaceObjectAPI): Promise<void> {
  assertPrivateRoot(root)
  if (!/^[A-Za-z0-9_-]{43}$/.test(peerToken)) throw new Error("Managed Stow peer token is invalid")
  const identity = identityFor(peerToken)
  const local = readLocalIdentity(root)
  if (local !== undefined && local !== identity) throw new Error("Managed Stow local authority confirmation belongs to a different scope")
  await ensureRemoteMarker(api, identity, local !== undefined)
  if (local === undefined) persistLocalIdentity(root, identity)
}
