export interface D1BoundStatementLike {
  first<T = unknown>(): Promise<T | null>
  all<T = unknown>(): Promise<{ results: T[] }>
  run(): Promise<unknown>
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1BoundStatementLike
}

/** Narrow D1 surface used by seeding, preflight checks and cleanup probes. */
export interface D1Like {
  prepare(sql: string): D1StatementLike
}

export async function readAppliedMigrations(db: D1Like): Promise<string[]> {
  const { results } = await db.prepare("SELECT name FROM d1_migrations ORDER BY id").bind().all<{ name: string }>()
  return results.map(row => row.name).filter((name): name is string => typeof name === "string")
}

export async function tableExists(db: D1Like, table: string): Promise<boolean> {
  const row = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1")
    .bind(table).first<{ name?: string }>()
  return row?.name === table
}
