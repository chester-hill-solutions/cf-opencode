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

function quoteEnd(sql: string, index: number, quote: string): number {
  let cursor = index + 1
  while (cursor < sql.length) {
    if (sql[cursor] !== quote) { cursor++; continue }
    if (sql[cursor + 1] !== quote) return cursor
    cursor += 2
  }
  return cursor - 1
}

function isOpenTrigger(segment: string): boolean {
  return /\bCREATE\s+TRIGGER\b[\s\S]*\bBEGIN\b/i.test(segment) && !/\bEND\s*$/i.test(segment.trimEnd())
}

function splitMigrationStatements(sql: string): string[] {
  const statements: string[] = []
  let start = 0
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === "'" || char === '"') {
      index = quoteEnd(sql, index, char) + 1
      continue
    }
    if (char !== ";") { index++; continue }
    const segment = sql.slice(start, index)
    if (isOpenTrigger(segment)) { index++; continue }
    if (segment.trim()) statements.push(segment.trim())
    start = index + 1
    index++
  }
  const tail = sql.slice(start).trim()
  if (tail) statements.push(tail)
  return statements
}

export async function applyMigration(database: TenancyTestDatabase, migration: unknown): Promise<void> {
  const sql = String(migration)
    .split("\n")
    .filter(line => !line.trimStart().startsWith("--") && !line.trimStart().startsWith("PRAGMA"))
    .join("\n")
  if (/CREATE TABLE tenants_auth_rebuild/.test(sql)) {
    for (const table of ["quota_storage_objects", "quota_usage_holds", "quota_usage_daily", "container_minute_intervals",
      "quota_leases", "agent_quota_policies", "tenant_quota_policies", "account_quota_policies"]) {
      await database.prepare(`DROP TABLE IF EXISTS ${table}`).run()
    }
  }
  for (const statement of splitMigrationStatements(sql)) await database.prepare(statement).run()
}
