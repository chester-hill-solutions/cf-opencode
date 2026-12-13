import { lstatSync, mkdirSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { PGlite } from "@electric-sql/pglite"
import { verifyFixture, type Entry } from "./authority"

export async function openProjection(root: string) {
  verifyFixture(root)
  const path = root + "/projection"
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Expected a private projection")
  }
  const db = await PGlite.create(path, { relaxedDurability: false })
  try {
    await db.exec(`CREATE TABLE IF NOT EXISTS projection (
      seq int PRIMARY KEY, key text UNIQUE NOT NULL, intent text NOT NULL,
      receipt text NOT NULL, wake text NOT NULL, state text NOT NULL)`)
    return db
  } catch (error) {
    await db.close()
    throw error
  }
}

const select = "SELECT seq, key, intent, receipt, wake, state FROM projection ORDER BY seq"

export async function readProjection(db: PGlite): Promise<Entry[]> {
  const { rows } = await db.query<Entry & { seq: number }>(select)
  return rows.map(({ key, intent, receipt, wake, state }) => ({ key, intent, receipt, wake, state }))
}

// A single controller serializes rebuilds and reservations. Rebuild all ten
// fixture rows in one transaction so stale and surplus rows cannot survive.
export async function rebuild(db: PGlite, events: Entry[], afterInsert?: (seq: number) => void) {
  const expected = events.map((row, index) => ({ seq: index + 1, ...row }))
  await db.transaction(async tx => {
    await tx.exec("DELETE FROM projection")
    for (const { seq, key, intent, receipt, wake, state } of expected) {
      await tx.query("INSERT INTO projection (seq, key, intent, receipt, wake, state) VALUES ($1,$2,$3,$4,$5,$6)",
        [seq, key, intent, receipt, wake, state])
      afterInsert?.(seq)
    }
    const { rows } = await tx.query(select)
    if (!isDeepStrictEqual(rows, expected)) throw new Error("Projection mismatch. Keep using the original ledger.")
  })
}
