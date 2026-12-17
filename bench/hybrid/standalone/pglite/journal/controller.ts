import { randomUUID } from "node:crypto"
import { closeSync, constants, fstatSync, openSync } from "node:fs"
import { openAuthority, provision, RequestError, verifyFixture } from "./authority"

const busy = "Controller busy. Check the active owner and the original request before retrying."
const stale = "Stale controller generation. Check the original request with the current owner."
const uncertain = "Commit uncertain. Close this controller and reconcile the original request after reopening."

export function acquire(root: string) {
  const original = verifyFixture(root)
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  function check() {
    const path = verifyFixture(root)
    const held = fstatSync(fd)
    if (held.dev !== original.dev || held.ino !== original.ino ||
        held.dev !== path.dev || held.ino !== path.ino) throw new Error(stale)
  }
  try {
    check()
    // flock uses the inherited open file description. Our directory descriptor
    // keeps the lock after the helper exits, until close or process death.
    const result = Bun.spawnSync(["/usr/bin/flock", "-n", "0"], {
      stdin: fd, stdout: "ignore", stderr: "ignore", timeout: 5000,
    })
    if (result.exitCode === 1) throw new Error(busy)
    if (!result.success) throw new Error("Cannot lock the journal. Check Linux flock and the active owner.")
    check()
    return { check, release: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export async function provisionController(root: string) {
  const owner = acquire(root)
  try {
    await provision(root, { directorySync: true, beforeDirectorySync: owner.check })
  } finally {
    owner.release()
  }
}

export async function openController(root: string, options: { beforeDirectorySync?: () => void } = {}) {
  const generation = randomUUID()
  const owner = acquire(root)
  let pending = false
  let failed = false
  let closing: Promise<void> | undefined
  const source = await openAuthority(root, {
    directorySync: true,
    beforeDirectorySync() {
      options.beforeDirectorySync?.()
      owner.check()
    },
  }).catch(error => {
    owner.release()
    throw error
  })

  async function run<T>(token: string, action: () => Promise<T>) {
    if (closing || token !== generation) throw new Error(stale)
    if (pending) throw new Error(busy)
    if (failed) throw new Error(uncertain)
    pending = true
    try {
      owner.check()
      const result = await action()
      owner.check()
      return result
    } catch (error) {
      // Preserve the original storage diagnostic even if the failure happened
      // before COMMIT. Only expected input errors can safely reuse this handle.
      if (!(error instanceof RequestError)) failed = true
      throw error
    } finally {
      pending = false
    }
  }

  return Object.freeze({
    generation,
    reserve(token: string, key: string, intent: string, beforeCommit?: () => void) {
      return run(token, () => source.reserve(key, intent, () => {
        beforeCommit?.()
        owner.check()
      }))
    },
    lookup: (token: string, key: string) => run(token, () => source.lookup(key)),
    events: (token: string) => run(token, () => source.events()),
    async close() {
      if (pending) throw new Error(busy)
      // A repeated close must never close a descriptor reused by a later owner.
      closing ??= source.close().then(owner.release)
      await closing
    },
  })
}
