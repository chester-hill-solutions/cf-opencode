import { closeSync, openSync, statfsSync, writeSync } from "node:fs"
import { childRoot } from "./guard"

function emit(message: string) {
  writeSync(1, message + "\n")
}

function fill(root: string) {
  const fd = openSync(root + "/pad", "wx", 0o600)
  try {
    const block = Buffer.alloc(64 * 1024, 1)
    // Hard upper bound even if the preceding filesystem checks were incorrect.
    for (let i = 0; i < 2048; i++) writeSync(fd, block)
    throw new Error("Did not reach the tmpfs limit")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOSPC" || statfsSync(root).bavail !== 0) throw error
    emit("ENOSPC")
  } finally {
    closeSync(fd)
  }
}

const read = process.argv[2] === "read"
const root = childRoot(read)
const { PGlite } = await import("@electric-sql/pglite")
const db = await PGlite.create(root + "/db", { relaxedDurability: false })
if (read) {
  const { rows } = await db.query<{ receipt: number; wake: number }>(`
    SELECT a.id AS receipt, b.id AS wake FROM receipts a FULL JOIN wakes b ON a.id = b.id`)
  await db.close()
  if (rows.length !== 1 || rows[0].receipt !== 1 || rows[0].wake !== 1) process.exit(1)
  emit("PAIR1_ONLY")
} else {
  await db.exec(`CREATE TABLE receipts(id integer PRIMARY KEY); CREATE TABLE wakes(id integer PRIMARY KEY);
    BEGIN; INSERT INTO receipts VALUES (1); INSERT INTO wakes VALUES (1); COMMIT`)
  emit("ACK1")
  fill(root)
  try {
    await db.transaction(async tx => {
      await tx.exec(`INSERT INTO receipts VALUES (2); CREATE TABLE scratch(i int);
        INSERT INTO scratch VALUES (1); INSERT INTO wakes VALUES (2)`)
    })
    emit("ACK2")
  } catch (error) {
    if ((error as { code?: string }).code !== "53100") throw error
    emit("REJECTED2_53100")
  }
  // Avoid a clean checkpoint before the independent reader reopens the files.
  process.exit(0)
}
