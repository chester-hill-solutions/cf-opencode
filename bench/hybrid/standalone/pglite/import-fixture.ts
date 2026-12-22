import type { PGlite } from "@electric-sql/pglite"
import { isDeepStrictEqual } from "node:util"
import { writeSync } from "node:fs"
import { join } from "node:path"
import { readLegacyFixture } from "../../../../scripts/standalone-ledger-migration"
import {
  openStandaloneWorkspaceLedger, setStandaloneLedgerBarrierHooksForTests,
} from "../../../../scripts/standalone-workspace-ledger"
import { SOURCE_DIGEST, sourceRows } from "../../../../tests/standalone-ledger-migration-fixture"
import { verifyFixture } from "./journal/authority"
import { locked } from "./owner"
import { checkOwner, deferForeignKeyFailure, scope } from "./pair-store"
import { postgresKV } from "./postgres-kv"

const marker = "fixture-import-v1"
export const copiedRows = new Map(sourceRows.map(([key, value]) => [key, JSON.parse(value) as unknown] as const))
copiedRows.set(marker, SOURCE_DIGEST)

export async function copy(
  db: PGlite, path: string, input: string,
  options: { generation: number; rejectCommit?: boolean; staged?: () => void },
) {
  const { rows, digest } = await readLegacyFixture(input, 1, path)
  if (digest !== SOURCE_DIGEST) throw Error("Unexpected fixture digest")
  return db.transaction(async tx => {
    const owner = await tx.query<{ generation: number }>("SELECT generation FROM owners WHERE scope=$1 FOR UPDATE", [scope])
    checkOwner(owner.rows[0]?.generation, options.generation)
    const kv = postgresKV(tx, scope)
    const current = await kv.list()
    if (current.size) {
      if (!isDeepStrictEqual(current, copiedRows)) throw Error("Destination differs")
      return "replayed"
    }
    for (const { key, value } of rows) await kv.put(key, JSON.parse(value))
    await kv.put(marker, digest)
    if (!isDeepStrictEqual(await kv.list(), copiedRows)) throw Error("Staged import differs")
    options.staged?.()
    if (options.rejectCommit) await deferForeignKeyFailure(tx)
    return "copied"
  })
}

// Only the boundary and original owner token reach the observer.
function pause(boundary: string, owner: unknown): never {
  writeSync(1, JSON.stringify({ boundary, owner }) + "\n")
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
  throw new Error("Observer did not terminate the importer")
}

export function legacyInput(root: string) {
  return { sourcePath: join(root, "source", "legacy.sqlite"), fixtureVersion: 1, expectedDigest: SOURCE_DIGEST } as const
}

async function runChild() {
  const root = process.cwd()
  verifyFixture(root)
  const [store, boundary] = process.argv[2].split(":")
  if (boundary !== "staged" && boundary !== "committed") throw Error("Unknown import boundary")
  const input = legacyInput(root)
  if (store === "SQLite") {
    const ledger = await openStandaloneWorkspaceLedger(join(root, "ledger"), { recovery: true })
    try {
      // Persist the lease before the import so even rollback advances the next generation.
      await ledger.migrate({ expectedFence: ledger.fence })
      if (boundary === "staged") {
        setStandaloneLedgerBarrierHooksForTests({ beforeCommit: () => pause("staged", ledger.fence) })
      }
      const result = await ledger.importLegacyFixture({ ...input, expectedFence: ledger.fence })
      if (result.skipped || result.imported !== sourceRows.length) throw Error("Expected fresh import")
      pause("committed", ledger.fence)
    } finally { await ledger.close() }
  }
  if (store === "PGlite") {
    await locked(root, process.env.JOURNAL_MARKER ?? "", false, async db => {
      const result = await copy(db, join(root, "db"), input.sourcePath, {
        generation: 1,
        staged() { if (boundary === "staged") pause("staged", 1) },
      })
      if (result !== "copied") throw Error("Expected fresh import")
      pause("committed", 1)
    })
  } else throw Error("Unknown import store")
}

if (import.meta.main) await runChild()
