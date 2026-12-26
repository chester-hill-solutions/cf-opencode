import assert from "node:assert/strict"
import { PGlite } from "@electric-sql/pglite"
import { vector } from "@electric-sql/pglite-pgvector"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/pglite"

// Start with a fresh memory filesystem and local assets only. No product database.
const client = await PGlite.create({ extensions: { vector } })
try {
  const db = drizzle(client)
  await db.execute(sql`CREATE EXTENSION vector`)
  const result = await db.execute(sql`SELECT '[1,0]'::vector <-> '[1,0]'::vector AS distance`)
  assert.equal(result.rows[0]?.distance, 0)
} finally {
  await client.close()
}
