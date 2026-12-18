import { randomUUID } from "node:crypto"
import { link, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

export function lockHolderAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try { process.kill(pid, 0); return true } catch (probe) { return (probe as { code?: string }).code === "EPERM" }
}

// Move a dead-owner lock aside, then verify the moved bytes are the lock we
// tested. If a fresh owner published in between, restore its lock and refuse.
async function reclaimStaleLock(state: string, fileName: string, observed: string, label: string) {
  const path = join(state, fileName)
  const quarantine = join(state, fileName + ".stale-" + randomUUID())
  try { await rename(path, quarantine) }
  catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return true
    throw error
  }
  const moved = await readFile(quarantine, "utf8").catch(() => undefined)
  if (moved !== observed) {
    // Never delete a displaced live owner's lock: restore it if the path is
    // free, otherwise preserve the quarantine file for operator inspection.
    try { await link(quarantine, path) }
    catch { throw new Error(label + " lock changed during reclaim") }
    await unlink(quarantine).catch(() => undefined)
    return false
  }
  await unlink(quarantine).catch(() => undefined)
  return true
}

async function readExistingLock(path: string, label: string) {
  try { return await readFile(path, "utf8") }
  catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined
    throw new Error(label + " lock is busy or unreadable")
  }
}

const activeTokens = new Set<string>()

// Publish the complete token atomically with link(2); a concurrent reader
// never observes an empty or partial lock file.
async function publishLockToken(state: string, fileName: string, path: string, token: string) {
  const temporary = join(state, fileName + ".tmp-" + randomUUID())
  try {
    await writeFile(temporary, token, { flag: "wx", mode: 0o600 })
    await link(temporary, path)
    activeTokens.add(token)
    return true
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return false
    throw error
  } finally { await unlink(temporary).catch(() => undefined) }
}

function lockIsLive(existing: string, label: string): boolean {
  const parsed = /^(\d+) [0-9a-f-]{36}\n$/.exec(existing)
  if (!parsed) throw new Error(label + " lock is busy or unreadable")
  return activeTokens.has(existing) || lockHolderAlive(Number(parsed[1]))
}

export interface StateLockOptions {
  readonly label?: string
  readonly removedMessage?: string
}

/** Publish a private PID-token lock file with atomic link(2); reclaim only a dead holder. */
export async function acquireStateLock(state: string, fileName: string, options: StateLockOptions = {}) {
  const label = options.label ?? "Service instance"
  const path = join(state, fileName)
  const token = process.pid + " " + randomUUID() + "\n"
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await readExistingLock(path, label)
    if (existing === undefined) {
      // Publish only when the lock is absent or after stale reclaim, so a
      // duplicate holding against a live lock writes nothing to the state dir.
      if (await publishLockToken(state, fileName, path, token)) {
        return {
          async release() {
            try {
              if (await readFile(path, "utf8").catch(() => undefined) === token) await unlink(path).catch(() => undefined)
            } finally { activeTokens.delete(token) }
          },
        }
      }
      continue
    }
    if (lockIsLive(existing, label)) {
      throw new Error(options.removedMessage ?? "Another instance owns this state directory")
    }
    if (!await reclaimStaleLock(state, fileName, existing, label)) throw new Error(label + " lock changed during reclaim")
  }
  throw new Error("Could not acquire the " + label.toLowerCase() + " lock")
}
