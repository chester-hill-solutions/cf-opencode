// @ts-expect-error SQL text asset; the migration file stays the schema source of truth.
import tenancySchema from "../../migrations/0001_tenancy.sql?raw"

/** The D1 surface the test schema applier needs. */
export interface TenancyTestDatabase {
  prepare(query: string): {
    bind(...values: unknown[]): { first<T = unknown>(): Promise<T | null>; run(): Promise<unknown> }
    run(): Promise<unknown>
  }
}

/**
 * Apply migrations/0001_tenancy.sql to a test D1 database. Miniflare D1
 * exec() cannot take the migration header (comments/PRAGMA), so statements
 * run individually; CREATE TABLE IF NOT EXISTS keeps this idempotent.
 * Returns false when no usable database binding is present.
 */
export async function applyTenancySchema(db: unknown): Promise<boolean> {
  if (!db || typeof db !== "object" || !("prepare" in db)) return false
  await applyMigration(db as TenancyTestDatabase, tenancySchema)
  return true
}

export async function applyMigration(database: TenancyTestDatabase, migration: unknown): Promise<void> {
  const statements = String(migration)
    .split("\n")
    .filter(line => !line.trimStart().startsWith("--") && !line.trimStart().startsWith("PRAGMA"))
    .join("\n")
    .split(";")
    .map(statement => statement.trim())
    .filter(Boolean)
  for (const statement of statements) await database.prepare(statement).run()
}
