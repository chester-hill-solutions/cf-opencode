import type { Database, SQLQueryBindings } from "bun:sqlite"
import type { QuotaDatabase } from "../../src/tenancy-quota"

const schema = await Promise.all(["0001_tenancy", "0005_tenancy_quota", "0006_quota_integration"].map(name =>
  Bun.file(new URL(`../../migrations/${name}.sql`, import.meta.url)).text()))

// D1 transport only. Run the original conditional mutations, trigger and sweep.
export function authority(sql: Database, calls = { statements: 0, requests: 0 }): QuotaDatabase {
  function execute() {
    calls.statements++
    calls.requests++
  }
  for (const migration of schema) sql.exec(migration)
  return {
    prepare(query) {
      const stmt = sql.query(query)
      return { bind(...values) {
        const args = values as SQLQueryBindings[]
        return {
          async first<T>() { execute(); return stmt.get(...args) as T | null },
          async all<T>() { execute(); return { results: stmt.all(...args) as T[] } },
          async run() { execute(); return { meta: { changes: stmt.run(...args).changes } } },
        }
      } }
    },
    async batch(statements) {
      // Each run below executes SQL; the entire batch travels as one request.
      calls.requests += 1 - statements.length
      sql.exec("BEGIN")
      try {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        sql.exec("COMMIT")
        return results
      } catch (error) {
        sql.exec("ROLLBACK")
        throw error
      }
    },
  }
}
