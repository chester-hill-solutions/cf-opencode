import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  type StandaloneLedgerTransaction,
} from "../../../../../scripts/standalone-workspace-ledger"

export type Entry = { key: string; intent: string; receipt: string; wake: string; state: "held" }
// Only deliberate caller rejections leave a fenced controller usable.
export class RequestError extends Error {}
const unavailable = "Authority unavailable. Stop and inspect the original request."

export function verifyFixture(root: string) {
  if (!/^\/tmp\/port-journal-[A-Za-z0-9]+$/.test(root)) throw new Error("Expected a disposable fixture")
  const info = lstatSync(root)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Expected a private fixture")
  }
  return info
}

type Options = { directorySync?: boolean; beforeDirectorySync?: () => void }

// DELETE/FULL plus a controller-side barrier, not SQLite's EXTRA mode.
// Capture the original identity and never follow a replacement symlink.
function barrier(root: string, { directorySync, beforeDirectorySync }: Options) {
  const original = verifyFixture(root)
  return () => {
    if (!directorySync) return
    try {
      const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        const current = fstatSync(fd)
        if (current.dev !== original.dev || current.ino !== original.ino ||
            current.uid !== original.uid || (current.mode & 0o077) !== 0) throw new Error("Changed directory")
        beforeDirectorySync?.()
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch (cause) {
      throw new Error("Commit uncertain. Inspect the original request before retrying.", { cause })
    }
  }
}

function entry(key: string, intent: string): Entry | undefined {
  const id = typeof key === "string" && /^op-([1-9]|10)$/.exec(key)?.[1]
  if (!id || intent !== "reserve-" + id) return undefined
  return { key, intent, receipt: "receipt-" + id, wake: "wake-" + id, state: "held" }
}

// This bounded qualification has ten operations. Verify the complete log and
// both indexes together. Missing state must never become permission to retry.
async function snapshot(tx: StandaloneLedgerTransaction): Promise<Entry[]> {
  const rows = await tx.list()
  const head = rows.get("head")
  if (typeof head !== "number" || !Number.isSafeInteger(head) || head > 10 || rows.size !== 1 + 3 * head) {
    throw new Error(unavailable)
  }
  const events: Entry[] = []
  for (let seq = 1; seq <= head; seq++) {
    const event = rows.get("event/" + seq) as Entry | undefined
    if (!event || !isDeepStrictEqual(event, entry(event.key, event.intent)) ||
        rows.get("receipt/" + event.key) !== seq || rows.get("wake/" + event.wake) !== event.receipt) {
      throw new Error(unavailable)
    }
    events.push(event)
  }
  return events
}

export async function provision(root: string, options: Options = {}) {
  const flush = barrier(root, options)
  await provisionStandaloneWorkspaceLedger(root)
  const ledger = await openStandaloneWorkspaceLedger(root)
  try {
    await ledger.transaction(tx => tx.put("head", 0))
    flush()
  } finally {
    await ledger.close()
  }
}

async function existing(root: string) {
  verifyFixture(root)
  const ledger = await openStandaloneWorkspaceLedger(root)
  try {
    await ledger.transaction(snapshot)
    return ledger
  } catch (error) {
    await ledger.close()
    throw error
  }
}

export async function openAuthority(root: string, options: Options = {}) {
  const flush = barrier(root, options)
  const ledger = await existing(root).catch(() => { throw new Error(unavailable) })
  // The fixture has one controller and one active handle. Refuse overlap
  // through the post-commit barrier, including retries and recovery reads.
  let busy = false
  let uncertain = false
  async function transaction<T>(run: (tx: StandaloneLedgerTransaction) => Promise<T>) {
    if (uncertain) throw new Error("Commit uncertain. Reopen and inspect the original request.")
    if (busy) throw new Error("Controller busy. Check the original request.")
    busy = true
    try {
      const result = await ledger.transaction(run)
      uncertain = true
      flush()
      uncertain = false
      return result
    } finally {
      busy = false
    }
  }
  const events = () => transaction(snapshot)
  return {
    events,
    async close() {
      if (busy) throw new Error("Controller busy. Wait for the original request.")
      await ledger.close()
    },
    async lookup(key: string) {
      return (await events()).find(row => row.key === key)
    },
    reserve(key: string, intent: string, beforeCommit?: () => void) {
      return transaction(async tx => {
        const log = await snapshot(tx)
        const original = log.find(row => row.key === key)
        if (original) {
          if (original.intent !== intent) throw new RequestError("Request conflict. Inspect the original request.")
          return original
        }
        const held = entry(key, intent)
        if (!held) throw new RequestError("Invalid synthetic request")
        const seq = log.length + 1
        await tx.put("receipt/" + key, seq)
        await tx.put("wake/" + held.wake, held.receipt)
        await tx.put("event/" + seq, held)
        await tx.put("head", seq)
        beforeCommit?.()
        return held
      })
    },
  }
}
